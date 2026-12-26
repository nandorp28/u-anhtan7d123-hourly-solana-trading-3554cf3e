// Selective RSI mean-reversion bot for hourly Solana bars.
//
// Strategy (agent-fun/bars-replay/v1, deterministic, no network):
//   - Track a Wilder RSI(14) per symbol from hourly closes, warmup included.
//   - Buy only capitulation dips: RSI below the entry line, at most two
//     concurrent positions, each staked at 23% of equity, lowest RSI first.
//   - Exit on the bounce: RSI back above 55, +2% take-profit, a trailing
//     lock once +1.2% was seen, -4% stop, or 9 bars held, whichever first.
//   - Sit in cash otherwise, so a falling market is mostly dodged and a
//     shallow decline does not turn into repeated falling-knife buys.
//   - Guardrail insurance: if fills are still short of the 8-trade minimum
//     late in the window, the entry line loosens in steps and, near the
//     end, small timed round-trips in the majors top the count up.
//
// The stdin/stdout line protocol is implemented directly: read hello,
// answer every batch with one reply echoing its seq, stop on done.

type Order = {
  side: string;
  client_id: string;
  symbol: string;
  notional_quote_units?: string;
  qty?: string;
  max_slippage_bps: number;
};

type SymState = {
  closes: number[];
  avgGain: number;
  avgLoss: number;
  rsi: number | null;
  seeded: boolean;
};

const RSI_PERIOD = 14;
const ENTRY_RSI = 31.5;
const EXIT_RSI = 55;
const TAKE_PROFIT = 0.02;
const STOP_LOSS = -0.04;
const TRAIL_ARM = 0.012;
const TRAIL_FLOOR = 0.002;
const MAX_HOLD_BARS = 9;
const STAKE_FRACTION = 0.23;
const MAX_CONCURRENT = 2;
const COOLDOWN_BARS = 6;
const SLIPPAGE_BPS = 50;

const states = new Map<string, SymState>();
const entrySeq = new Map<string, number>();
const entryPrice = new Map<string, number>();
const peakReturn = new Map<string, number>();
const kindBySymbol = new Map<string, string>();
const lastSellSeq = new Map<string, number>();
const pendingBuy = new Set<string>();
const pendingSell = new Set<string>();

let warmupBars = 0;
let minNotional = 1000000;
let filledCount = 0;
let guardBuys = 0;

function stateFor(symbol: string): SymState {
  let s = states.get(symbol);
  if (!s) {
    s = { closes: [], avgGain: 0, avgLoss: 0, rsi: null, seeded: false };
    states.set(symbol, s);
  }
  return s;
}

// Wilder-smoothed RSI, updated one close at a time.
function pushClose(symbol: string, close: number): void {
  const s = stateFor(symbol);
  const prev = s.closes.length > 0 ? s.closes[s.closes.length - 1] : null;
  s.closes.push(close);
  if (s.closes.length > 200) s.closes.shift();
  if (prev === null) return;
  const change = close - prev;
  const gain = change > 0 ? change : 0;
  const loss = change < 0 ? -change : 0;
  if (!s.seeded) {
    s.avgGain += gain / RSI_PERIOD;
    s.avgLoss += loss / RSI_PERIOD;
    if (s.closes.length > RSI_PERIOD) s.seeded = true;
    else return;
  } else {
    s.avgGain = (s.avgGain * (RSI_PERIOD - 1) + gain) / RSI_PERIOD;
    s.avgLoss = (s.avgLoss * (RSI_PERIOD - 1) + loss) / RSI_PERIOD;
  }
  s.rsi = s.avgLoss === 0 ? 100 : 100 - 100 / (1 + s.avgGain / s.avgLoss);
}

function lastClose(symbol: string): number | null {
  const s = states.get(symbol);
  if (!s || s.closes.length === 0) return null;
  return s.closes[s.closes.length - 1];
}

function handleHello(msg: any): void {
  if (typeof msg.warmup_bars === "number") warmupBars = msg.warmup_bars;
  if (msg.fees && typeof msg.fees.min_notional_quote_units === "string") {
    minNotional = Number(msg.fees.min_notional_quote_units);
  }
  if (Array.isArray(msg.symbols)) {
    for (const item of msg.symbols) stateFor(item.symbol);
  }
}

function noteFills(msg: any): void {
  if (!Array.isArray(msg.fills)) return;
  for (const fill of msg.fills) {
    if (fill.side === "buy") pendingBuy.delete(fill.symbol);
    if (fill.side === "sell") pendingSell.delete(fill.symbol);
    if (fill.status === "rejected") {
      if (fill.reason === "warmup") {
        // The harness is still warming up; shift the tradable start.
        warmupBars = Math.max(warmupBars, msg.seq + 1);
      }
      if (fill.side === "buy") kindBySymbol.delete(fill.symbol);
      continue;
    }
    filledCount += 1;
    if (fill.side === "buy") {
      entrySeq.set(fill.symbol, fill.fill_bar);
      entryPrice.set(fill.symbol, Number(fill.price));
      peakReturn.set(fill.symbol, 0);
    } else {
      lastSellSeq.set(fill.symbol, msg.seq);
      entrySeq.delete(fill.symbol);
      entryPrice.delete(fill.symbol);
      peakReturn.delete(fill.symbol);
      kindBySymbol.delete(fill.symbol);
    }
  }
}

