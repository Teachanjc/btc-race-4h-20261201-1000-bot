import { runBars } from "./vendor/makefun-bars.ts";
import type { BarsState, Batch, OrderInput } from "./vendor/makefun-bars.ts";

const SYMBOL = "CBBTC";
const LOT_NOTIONAL = 100_000_000n;
const MAX_LOTS = 10;
const WARMUP_BARS = 76;
const TREND_EXIT_BARS = 76;
const DEADBAND_BPS = 5;
const TAKE_PROFIT_BPS = 80;
const GRID_BPS = 20;
const STEP_BPS = 8;
const MAX_SLIPPAGE_BPS = 100;
const PRICE_SCALE = 100000;

class Ema {
  private alpha: number;
  private value: number | null = null;
  constructor(period: number) {
    this.alpha = 2 / (period + 1);
  }
  update(price: number): number {
    if (this.value === null) {
      this.value = price;
    } else {
      this.value = price * this.alpha + this.value * (1 - this.alpha);
    }
    return this.value;
  }
  get current(): number {
    return this.value === null ? 0 : this.value;
  }
}

interface Lot {
  id: number;
  qty: bigint;
  entry: number;
}

const fastMom = new Ema(5);
const slowMom = new Ema(15);
const fastTrend = new Ema(30);
const slowTrend = new Ema(120);
let barsSeen = 0;
let lots: Lot[] = [];
let nextId = 1;
let anchor: number | null = null;
let lastBuyClose: number | null = null;
let prevMom = false;

function closeOf(state: BarsState): number | null {
  const c = state.close(SYMBOL);
  return c === null ? null : Number(c) / PRICE_SCALE;
}

function sellAllOrder(state: BarsState): OrderInput[] {
  const held = state.positions.get(SYMBOL);
  if (held === undefined || held.qty <= 0n) return [];
  return [{ side: "sell", symbol: SYMBOL, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `x${nextId++}` }];
}

function applyFills(state: BarsState, batch: Batch, close: number): void {
  for (const fill of batch.fills) {
    if (fill.symbol !== SYMBOL || fill.status !== "filled") continue;
    if (fill.side === "buy") {
      lots.push({ id: nextId++, qty: BigInt(fill.qty), entry: Number(fill.price) / PRICE_SCALE });
      lastBuyClose = close;
    } else if (fill.client_id.startsWith("x")) {
      lots = [];
      lastBuyClose = null;
    } else {
      const tag = Number(fill.client_id.slice(1));
      lots = lots.filter((lot) => lot.id !== tag);
    }
  }
  const held = state.positions.get(SYMBOL);
  const heldQty = held === undefined ? 0n : held.qty;
  const lotsQty = lots.reduce((sum, lot) => sum + lot.qty, 0n);
  if (heldQty === 0n) {
    lots = [];
    lastBuyClose = null;
  } else if (lotsQty !== heldQty) {
    const cost = held === undefined ? 0n : BigInt(held.cost);
    const entry = Number(cost) * 100 / Number(heldQty);
    lots = [{ id: nextId++, qty: heldQty, entry }];
  }
}

function onBatch(state: BarsState, batch: Batch): OrderInput[] {
  const close = closeOf(state);
  if (close === null) return [];
  barsSeen += 1;
  const ema5 = fastMom.update(close);
  const ema15 = slowMom.update(close);
  const ema30 = fastTrend.update(close);
  const ema120 = slowTrend.update(close);
  applyFills(state, batch, close);
  if (barsSeen < WARMUP_BARS || state.warmingUp) return [];
  if (anchor === null || close > anchor) anchor = close;
  const down = ema30 < ema120 * (1 - DEADBAND_BPS / 10000);
  const mom = close > ema5 && ema5 > ema15;
  if (down && barsSeen >= TREND_EXIT_BARS && lots.length > 0) {
    const orders = sellAllOrder(state);
    lots = [];
    anchor = close;
    lastBuyClose = null;
    prevMom = mom;
    return orders;
  }
  const orders: OrderInput[] = [];
  const room = state.weightRoom(SYMBOL);
  if (lots.length < MAX_LOTS && state.cash >= LOT_NOTIONAL && room >= LOT_NOTIONAL) {
    if (mom && !prevMom) {
      orders.push({ side: "buy", symbol: SYMBOL, notional_quote_units: LOT_NOTIONAL, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `b${nextId++}` });
    } else if (lots.length > 0 && close <= anchor * (1 - GRID_BPS / 10000)) {
      orders.push({ side: "buy", symbol: SYMBOL, notional_quote_units: LOT_NOTIONAL, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `b${nextId++}` });
      anchor = close;
    } else if (lots.length > 0 && lastBuyClose !== null && close >= lastBuyClose * (1 + STEP_BPS / 10000)) {
      orders.push({ side: "buy", symbol: SYMBOL, notional_quote_units: LOT_NOTIONAL, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `b${nextId++}` });
    }
  }
  prevMom = mom;
  for (const lot of [...lots]) {
    if (close >= lot.entry * (1 + TAKE_PROFIT_BPS / 10000)) {
      orders.push({ side: "sell", symbol: SYMBOL, qty: lot.qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `s${lot.id}` });
      lots = lots.filter((other) => other.id !== lot.id);
    }
  }
  if (lots.length === 0) {
    anchor = close;
    lastBuyClose = null;
  }
  return orders;
}

await runBars({ onBatch });
