import { createHash, createVerify, randomBytes } from "node:crypto";
// src/engine.ts
const MARGIN = .5;
const MAX_TRADES = 3e3;
/** Coins and indexes trade in parts of a unit; eight decimals is as fine as Bitcoin itself goes. */
const round8 = (n) => Math.round(n * 1e8) / 1e8;
const uid = () => Math.random().toString(36).slice(2, 10);
const short = (sym) => sym.replace(/\.[A-Z]+$/, "");
const FEE = .1;
const ended = (ends) => ends > 0 && ends <= Date.now();
/** Portfolios saved before these fields existed are all NSE ones, and get trading costs like new ones. */
const hydrate = (p) => ({
	exchange: "NSE",
	fee: FEE,
	done: [],
	log: [],
	alerts: [],
	watchlists: [{
		id: "main",
		name: "My list",
		syms: []
	}],
	...p
});
const note = (p, text, at = Date.now()) => ({
	...p,
	log: [{
		at,
		text
	}, ...p.log].slice(0, 200)
});
const record = (p, o, status, closed = Date.now()) => ({
	...p,
	done: [{
		...o,
		status,
		closed
	}, ...p.done].slice(0, 200)
});
const signed = (side, qty) => side === "buy" ? qty : -qty;
/** Shares of new exposure an order adds; closing a position needs no deposit. */
const extra = (p, sym, side, qty) => {
	const q = p.positions[sym]?.qty ?? 0;
	return Math.max(0, Math.abs(q + signed(side, qty)) - Math.abs(q));
};
function summary(p, prices) {
	let unrealized = 0, margin = 0;
	for (const [sym, pos] of Object.entries(p.positions)) {
		const px = prices[sym] ?? pos.avg;
		unrealized += pos.qty * (px - pos.avg);
		margin += Math.abs(pos.qty) * px * MARGIN;
	}
	const ordersMargin = p.orders.reduce((s, o) => s + extra(p, o.sym, o.side, o.qty) * o.price * MARGIN, 0);
	const equity = p.balance + unrealized;
	return {
		unrealized,
		margin,
		ordersMargin,
		equity,
		available: equity - margin - ordersMargin,
		realized: p.realized,
		balance: p.balance
	};
}
const costOf = (p, qty, price) => qty * price * p.fee / 100;
/** Shrinking a trade is always allowed: it frees deposit, so even with nothing free you can get out. */
const canAfford = (p, prices, sym, side, qty, price) => {
	if (!Number.isFinite(qty) || qty <= 0) return false;
	const add = extra(p, sym, side, qty);
	return add === 0 || add * price * .5 + costOf(p, qty, price) <= summary(p, prices).available;
};
function fill(p, sym, side, qty, price, at = Date.now(), forced = false) {
	const pos = p.positions[sym] ?? {
		qty: 0,
		avg: 0
	};
	const d = signed(side, qty);
	const closing = pos.qty * d < 0 ? Math.min(Math.abs(pos.qty), qty) : 0;
	const pnl = closing * (price - pos.avg) * Math.sign(pos.qty);
	const fee = costOf(p, qty, price);
	const nq = round8(pos.qty + d);
	const avg = closing ? qty > Math.abs(pos.qty) ? price : pos.avg : (pos.avg * Math.abs(pos.qty) + price * qty) / Math.abs(nq);
	const positions = { ...p.positions };
	if (nq === 0) delete positions[sym];
	else positions[sym] = {
		qty: nq,
		avg,
		at: pos.qty * nq > 0 ? pos.at : at
	};
	return note({
		...p,
		positions,
		balance: p.balance + pnl - fee,
		realized: p.realized + pnl - fee,
		orders: closing && nq * pos.qty <= 0 ? p.orders.filter((o) => !(o.exit && o.sym === sym)) : p.orders,
		trades: [{
			id: uid(),
			sym,
			side,
			qty,
			price,
			at,
			pnl,
			...fee ? { fee } : {},
			...forced ? { forced } : {}
		}, ...p.trades].slice(0, MAX_TRADES)
	}, `${forced ? "Bully closed" : side === "buy" ? "Bought" : "Sold"} ${qty} ${short(sym)} at ${price.toFixed(2)}`, at);
}
/** Places the take-win and stop-loss orders for a position that was just opened or added to. */
function withExits(p, sym, side, qty, { tp, sl }, at) {
	if (signed(side, p.positions[sym]?.qty ?? 0) <= 0) return p;
	const back = side === "buy" ? "sell" : "buy";
	const make = (type, price, exit) => ({
		id: uid(),
		sym,
		side: back,
		qty,
		type,
		price,
		at,
		exit
	});
	return {
		...p,
		orders: [
			...tp ? [make("limit", tp, "tp")] : [],
			...sl ? [make("stop", sl, "sl")] : [],
			...p.orders
		]
	};
}
/** Trades now at the market price. `type` is what was asked for: a limit or stop the price had already passed fills like this too. */
function marketOrder(p, sym, side, qty, price, exits = {}, forced = false, type = "market") {
	const at = Date.now();
	const next = withExits(fill(p, sym, side, qty, price, at, forced), sym, side, qty, exits, at);
	return record(next, {
		id: uid(),
		sym,
		side,
		qty,
		type,
		price,
		at
	}, "filled", at);
}
/** Whether a limit or stop can happen right now: a buy limit above the price, or a stop the price is already past. */
const marketable = (side, type, limit, now) => side === "buy" === (type === "limit") ? now <= limit : now >= limit;
const addOrder = (p, o) => note({
	...p,
	orders: [{
		...o,
		id: uid(),
		at: Date.now()
	}, ...p.orders]
}, `Waiting to ${o.side} ${o.qty} ${short(o.sym)} at ${o.price.toFixed(2)}`);
function cancelOrder(p, id) {
	const o = p.orders.find((x) => x.id === id);
	if (!o) return p;
	const { tp: _tp, sl: _sl, ...rest } = o;
	return note(record({
		...p,
		orders: p.orders.filter((x) => x.id !== id)
	}, rest, "cancelled"), `Cancelled the order to ${o.side} ${o.qty} ${short(o.sym)}`);
}
const addAlert = (p, sym, price, now) => note({
	...p,
	alerts: [...p.alerts, {
		id: uid(),
		sym,
		price,
		above: price > now,
		at: Date.now()
	}]
}, `Set an alert for ${short(sym)} at ${price.toFixed(2)}`);
function analytics(p) {
	const closed = [...p.trades].reverse().filter((t) => t.pnl && !t.div);
	const fees = p.trades.reduce((s, t) => s + (t.fee ?? 0), 0), dividends = p.trades.reduce((s, t) => s + (t.div ? t.pnl : 0), 0);
	const wins = closed.filter((t) => t.pnl > 0), losses = closed.filter((t) => t.pnl < 0);
	const won = wins.reduce((s, t) => s + t.pnl, 0), lost = -losses.reduce((s, t) => s + t.pnl, 0);
	let v = 0, peak = 0, trough = 0, drawdown = 0, runup = 0;
	const curve = closed.map((t) => {
		v += t.pnl;
		peak = Math.max(peak, v);
		trough = Math.min(trough, v);
		drawdown = Math.max(drawdown, peak - v);
		runup = Math.max(runup, v - trough);
		return {
			at: t.at,
			v
		};
	});
	const by = {};
	for (const t of closed) by[t.sym] = (by[t.sym] ?? 0) + t.pnl;
	return {
		count: closed.length,
		wins: wins.length,
		losses: losses.length,
		total: v,
		winRate: closed.length ? wins.length / closed.length * 100 : 0,
		profitFactor: lost ? won / lost : null,
		expectancy: closed.length ? v / closed.length : 0,
		avgWin: wins.length ? won / wins.length : 0,
		avgLoss: losses.length ? lost / losses.length : 0,
		best: Math.max(0, ...closed.map((t) => t.pnl)),
		worst: Math.min(0, ...closed.map((t) => t.pnl)),
		drawdown,
		runup,
		curve,
		fees,
		dividends,
		byStock: Object.entries(by).sort((a, b) => b[1] - a[1])
	};
}
const addPlan = (p, plan, now = Date.now()) => note({
	...p,
	plans: [...p.plans ?? [], {
		...plan,
		id: uid(),
		at: now,
		next: now
	}]
}, `Started a plan to ${plan.kind === "sip" ? "put" : "take"} ${plan.amount.toFixed(2)} ${plan.kind === "sip" ? "into" : "out of"} ${short(plan.sym)} every ${plan.every}`, now);
const stopPlan = (p, id) => {
	const pl = p.plans?.find((x) => x.id === id);
	return pl ? note({
		...p,
		plans: p.plans.filter((x) => x.id !== id)
	}, `Stopped the ${pl.kind.toUpperCase()} in ${short(pl.sym)}`) : p;
};
// src/markets.ts
const m = (id, name, region, suffix, currency, locale, indexes = []) => ({
	id,
	name,
	region,
	suffix,
	currency,
	locale,
	indexes
});
const EXCHANGES = [
	m("NSE", "NSE, India", "Asia", ".NS", "INR", "en-IN", [
		["^NSEI", "Nifty 50"],
		["^BSESN", "Sensex"],
		["^NSEBANK", "Bank Nifty"]
	]),
	m("BSE", "BSE, India", "Asia", ".BO", "INR", "en-IN", [["^BSESN", "Sensex"], ["^NSEI", "Nifty 50"]]),
	m("TSE", "Tokyo, Japan", "Asia", ".T", "JPY", "ja-JP", [["^N225", "Nikkei 225"]]),
	m("HKEX", "Hong Kong", "Asia", ".HK", "HKD", "en-HK", [["^HSI", "Hang Seng"]]),
	m("SSE", "Shanghai, China", "Asia", ".SS", "CNY", "zh-CN", [["000001.SS", "Shanghai Composite"]]),
	m("SZSE", "Shenzhen, China", "Asia", ".SZ", "CNY", "zh-CN", [["399001.SZ", "Shenzhen Index"]]),
	m("KRX", "KOSPI, South Korea", "Asia", ".KS", "KRW", "ko-KR", [["^KS11", "KOSPI"]]),
	m("KOSDAQ", "KOSDAQ, South Korea", "Asia", ".KQ", "KRW", "ko-KR", [["^KQ11", "KOSDAQ"]]),
	m("TWSE", "Taiwan", "Asia", ".TW", "TWD", "zh-TW", [["^TWII", "Taiwan Weighted"]]),
	m("SGX", "Singapore", "Asia", ".SI", "SGD", "en-SG", [["^STI", "Straits Times"]]),
	m("IDX", "Jakarta, Indonesia", "Asia", ".JK", "IDR", "id-ID", [["^JKSE", "Jakarta Composite"]]),
	m("SET", "Bangkok, Thailand", "Asia", ".BK", "THB", "th-TH", [["^SET.BK", "SET Index"]]),
	m("KLSE", "Kuala Lumpur, Malaysia", "Asia", ".KL", "MYR", "ms-MY", [["^KLSE", "KLCI"]]),
	m("SAU", "Tadawul, Saudi Arabia", "Asia", ".SR", "SAR", "en-SA"),
	m("TASE", "Tel Aviv, Israel", "Asia", ".TA", "ILS", "he-IL", [["^TA125.TA", "TA-125"]]),
	m("NASDAQ", "NASDAQ, USA", "Americas", "", "USD", "en-US", [
		["^IXIC", "Nasdaq"],
		["^GSPC", "S&P 500"],
		["^DJI", "Dow Jones"]
	]),
	m("NYSE", "NYSE, USA", "Americas", "", "USD", "en-US", [
		["^GSPC", "S&P 500"],
		["^DJI", "Dow Jones"],
		["^IXIC", "Nasdaq"]
	]),
	m("TSX", "Toronto, Canada", "Americas", ".TO", "CAD", "en-CA", [["^GSPTSE", "S&P/TSX"]]),
	m("TSXV", "TSX Venture, Canada", "Americas", ".V", "CAD", "en-CA"),
	m("BVMF", "São Paulo, Brazil", "Americas", ".SA", "BRL", "pt-BR", [["^BVSP", "Bovespa"]]),
	m("BMV", "Mexico", "Americas", ".MX", "MXN", "es-MX", [["^MXX", "IPC Mexico"]]),
	m("LSE", "London, UK", "Europe", ".L", "GBP", "en-GB", [["^FTSE", "FTSE 100"]]),
	m("XETRA", "XETRA, Germany", "Europe", ".DE", "EUR", "de-DE", [["^GDAXI", "DAX"]]),
	m("FRA", "Frankfurt, Germany", "Europe", ".F", "EUR", "de-DE", [["^GDAXI", "DAX"]]),
	m("EPA", "Paris, France", "Europe", ".PA", "EUR", "fr-FR", [["^FCHI", "CAC 40"]]),
	m("AMS", "Amsterdam, Netherlands", "Europe", ".AS", "EUR", "nl-NL", [["^AEX", "AEX"]]),
	m("EBR", "Brussels, Belgium", "Europe", ".BR", "EUR", "nl-BE", [["^BFX", "BEL 20"]]),
	m("ELI", "Lisbon, Portugal", "Europe", ".LS", "EUR", "pt-PT"),
	m("BIT", "Milan, Italy", "Europe", ".MI", "EUR", "it-IT", [["FTSEMIB.MI", "FTSE MIB"]]),
	m("BME", "Madrid, Spain", "Europe", ".MC", "EUR", "es-ES", [["^IBEX", "IBEX 35"]]),
	m("SIX", "Zurich, Switzerland", "Europe", ".SW", "CHF", "de-CH", [["^SSMI", "SMI"]]),
	m("STO", "Stockholm, Sweden", "Europe", ".ST", "SEK", "sv-SE", [["^OMX", "OMX 30"]]),
	m("OSL", "Oslo, Norway", "Europe", ".OL", "NOK", "nb-NO"),
	m("CPH", "Copenhagen, Denmark", "Europe", ".CO", "DKK", "da-DK"),
	m("HEL", "Helsinki, Finland", "Europe", ".HE", "EUR", "fi-FI"),
	m("VIE", "Vienna, Austria", "Europe", ".VI", "EUR", "de-AT", [["^ATX", "ATX"]]),
	m("WSE", "Warsaw, Poland", "Europe", ".WA", "PLN", "pl-PL"),
	m("IST", "Istanbul, Turkey", "Europe", ".IS", "TRY", "tr-TR", [["XU100.IS", "BIST 100"]]),
	m("ASX", "Australia", "Oceania & Africa", ".AX", "AUD", "en-AU", [["^AXJO", "ASX 200"]]),
	m("NZX", "New Zealand", "Oceania & Africa", ".NZ", "NZD", "en-NZ", [["^NZ50", "NZX 50"]]),
	m("JSE", "Johannesburg, South Africa", "Oceania & Africa", ".JO", "ZAR", "en-ZA", [["^J203.JO", "JSE All Share"]])
];
const exchange = (id) => EXCHANGES.find((x) => x.id === id) ?? EXCHANGES[0];
const CCYS = new Set(EXCHANGES.map((x) => x.currency));
/** A coin priced in a currency, like BTC-INR. */
const coin = (sym) => {
	const m = /^([A-Z0-9]+)-([A-Z]{3})$/.exec(sym);
	return m && CCYS.has(m[2]) ? {
		base: m[1],
		ccy: m[2]
	} : null;
};
const isIndex = (sym) => sym.startsWith("^") || EXCHANGES.some((x) => x.indexes.some((i) => i[0] === sym));
/** Coins and indexes cost too much a piece for pretend money, so they're bought in parts. Shares and funds are whole. */
const fractional = (sym) => !!coin(sym) || isIndex(sym);
/** What a portfolio can trade: its exchange's listings, its indexes, and coins in its currency.
*  US tickers have no suffix, so NASDAQ and NYSE can't be told apart by symbol alone. */
const matches = (id, sym) => {
	const m = exchange(id), c = coin(sym);
	if (c) return c.ccy === m.currency;
	if (isIndex(sym)) return m.indexes.some((i) => i[0] === sym);
	return m.suffix ? sym.endsWith(m.suffix) : !sym.includes(".");
};
// server/core.ts
const SCOPES = {
	read: "see your portfolios",
	trade: "place pretend trades and plans",
	lists: "change watchlists and alerts"
};
var Fail = class extends Error {
	status;
	constructor(status, message) {
		super(message);
		this.status = status;
	}
};
const fail = (status, message) => {
	throw new Fail(status, message);
};
const sha = (s) => createHash("sha256").update(s).digest();
const hex = (s) => sha(s).toString("hex");
const secret = (prefix) => prefix + randomBytes(32).toString("base64url");
const ID = /^[\w-]{1,40}$/;
const SYM = /^\^?[A-Z0-9&=-]{1,20}(\.[A-Z]{1,3})?$/;
const DAYS = [
	7,
	30,
	90,
	365,
	0
];
const MAX_KEYS = 20;
const s = (description, more = {}) => ({
	type: "string",
	description,
	...more
});
const n = (description, more = {}) => ({
	type: "number",
	description,
	...more
});
const obj = (properties, required = []) => ({
	type: "object",
	properties,
	required,
	additionalProperties: false
});
function check(schema, args) {
	const out = {};
	for (const k of schema.required) if (args[k] == null || args[k] === "") fail(400, `${k} is needed`);
	for (const [k, p] of Object.entries(schema.properties)) {
		let v = args[k];
		if (v == null || v === "") continue;
		if ((p.type === "number" || p.type === "integer") && typeof v === "string") v = Number(v);
		if (p.type === "boolean" && typeof v === "string") v = v === "true";
		if (!(p.type === "integer" ? Number.isInteger(v) : p.type === "number" ? typeof v === "number" && Number.isFinite(v) : typeof v === p.type)) fail(400, `${k} should be a ${p.type}`);
		if (p.enum && !p.enum.includes(v)) fail(400, `${k} should be one of: ${p.enum.join(", ")}`);
		if (p.minimum != null && v < p.minimum) fail(400, `${k} should be at least ${p.minimum}`);
		if (typeof v === "string" && v.length > 200) fail(400, `${k} is too long`);
		out[k] = v;
	}
	return out;
}
const symbol = (raw) => {
	const x = raw.trim().toUpperCase();
	if (!SYM.test(x)) fail(400, `${raw} isn't a symbol LittleBulls knows the shape of`);
	return x;
};
const symbols = (raw) => [...new Set(raw.split(",").filter(Boolean).map(symbol))].slice(0, 40);
const httpMarket = (origin) => async (path) => {
	const r = await fetch(`${origin}/api/${path}`);
	if (!r.ok) fail(r.status === 404 || r.status === 400 ? r.status : 502, (await r.json().catch(() => null))?.detail ?? "The market data didn’t load. Try again.");
	return r.json();
};
async function quotes(env, syms) {
	if (!syms.length) return {};
	const r = await env.market("quote?symbols=" + encodeURIComponent(syms.join(",")));
	return Object.fromEntries(r.quotes.map((q) => [q.symbol, q]));
}
const at = (k, id) => {
	if (!ID.test(id)) fail(400, "That isn’t a portfolio id");
	return `users/${k.uid}/portfolios/${id}`;
};
const can = (k, id) => k.portfolios.includes("*") || k.portfolios.includes(id);
async function load(ctx, id) {
	const k = ctx.key;
	const d = can(k, id) ? await ctx.env.store.get(at(k, id)) : null;
	if (!d) fail(404, "No portfolio with that id that this key can see. list_portfolios shows the ones it can.");
	return hydrate(d);
}
const logged = (p, text) => ({
	...p,
	log: [{
		at: Date.now(),
		text
	}, ...p.log].slice(0, 200)
});
/** Saves a change made by an agent. Every history line the change wrote gets the agent's name in front. */
async function change(ctx, id, fn) {
	const k = ctx.key, mark = `🤖 ${k.name}: `;
	let out;
	await ctx.env.store.update(at(k, id), (d) => {
		if (!d || !can(k, id)) fail(404, "No portfolio with that id that this key can see.");
		const p = hydrate(d), next = fn(p);
		const i = p.log.length ? next.log.indexOf(p.log[0]) : next.log.length;
		out = {
			...next,
			log: next.log.map((e, j) => j < i ? {
				...e,
				text: mark + e.text
			} : e),
			rev: uid()
		};
		return out;
	});
	return out;
}
const fits = (p, sym) => {
	if (!matches(p.exchange, sym)) fail(400, `${p.name} trades on ${exchange(p.exchange).name} in ${exchange(p.exchange).currency}; ${sym} isn’t sold there.`);
};
const tradable = (p, sym) => {
	if (p.game && ended(p.game.ends)) fail(409, "This portfolio’s game is over, so it can’t trade any more.");
	fits(p, sym);
};
async function view(env, p) {
	const q = await quotes(env, [.../* @__PURE__ */ new Set([...Object.keys(p.positions), ...p.orders.map((o) => o.sym)])]).catch(() => ({}));
	const prices = Object.fromEntries(Object.values(q).map((x) => [x.symbol, x.price]));
	const sm = summary(p, prices), a = analytics(p);
	return {
		id: p.id,
		name: p.name,
		exchange: p.exchange,
		currency: exchange(p.exchange).currency,
		startedWith: p.start,
		feePercent: p.fee,
		game: p.game ?? null,
		money: {
			cash: p.balance,
			worth: sm.equity,
			free: sm.available,
			unrealized: sm.unrealized,
			realized: p.realized,
			deposit: sm.margin + sm.ordersMargin
		},
		positions: Object.entries(p.positions).map(([sym, x]) => ({
			symbol: sym,
			quantity: x.qty,
			average: x.avg,
			price: prices[sym] ?? null,
			gain: prices[sym] != null ? x.qty * (prices[sym] - x.avg) : null
		})),
		orders: p.orders,
		alerts: p.alerts,
		plans: p.plans ?? [],
		watchlists: p.watchlists,
		stats: {
			finishedTrades: a.count,
			winRatePercent: a.winRate,
			totalWinLoss: a.total,
			fees: a.fees,
			dividends: a.dividends,
			best: a.best,
			worst: a.worst,
			biggestDrop: a.drawdown
		},
		recentTrades: p.trades.slice(0, 20),
		history: p.log.slice(0, 20)
	};
}
const brief = (p) => ({
	id: p.id,
	name: p.name,
	exchange: p.exchange,
	currency: exchange(p.exchange).currency,
	cash: p.balance,
	startedWith: p.start,
	holdings: Object.keys(p.positions).length,
	waitingOrders: p.orders.length,
	game: p.game ?? null
});
const pf = s("Portfolio id, from list_portfolios");
const exch = s("Exchange id, like NSE, NASDAQ or LSE (list_exchanges has them all)");
const pass = (name, title, description, path, input, url) => ({
	name,
	title,
	description,
	scope: null,
	method: "GET",
	path,
	input,
	run: (a, ctx) => ctx.env.market(url(a))
});
const OPS = [
	pass("get_quotes", "Prices", "Latest prices for up to 40 symbols, with yesterday’s close and whether each market is open now.", "/market/quote", obj({ symbols: s("Comma-separated Yahoo Finance symbols, like RELIANCE.NS,AAPL,BTC-INR,^NSEI") }, ["symbols"]), (a) => "quote?symbols=" + encodeURIComponent(symbols(a.symbols).join(","))),
	pass("get_history", "Price history", "Candles (t in seconds, o, h, l, c) for a symbol over a range.", "/market/history", obj({
		symbol: s("Symbol"),
		range: s("How far back", { enum: [
			"1D",
			"5D",
			"1M",
			"6M",
			"1Y",
			"5Y"
		] })
	}, ["symbol", "range"]), (a) => `history?symbol=${encodeURIComponent(symbol(a.symbol))}&range=${a.range}`),
	pass("search", "Search", "Find stocks, funds, coins and indexes a portfolio on an exchange can trade, by name or ticker.", "/market/search", obj({
		query: s("Name or ticker"),
		exchange: exch
	}, ["query", "exchange"]), (a) => `search?q=${encodeURIComponent(a.query)}&ex=${encodeURIComponent(a.exchange)}`),
	pass("get_stock_info", "About a stock", "Name, key facts and recent news for a symbol.", "/market/stock", obj({ symbol: s("Symbol") }, ["symbol"]), (a) => "stock?symbol=" + encodeURIComponent(symbol(a.symbol))),
	pass("discover", "Discover", "Lists of an exchange’s stocks: biggest climbers or drops today, busiest, giants, or best dividend payers.", "/market/discover", obj({
		list: s("Which list", { enum: [
			"climbers",
			"drops",
			"busiest",
			"giants",
			"payers"
		] }),
		exchange: exch,
		count: {
			type: "integer",
			description: "How many, up to 30",
			minimum: 1
		}
	}, ["list", "exchange"]), (a) => `discover?list=${a.list}&ex=${encodeURIComponent(a.exchange)}&n=${Math.min(30, a.count ?? 8)}`),
	pass("list_funds", "Funds", "ETFs and bond funds an exchange’s portfolios can buy.", "/market/funds", obj({ exchange: exch }, ["exchange"]), (a) => "funds?ex=" + encodeURIComponent(a.exchange)),
	{
		name: "list_exchanges",
		title: "Exchanges",
		description: "Every exchange a LittleBulls portfolio can trade on, with its currency, symbol ending and indexes.",
		scope: null,
		method: "GET",
		path: "/market/exchanges",
		input: obj({}),
		run: async () => EXCHANGES.map((x) => ({
			id: x.id,
			name: x.name,
			currency: x.currency,
			symbolEnding: x.suffix,
			indexes: x.indexes.map(([symbol, name]) => ({
				symbol,
				name
			}))
		}))
	},
	{
		name: "whoami",
		title: "This key",
		description: "What this access key is allowed to do, which portfolios it can see, and when it stops working.",
		scope: "read",
		method: "GET",
		path: "/me",
		input: obj({}),
		run: async (_, { key: k }) => ({
			name: k.name,
			allowedTo: k.scopes.map((x) => SCOPES[x]),
			scopes: k.scopes,
			portfolios: k.portfolios.includes("*") ? "all" : k.portfolios,
			expires: k.expires ? new Date(k.expires).toISOString() : "never"
		})
	},
	{
		name: "list_portfolios",
		title: "Portfolios",
		description: "The portfolios this key can see. All money in LittleBulls is pretend.",
		scope: "read",
		method: "GET",
		path: "/portfolios",
		input: obj({}),
		say: () => "Looked at the list of portfolios",
		run: async (_, ctx) => {
			const k = ctx.key;
			return (await ctx.env.store.list(`users/${k.uid}/portfolios`)).filter(([id]) => can(k, id)).map(([, d]) => brief(hydrate(d))).sort((a, b) => a.name.localeCompare(b.name));
		}
	},
	{
		name: "get_portfolio",
		title: "One portfolio",
		description: "A portfolio in full: money, holdings at today’s prices, waiting orders, alerts, plans, watchlists, stats, recent trades and history.",
		scope: "read",
		method: "GET",
		path: "/portfolios/{portfolio}",
		input: obj({ portfolio: pf }, ["portfolio"]),
		say: (a) => `Looked at portfolio ${a.portfolio}`,
		run: async (a, ctx) => view(ctx.env, await load(ctx, a.portfolio))
	},
	{
		name: "place_order",
		title: "Trade",
		scope: "trade",
		method: "POST",
		path: "/portfolios/{portfolio}/orders",
		description: "Buys or sells with pretend money. market trades now (only while that market is open); limit and stop wait for a price, and fill now if the price is already past it. Selling more than you hold sells first (a short). Shares and funds trade in whole numbers; coins and indexes in parts. Can set a take-profit and a stop-loss.",
		input: obj({
			portfolio: pf,
			symbol: s("Symbol"),
			side: s("buy or sell", { enum: ["buy", "sell"] }),
			quantity: n("How many shares or units", { minimum: 0 }),
			type: s("market (default), limit or stop", { enum: [
				"market",
				"limit",
				"stop"
			] }),
			price: n("The price for a limit or stop order"),
			take_profit: n("Optional price to take the win at"),
			stop_loss: n("Optional price to stop the loss at")
		}, [
			"portfolio",
			"symbol",
			"side",
			"quantity"
		]),
		say: (a) => `${a.side === "buy" ? "Buy" : "Sell"} ${a.quantity} ${a.symbol} (${a.type ?? "market"}) in ${a.portfolio}`,
		run: async (a, ctx) => {
			const p = await load(ctx, a.portfolio), sym = symbol(a.symbol), side = a.side, type = a.type ?? "market";
			tradable(p, sym);
			const qty = round8(a.quantity);
			if (!(qty > 0)) fail(400, "quantity should be more than 0");
			if (!fractional(sym) && !Number.isInteger(qty)) fail(400, "Shares and funds trade in whole numbers.");
			if (type !== "market" && !(a.price > 0)) fail(400, "A limit or stop order needs a price.");
			const q = await quotes(ctx.env, [.../* @__PURE__ */ new Set([sym, ...Object.keys(p.positions)])]), now = q[sym];
			if (!(now?.price > 0)) fail(404, `There’s no price for ${sym} right now.`);
			const instant = type === "market" || now.open && marketable(side, type, a.price, now.price);
			if (instant && !now.open) fail(409, `${sym}’s market is closed right now. A limit or stop order can wait for it to open.`);
			const price = instant ? now.price : a.price, up = side === "buy" ? 1 : -1, tp = a.take_profit || void 0, sl = a.stop_loss || void 0;
			if (tp && (tp - price) * up <= 0 || sl && (sl - price) * up >= 0) fail(400, "take_profit should be past the price in your favour, and stop_loss on the other side of it.");
			const prices = Object.fromEntries(Object.values(q).map((x) => [x.symbol, x.price]));
			const next = await change(ctx, p.id, (c) => {
				tradable(c, sym);
				if (!canAfford(c, prices, sym, side, qty, price)) fail(409, "That’s more than this portfolio’s free money covers. Try a smaller quantity.");
				return instant ? marketOrder(c, sym, side, qty, price, {
					tp,
					sl
				}, false, type) : addOrder(c, {
					sym,
					side,
					qty,
					type,
					price,
					tp,
					sl
				});
			});
			return {
				filled: instant,
				price,
				order: instant ? next.done[0] : next.orders[0],
				cash: next.balance,
				holding: next.positions[sym] ?? null
			};
		}
	},
	{
		name: "cancel_order",
		title: "Cancel an order",
		description: "Cancels a waiting limit, stop, take-profit or stop-loss order.",
		scope: "trade",
		method: "DELETE",
		path: "/portfolios/{portfolio}/orders/{order}",
		input: obj({
			portfolio: pf,
			order: s("Order id, from get_portfolio")
		}, ["portfolio", "order"]),
		say: (a) => `Cancelled order ${a.order} in ${a.portfolio}`,
		run: async (a, ctx) => {
			await change(ctx, a.portfolio, (p) => p.orders.some((o) => o.id === a.order) ? cancelOrder(p, a.order) : fail(404, "No waiting order with that id."));
			return { cancelled: a.order };
		}
	},
	{
		name: "start_plan",
		title: "Start a plan",
		scope: "trade",
		method: "POST",
		path: "/portfolios/{portfolio}/plans",
		description: "Starts a repeating plan: sip puts the same money into one holding every week or month, swp takes the same money out. It runs while the market is open, starting with the next run.",
		input: obj({
			portfolio: pf,
			symbol: s("Symbol"),
			kind: s("sip or swp", { enum: ["sip", "swp"] }),
			amount: n("Money each time", { minimum: 0 }),
			every: s("week or month", { enum: ["week", "month"] })
		}, [
			"portfolio",
			"symbol",
			"kind",
			"amount",
			"every"
		]),
		say: (a) => `Started a ${a.kind.toUpperCase()} of ${a.amount} in ${a.symbol} every ${a.every} in ${a.portfolio}`,
		run: async (a, ctx) => {
			const p = await load(ctx, a.portfolio), sym = symbol(a.symbol);
			tradable(p, sym);
			if (!(a.amount > 0)) fail(400, "amount should be more than 0");
			const now = (await quotes(ctx.env, [sym]))[sym];
			if (!fractional(sym) && now?.price > a.amount) fail(400, `One share of ${sym} costs more than ${a.amount}, so the plan could never buy any.`);
			return (await change(ctx, p.id, (c) => addPlan(c, {
				sym,
				kind: a.kind,
				amount: a.amount,
				every: a.every
			}))).plans.at(-1);
		}
	},
	{
		name: "stop_plan",
		title: "Stop a plan",
		description: "Stops a SIP or SWP plan.",
		scope: "trade",
		method: "DELETE",
		path: "/portfolios/{portfolio}/plans/{plan}",
		input: obj({
			portfolio: pf,
			plan: s("Plan id, from get_portfolio")
		}, ["portfolio", "plan"]),
		say: (a) => `Stopped plan ${a.plan} in ${a.portfolio}`,
		run: async (a, ctx) => {
			await change(ctx, a.portfolio, (p) => p.plans?.some((x) => x.id === a.plan) ? stopPlan(p, a.plan) : fail(404, "No plan with that id."));
			return { stopped: a.plan };
		}
	},
	{
		name: "add_alert",
		title: "Add a price alert",
		description: "Tells the owner when a symbol reaches a price (while LittleBulls is open).",
		scope: "lists",
		method: "POST",
		path: "/portfolios/{portfolio}/alerts",
		input: obj({
			portfolio: pf,
			symbol: s("Symbol"),
			price: n("The price to tell them at", { minimum: 0 })
		}, [
			"portfolio",
			"symbol",
			"price"
		]),
		say: (a) => `Set an alert for ${a.symbol} at ${a.price} in ${a.portfolio}`,
		run: async (a, ctx) => {
			const p = await load(ctx, a.portfolio), sym = symbol(a.symbol);
			fits(p, sym);
			const now = (await quotes(ctx.env, [sym]))[sym];
			if (!(now?.price > 0)) fail(404, `There’s no price for ${sym} right now.`);
			return (await change(ctx, p.id, (c) => addAlert(c, sym, a.price, now.price))).alerts.at(-1);
		}
	},
	{
		name: "remove_alert",
		title: "Remove an alert",
		description: "Removes a price alert.",
		scope: "lists",
		method: "DELETE",
		path: "/portfolios/{portfolio}/alerts/{alert}",
		input: obj({
			portfolio: pf,
			alert: s("Alert id, from get_portfolio")
		}, ["portfolio", "alert"]),
		say: (a) => `Removed alert ${a.alert} in ${a.portfolio}`,
		run: async (a, ctx) => {
			await change(ctx, a.portfolio, (p) => {
				const x = p.alerts.find((y) => y.id === a.alert) ?? fail(404, "No alert with that id.");
				return logged({
					...p,
					alerts: p.alerts.filter((y) => y.id !== a.alert)
				}, `Removed the alert for ${x.sym} at ${x.price.toFixed(2)}`);
			});
			return { removed: a.alert };
		}
	},
	{
		name: "watch",
		title: "Add to a watchlist",
		description: "Adds a symbol to a watchlist (the first one unless list is given).",
		scope: "lists",
		method: "POST",
		path: "/portfolios/{portfolio}/watchlist",
		input: obj({
			portfolio: pf,
			symbol: s("Symbol"),
			list: s("Watchlist id, from get_portfolio")
		}, ["portfolio", "symbol"]),
		say: (a) => `Added ${a.symbol} to a watchlist in ${a.portfolio}`,
		run: async (a, ctx) => {
			const sym = symbol(a.symbol);
			return (await change(ctx, a.portfolio, (p) => {
				fits(p, sym);
				const l = (a.list ? p.watchlists.find((x) => x.id === a.list) : p.watchlists[0]) ?? fail(404, "No watchlist with that id.");
				if (l.syms.includes(sym)) return p;
				return logged({
					...p,
					watchlists: p.watchlists.map((x) => x === l ? {
						...x,
						syms: [...x.syms, sym]
					} : x)
				}, `Added ${sym} to ${l.name}`);
			})).watchlists;
		}
	},
	{
		name: "unwatch",
		title: "Remove from a watchlist",
		description: "Takes a symbol off a watchlist (the first one unless list is given).",
		scope: "lists",
		method: "DELETE",
		path: "/portfolios/{portfolio}/watchlist/{symbol}",
		input: obj({
			portfolio: pf,
			symbol: s("Symbol"),
			list: s("Watchlist id")
		}, ["portfolio", "symbol"]),
		say: (a) => `Took ${a.symbol} off a watchlist in ${a.portfolio}`,
		run: async (a, ctx) => {
			const sym = symbol(a.symbol);
			return (await change(ctx, a.portfolio, (p) => {
				const l = (a.list ? p.watchlists.find((x) => x.id === a.list) : p.watchlists[0]) ?? fail(404, "No watchlist with that id.");
				if (!l.syms.includes(sym)) return p;
				return logged({
					...p,
					watchlists: p.watchlists.map((x) => x === l ? {
						...x,
						syms: x.syms.filter((y) => y !== sym)
					} : x)
				}, `Took ${sym} off ${l.name}`);
			})).watchlists;
		}
	}
];
async function run(op, args, ctx) {
	if (op.scope && !ctx.key.scopes.includes(op.scope)) fail(403, `This key isn’t allowed to ${SCOPES[op.scope]}. Its owner can make one that is in LittleBulls → Settings → AI agents.`);
	const a = check(op.input, args && typeof args === "object" ? args : {});
	const out = await op.run(a, ctx);
	if (op.scope) {
		const now = Date.now(), text = op.say?.(a) ?? op.title;
		await ctx.env.store.update("agentKeys/" + ctx.hash, (d) => d && {
			...d,
			lastUsed: now,
			activity: [{
				at: now,
				text
			}, ...d.activity ?? []].slice(0, 50)
		});
	}
	return out;
}
const visible = (ctx) => OPS.filter((o) => !o.scope || ctx.key?.scopes.includes(o.scope));
const bearer = (req) => /^Bearer\s+(\S+)$/i.exec(req.headers.get("authorization") ?? "")?.[1];
async function agent(req, env) {
	const t = bearer(req);
	if (!t?.startsWith("lb_")) fail(401, "Sign in: send an access key from LittleBulls → Settings → AI agents as \"Authorization: Bearer lb_…\", or connect with OAuth.");
	const hash = hex(t), k = await env.store.get("agentKeys/" + hash);
	if (!k) fail(401, "That access key isn’t valid, or it was turned off.");
	if (k.expires && k.expires < Date.now()) fail(401, "That access key has expired.");
	return {
		env,
		key: k,
		hash
	};
}
async function person(req, env) {
	const t = bearer(req);
	return (t && !t.startsWith("lb_") ? await env.verifyUser(t).catch(() => null) : null) ?? fail(401, "Sign in to LittleBulls first.");
}
const shown = ({ uid: _uid, ...k }) => k;
async function makeKey(env, uid, a, client) {
	const name = String(a?.name ?? "").trim().slice(0, 40) || fail(400, "Give the key a name, like the app it’s for.");
	const scopes = ["read", ...["trade", "lists"].filter((x) => Array.isArray(a.scopes) && a.scopes.includes(x))];
	const portfolios = Array.isArray(a.portfolios) && a.portfolios.length ? a.portfolios.map(String) : fail(400, "Pick at least one portfolio, or all of them.");
	if (!portfolios.includes("*")) {
		for (const id of portfolios) if (!ID.test(id) || !await env.store.get(`users/${uid}/portfolios/${id}`)) fail(400, "One of those portfolios doesn’t exist.");
	}
	const days = Number(a.days ?? 30);
	if (!DAYS.includes(days)) fail(400, `days should be one of ${DAYS.join(", ")} (0 is never)`);
	if ((await env.store.list("agentKeys", ["uid", uid])).length >= MAX_KEYS) fail(409, `You have ${MAX_KEYS} keys already. Turn one off first.`);
	const token = secret("lb_"), now = Date.now();
	const k = {
		uid,
		id: randomBytes(6).toString("hex"),
		name,
		scopes,
		portfolios: portfolios.includes("*") ? ["*"] : [...new Set(portfolios)],
		expires: days ? now + days * 864e5 : 0,
		created: now,
		lastUsed: 0,
		client,
		activity: []
	};
	await env.store.set("agentKeys/" + hex(token), k);
	return {
		token,
		key: shown(k)
	};
}
async function keys(req, env, rest) {
	const { uid } = await person(req, env);
	const mine = () => env.store.list("agentKeys", ["uid", uid]);
	if (req.method === "GET" && !rest) return json((await mine()).map(([, k]) => shown(k)).sort((a, b) => b.created - a.created));
	if (req.method === "POST" && !rest) return json(await makeKey(env, uid, await body(req), "key"), 201);
	if (req.method === "DELETE" && rest) {
		const hit = (await mine()).find(([, k]) => k.id === rest) ?? fail(404, "No key with that id.");
		await env.store.del("agentKeys/" + hit[0]);
		return json({ removed: rest });
	}
	return fail(405, "Not something this address does.");
}
const okRedirect = (u) => {
	try {
		const x = new URL(u);
		return x.protocol === "https:" || x.protocol === "http:" && [
			"localhost",
			"127.0.0.1",
			"[::1]"
		].includes(x.hostname);
	} catch {
		return false;
	}
};
const withQuery = (u, q) => {
	const x = new URL(u);
	for (const [k, v] of Object.entries(q)) if (v != null) x.searchParams.set(k, v);
	return x.toString();
};
async function take(store, path) {
	let got = null;
	await store.update(path, (d) => {
		got = d;
		return null;
	});
	return got;
}
async function oauth(req, env, step, url) {
	const { store, origin } = env;
	if (step === "register" && req.method === "POST") {
		const a = await body(req), uris = Array.isArray(a.redirect_uris) ? a.redirect_uris : [];
		if (!uris.length || uris.length > 10 || !uris.every((u) => typeof u === "string" && u.length < 500 && okRedirect(u))) return oerr("invalid_redirect_uri", "redirect_uris should be https addresses, or http on localhost.");
		const client = {
			client_id: "c_" + randomBytes(12).toString("hex"),
			client_name: String(a.client_name ?? "An AI app").slice(0, 60),
			redirect_uris: uris,
			created: Date.now()
		};
		await store.set("oauthClients/" + client.client_id, client);
		return json({
			...client,
			token_endpoint_auth_method: "none",
			grant_types: ["authorization_code"],
			response_types: ["code"]
		}, 201);
	}
	if (step === "authorize" && req.method === "GET") {
		const q = Object.fromEntries(url.searchParams);
		const c = q.client_id && ID.test(q.client_id) ? await store.get("oauthClients/" + q.client_id) : null;
		const redirect = q.redirect_uri ?? (c?.redirect_uris.length === 1 ? c.redirect_uris[0] : "");
		if (!c || !c.redirect_uris.includes(redirect)) return new Response("This app isn’t registered with LittleBulls, or its return address doesn’t match.", { status: 400 });
		const back = (error) => Response.redirect(withQuery(redirect, {
			error,
			state: q.state
		}), 302);
		if (q.response_type !== "code") return back("unsupported_response_type");
		if (!q.code_challenge || q.code_challenge_method !== "S256") return back("invalid_request");
		const rid = secret("r_");
		await store.set("oauthRequests/" + hex(rid), {
			client: c.client_id,
			name: c.client_name,
			redirect,
			challenge: q.code_challenge,
			state: q.state ?? null,
			scope: q.scope ?? "read trade lists",
			created: Date.now()
		});
		return Response.redirect(`${origin}/#/connect?req=${encodeURIComponent(rid)}`, 302);
	}
	if (step === "request" && req.method === "GET") {
		const r = await store.get("oauthRequests/" + hex(url.searchParams.get("req") ?? ""));
		if (!r || r.created < Date.now() - 6e5) return fail(404, "This request has expired. Start connecting again from the app.");
		return json({
			name: r.name,
			site: new URL(r.redirect).host,
			scopes: String(r.scope).split(" ").filter((x) => x in SCOPES)
		});
	}
	if (step === "approve" && req.method === "POST") {
		const { uid } = await person(req, env), a = await body(req);
		const r = await take(store, "oauthRequests/" + hex(String(a.req ?? "")));
		if (!r || r.created < Date.now() - 6e5) return fail(404, "This request has expired. Start connecting again from the app.");
		if (!a.allow) return json({ redirect: withQuery(r.redirect, {
			error: "access_denied",
			state: r.state
		}) });
		const code = secret("o_");
		const grant = {
			uid,
			client: r.client,
			redirect: r.redirect,
			challenge: r.challenge,
			name: r.name,
			scopes: a.scopes,
			portfolios: a.portfolios,
			days: a.days,
			created: Date.now()
		};
		if (!Array.isArray(a.portfolios) || !a.portfolios.length) fail(400, "Pick at least one portfolio, or all of them.");
		await store.set("oauthCodes/" + hex(code), grant);
		return json({ redirect: withQuery(r.redirect, {
			code,
			state: r.state
		}) });
	}
	if (step === "token" && req.method === "POST") {
		const a = await body(req);
		if (a.grant_type !== "authorization_code") return oerr("unsupported_grant_type", "Only authorization_code is supported.");
		const g = await take(store, "oauthCodes/" + hex(String(a.code ?? "")));
		if (!g || g.created < Date.now() - 3e5 || g.client !== a.client_id || a.redirect_uri && a.redirect_uri !== g.redirect) return oerr("invalid_grant", "That code isn’t valid, has been used, or has expired.");
		if (sha(String(a.code_verifier ?? "")).toString("base64url") !== g.challenge) return oerr("invalid_grant", "The code_verifier doesn’t match.");
		const { token, key } = await makeKey(env, g.uid, g, "oauth");
		return json({
			access_token: token,
			token_type: "Bearer",
			scope: key.scopes.join(" "),
			...key.expires ? { expires_in: Math.floor((key.expires - Date.now()) / 1e3) } : {}
		}, 200, { "Cache-Control": "no-store" });
	}
	return fail(404, "Not found");
}
const oerr = (error, error_description) => json({
	error,
	error_description
}, 400);
const meta = (origin) => ({
	resource: {
		resource: origin + "/api/mcp",
		authorization_servers: [origin],
		scopes_supported: Object.keys(SCOPES),
		bearer_methods_supported: ["header"],
		resource_name: "LittleBulls"
	},
	server: {
		issuer: origin,
		authorization_endpoint: origin + "/api/oauth/authorize",
		token_endpoint: origin + "/api/oauth/token",
		registration_endpoint: origin + "/api/oauth/register",
		response_types_supported: ["code"],
		grant_types_supported: ["authorization_code"],
		code_challenge_methods_supported: ["S256"],
		token_endpoint_auth_methods_supported: ["none"],
		scopes_supported: Object.keys(SCOPES)
	}
});
const VERSIONS = [
	"2025-11-25",
	"2025-06-18",
	"2025-03-26",
	"2024-11-05"
];
const INSTRUCTIONS = "LittleBulls is a stock market game for learning: every portfolio uses pretend money. Each portfolio trades on one exchange in its currency. Symbols are Yahoo Finance style: RELIANCE.NS (India), AAPL (USA), VOD.L (London), BTC-INR (a coin in rupees), ^NSEI (an index). Start with list_portfolios, then get_portfolio. Use search with the portfolio’s exchange to find symbols it can trade. Market orders only work while that market is open.";
async function mcp(req, env, pub) {
	if (req.method !== "POST") return json({ error: "Send MCP messages with POST." }, 405, { Allow: "POST, OPTIONS" });
	const ctx = pub ? { env } : await agent(req, env);
	const m = await req.json().catch(() => null);
	if (!m || m.jsonrpc !== "2.0" || typeof m.method !== "string") return json({
		jsonrpc: "2.0",
		id: null,
		error: {
			code: -32600,
			message: "Invalid request"
		}
	}, 400);
	if (m.id === void 0) return new Response(null, {
		status: 202,
		headers: CORS
	});
	const ok = (result) => json({
		jsonrpc: "2.0",
		id: m.id,
		result
	});
	const err = (code, message) => json({
		jsonrpc: "2.0",
		id: m.id,
		error: {
			code,
			message
		}
	});
	switch (m.method) {
		case "initialize": return ok({
			protocolVersion: VERSIONS.includes(m.params?.protocolVersion) ? m.params.protocolVersion : VERSIONS[0],
			capabilities: { tools: {} },
			serverInfo: {
				name: "littlebulls",
				title: "LittleBulls",
				version: "1.0.0"
			},
			instructions: INSTRUCTIONS
		});
		case "ping": return ok({});
		case "tools/list": return ok({ tools: visible(ctx).map((o) => ({
			name: o.name,
			title: o.title,
			description: o.description,
			inputSchema: o.input,
			annotations: {
				title: o.title,
				readOnlyHint: o.method === "GET",
				destructiveHint: o.method === "DELETE",
				openWorldHint: false
			}
		})) });
		case "tools/call": {
			const op = visible(ctx).find((o) => o.name === m.params?.name);
			if (!op) return err(-32602, `No tool called ${m.params?.name}${pub ? " here. Account tools are at /api/mcp with an access key." : " that this key can use."}`);
			try {
				return ok({ content: [{
					type: "text",
					text: JSON.stringify(await run(op, m.params.arguments ?? {}, ctx))
				}] });
			} catch (e) {
				if (e instanceof Fail) return ok({
					content: [{
						type: "text",
						text: e.message
					}],
					isError: true
				});
				throw e;
			}
		}
		default: return err(-32601, `${m.method} isn’t supported`);
	}
}
function openapi(origin) {
	const paths = {};
	for (const o of OPS) {
		const inPath = [...o.path.matchAll(/\{(\w+)\}/g)].map((x) => x[1]), props = Object.entries(o.input.properties);
		const e = {
			operationId: o.name,
			summary: o.title,
			description: o.description,
			tags: [o.scope ? "Account" : "Market"],
			parameters: props.filter(([k]) => inPath.includes(k) || o.method !== "POST").map(([k, p]) => ({
				name: k,
				in: inPath.includes(k) ? "path" : "query",
				required: inPath.includes(k) || o.input.required.includes(k),
				description: p.description,
				schema: {
					...p,
					description: void 0
				}
			})),
			responses: {
				200: { description: "OK" },
				400: { description: "Something in the request is wrong; error says what" },
				...o.scope ? {
					401: { description: "No valid key" },
					403: { description: "The key isn’t allowed to" }
				} : {}
			}
		};
		if (o.method === "POST") e.requestBody = {
			required: true,
			content: { "application/json": { schema: {
				...o.input,
				properties: Object.fromEntries(props.filter(([k]) => !inPath.includes(k))),
				required: o.input.required.filter((k) => !inPath.includes(k))
			} } }
		};
		if (o.scope) e.security = [{ key: [o.scope] }];
		(paths["/api/v1" + o.path] ??= {})[o.method.toLowerCase()] = e;
	}
	return {
		openapi: "3.1.0",
		info: {
			title: "LittleBulls API",
			version: "1.0.0",
			description: INSTRUCTIONS + " Account calls need \"Authorization: Bearer <key>\" with a key from Settings → AI agents. Errors are {\"error\": \"…\"}. MCP: " + origin + "/api/mcp (account) and " + origin + "/api/mcp/public (market only)."
		},
		servers: [{ url: origin }],
		paths,
		components: { securitySchemes: { key: {
			type: "http",
			scheme: "bearer",
			description: "An access key from Settings → AI agents, or an OAuth access token"
		} } }
	};
}
const CORS = {
	"Access-Control-Allow-Origin": "*",
	"Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
	"Access-Control-Allow-Headers": "Authorization, Content-Type, Mcp-Protocol-Version, Mcp-Session-Id",
	"Access-Control-Expose-Headers": "WWW-Authenticate"
};
const DAY = { "Cache-Control": "s-maxage=86400, stale-while-revalidate=604800" };
const json = (data, status = 200, headers = {}) => new Response(JSON.stringify(data), {
	status,
	headers: {
		"Content-Type": "application/json",
		...CORS,
		...headers
	}
});
async function body(req) {
	const text = await req.text();
	if (text.length > 2e4) fail(413, "That’s too much to send.");
	if ((req.headers.get("content-type") ?? "").includes("application/x-www-form-urlencoded")) return Object.fromEntries(new URLSearchParams(text));
	try {
		return text ? JSON.parse(text) : {};
	} catch {
		return fail(400, "The body should be JSON.");
	}
}
function match(method, path) {
	const parts = path.split("/");
	for (const op of OPS) {
		const t = op.path.split("/");
		if (op.method !== method || t.length !== parts.length) continue;
		const params = {};
		if (t.every((x, i) => x.startsWith("{") ? (params[x.slice(1, -1)] = decodeURIComponent(parts[i])) !== "" : x === parts[i])) return {
			op,
			params
		};
	}
	return null;
}
async function handle(req, env) {
	const url = new URL(req.url), path = url.pathname.replace(/\/+$/, "") || "/";
	if (req.method === "OPTIONS") return new Response(null, {
		status: 204,
		headers: CORS
	});
	try {
		if (path.startsWith("/.well-known/oauth-protected-resource")) return json(meta(env.origin).resource, 200, DAY);
		if (path.startsWith("/.well-known/oauth-authorization-server") || path.startsWith("/.well-known/openid-configuration")) return json(meta(env.origin).server, 200, DAY);
		if (path === "/api/mcp" || path === "/api/mcp/public") return await mcp(req, env, path.endsWith("public"));
		if (path.startsWith("/api/oauth/")) return await oauth(req, env, path.slice(11), url);
		if (path === "/api/v1" || path === "/api/v1/openapi.json") return json(openapi(env.origin), 200, DAY);
		if (path === "/api/v1/keys" || path.startsWith("/api/v1/keys/")) return await keys(req, env, path.slice(13));
		if (path.startsWith("/api/v1/")) {
			const m = match(req.method, path.slice(7)) ?? fail(404, "No such call. /api/v1/openapi.json lists them all.");
			const args = {
				...Object.fromEntries(url.searchParams),
				...req.method === "POST" ? await body(req) : {},
				...m.params
			};
			return json(await run(m.op, args, m.op.scope ? await agent(req, env) : { env }), req.method === "POST" ? 201 : 200, m.op.scope ? { "Cache-Control": "no-store" } : { "Cache-Control": "s-maxage=5, stale-while-revalidate=30" });
		}
		return fail(404, "Not found");
	} catch (e) {
		if (e instanceof Fail) return json({ error: e.message }, e.status, e.status === 401 ? { "WWW-Authenticate": `Bearer resource_metadata="${env.origin}/.well-known/oauth-protected-resource"` } : {});
		console.error(e);
		return json({ error: "Something went wrong on our side. Try again." }, 500);
	}
}
// server/vercel.ts
const sa = () => JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT ?? "{}");
let db;
const fs = () => db ??= (async () => {
	const [{ cert, getApps, initializeApp }, { getFirestore }] = await Promise.all([import("firebase-admin/app"), import("firebase-admin/firestore")]);
	const d = getFirestore(getApps()[0] ?? initializeApp({ credential: cert(sa()) }));
	d.settings({ ignoreUndefinedProperties: true });
	return d;
})();
const store = {
	get: async (path) => (await (await fs()).doc(path).get()).data() ?? null,
	set: async (path, d) => {
		await (await fs()).doc(path).set(d);
	},
	del: async (path) => {
		await (await fs()).doc(path).delete();
	},
	list: async (coll, where) => {
		const c = (await fs()).collection(coll);
		return (await (where ? c.where(where[0], "==", where[1]) : c).get()).docs.map((d) => [d.id, d.data()]);
	},
	update: async (path, fn) => {
		const f = await fs();
		return f.runTransaction(async (t) => {
			const ref = f.doc(path), s = await t.get(ref), next = fn(s.exists ? s.data() : null);
			if (next) t.set(ref, next);
			else if (s.exists) t.delete(ref);
			return next;
		});
	}
};
let certs;
const b64 = (s) => Buffer.from(s, "base64url");
async function verifyUser(token) {
	const [h, p, sig] = token.split("."), head = JSON.parse(b64(h).toString()), body = JSON.parse(b64(p).toString());
	if (!certs || certs.at < Date.now()) {
		const r = await fetch("https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com");
		certs = {
			at: Date.now() + 36e5,
			keys: await r.json()
		};
	}
	const pid = sa().project_id, now = Date.now() / 1e3, key = certs.keys[head.kid];
	if (!(head.alg === "RS256" && key && createVerify("RSA-SHA256").update(h + "." + p).verify(key, b64(sig)) && body.aud === pid && body.iss === "https://securetoken.google.com/" + pid && body.exp > now && body.iat <= now + 60 && body.sub)) throw new Error("bad token");
	return { uid: body.sub };
}
function serve(req) {
	const u = new URL(req.url), origin = process.env.PUBLIC_ORIGIN ?? `${req.headers.get("x-forwarded-proto") ?? "https"}://${req.headers.get("x-forwarded-host") ?? u.host}`;
	return handle(req, {
		store,
		verifyUser,
		origin,
		market: httpMarket(process.env.MARKET_ORIGIN ?? origin)
	});
}
export { serve as DELETE, serve as GET, serve as OPTIONS, serve as POST };