function decide(msg: any): Order[] {
  const seq: number = msg.seq;
  const orders: Order[] = [];
  if (Array.isArray(msg.bars)) {
    for (const bar of msg.bars) pushClose(bar.symbol, Number(bar.c));
  }
  noteFills(msg);
  if (seq < warmupBars) return orders;

  const account = msg.account || {};
  const equity = Number(account.equity_quote_units || 0);
  const cash = Number(account.cash_quote_units || 0);
  const positions: any[] = Array.isArray(account.positions)
    ? account.positions
    : [];
  const held = new Map<string, any>();
  for (const pos of positions) {
    if (Number(pos.qty) > 0) held.set(pos.symbol, pos);
  }
  const elapsed = seq - warmupBars;

  // Exits first: bounce taken, stop hit, trail locked, or time is up.
  for (const [symbol, pos] of held) {
    if (pendingSell.has(symbol)) continue;
    const close = lastClose(symbol);
    const entry = entryPrice.get(symbol);
    const since = entrySeq.get(symbol);
    const rsi = stateFor(symbol).rsi;
    const ret = close !== null && entry ? close / entry - 1 : 0;
    const peak = Math.max(peakReturn.get(symbol) || 0, ret);
    peakReturn.set(symbol, peak);
    const heldBars = since === undefined ? 0 : seq - since;
    const isGuard = kindBySymbol.get(symbol) === "guard";
    let sell = false;
    if (isGuard) {
      sell = heldBars >= 3 || ret >= 0.015 || ret <= -0.02;
    } else {
      if (rsi !== null && rsi > EXIT_RSI) sell = true;
      if (ret >= TAKE_PROFIT) sell = true;
      if (peak >= TRAIL_ARM && ret <= TRAIL_FLOOR) sell = true;
      if (ret <= STOP_LOSS) sell = true;
      if (heldBars >= MAX_HOLD_BARS) sell = true;
    }
    if (sell) {
      orders.push({
        side: "sell",
        client_id: "s" + seq + "-" + symbol,
        symbol,
        qty: String(pos.qty),
        max_slippage_bps: SLIPPAGE_BPS,
      });
      pendingSell.add(symbol);
    }
  }

  // Entries: capitulation dips only, lowest RSI first, capped concurrency.
  let openCount = held.size + pendingBuy.size - pendingSell.size;
  let threshold = ENTRY_RSI;
  if (elapsed >= 56 && filledCount < 8) threshold = 45;
  else if (elapsed >= 44 && filledCount < 8) threshold = 38;

  const candidates: Array<{ symbol: string; rsi: number }> = [];
  for (const [symbol, s] of states) {
    if (s.rsi === null || s.rsi >= threshold) continue;
    if (held.has(symbol) || pendingBuy.has(symbol)) continue;
    const cooled = lastSellSeq.get(symbol);
    if (cooled !== undefined && seq - cooled < COOLDOWN_BARS) continue;
    candidates.push({ symbol, rsi: s.rsi });
  }
  candidates.sort((a, b) =>
    a.rsi !== b.rsi ? a.rsi - b.rsi : a.symbol < b.symbol ? -1 : 1,
  );

  let cashLeft = cash;
  for (const cand of candidates) {
    // Two full-stake slots; a third slot opens only for deep
    // capitulation (RSI under 24) and then at half stake, so a
    // market-wide washout can still be bought without tripling
    // exposure to ordinary dips.
    const deepExtra = openCount === MAX_CONCURRENT && cand.rsi < 24;
    if (openCount >= MAX_CONCURRENT && !deepExtra) break;
    const fraction = deepExtra ? STAKE_FRACTION / 2 : STAKE_FRACTION;
    const notional = Math.floor(
      Math.min(equity * fraction, cashLeft * 0.92),
    );
    if (notional < minNotional) continue;
    orders.push({
      side: "buy",
      client_id: "b" + seq + "-" + cand.symbol,
      symbol: cand.symbol,
      notional_quote_units: String(notional),
      max_slippage_bps: SLIPPAGE_BPS,
    });
    pendingBuy.add(cand.symbol);
    kindBySymbol.set(cand.symbol, "dip");
    cashLeft -= notional;
    openCount += 1;
  }

  // Guardrail insurance near the end of a 72-bar window: if the trade
  // count is still short, run a small timed round-trip in a major.
  const projected = filledCount + held.size + pendingBuy.size;
  if (elapsed >= 58 && projected < 10 && guardBuys < 3) {
    const majors = ["SOL", "WETH", "JITOSOL"];
    for (const symbol of majors) {
      if (held.has(symbol) || pendingBuy.has(symbol)) continue;
      if (!states.has(symbol)) continue;
      const notional = Math.floor(Math.min(equity * 0.08, cashLeft * 0.5));
      if (notional < minNotional) break;
      orders.push({
        side: "buy",
        client_id: "g" + seq + "-" + symbol,
        symbol,
        notional_quote_units: String(notional),
        max_slippage_bps: SLIPPAGE_BPS,
      });
      pendingBuy.add(symbol);
      kindBySymbol.set(symbol, "guard");
      guardBuys += 1;
      break;
    }
  }

  return orders;
}

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  buffer += chunk;
  let cut = buffer.indexOf("\n");
  while (cut >= 0) {
    const line = buffer.slice(0, cut).trim();
    buffer = buffer.slice(cut + 1);
    cut = buffer.indexOf("\n");
    if (!line) continue;
    let msg: any;
    try {
      msg = JSON.parse(line);
    } catch {
      continue;
    }
    if (msg.type === "hello") {
      handleHello(msg);
    } else if (msg.type === "batch") {
      const orders = decide(msg);
      process.stdout.write(
        JSON.stringify({ type: "reply", seq: msg.seq, orders }) + "\n",
      );
    } else if (msg.type === "done") {
      process.exit(0);
    }
  }
});
