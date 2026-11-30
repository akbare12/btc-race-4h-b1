// Apex-Ultra V8 — varian V1 (akun b1) — BTC scalp race 4 jam, bar 1 menit cbBTC/USDC.
// 5 layer: L1 anti-chop, L2 trend + pure-LP, L3 scale-in 2x$100, L4 stop/trailing + staged
// exit, L5 quota engine (garansi >= 20 filled trades). Deterministik: tanpa clock, env,
// random; semua keputusan dari bar + fills + state. Node 22, erasable TS, stdlib only.
import { runBars, type BarsState, type BuyInput, type SellInput, type Bar } from './vendor/makefun-bars.ts';

const SYM = 'CBBTC';

// --- varian V1 ---
const EMA_FAST = 12;
const EMA_SLOW = 40;
const ROC_LOOKBACK = 35;
const ROC_ENTRY_BPS = 40;
const ROC_CHASE_LOOKBACK = 10;
const ROC_CHASE_MAX_BPS = 75;
const PUREL_WINDOW = 20;
const PUREL_MIN_BPS = 8;
const RANGE_WINDOW = 30;
const RANGE_MIN_BPS = 60;
const ER_MIN = 0.35;
const TRANCHE = 100_000_000n; // $100 per chunk (min notional)
const TRANCHES_PER_BAR = 2; // scale-in $200/bar
const MAX_SCALE_BARS = 5; // full size $1.000
const FULL_TARGET = 950_000_000n; // berhenti scale-in saat nilai posisi >= $950
const BUY_SLIP = 12; // gap-shield gratis
const SELL_SLIP = 100;
const STOP_INIT_BPS = -70n; // initial stop 70 bps
const TRAIL_ARM_BPS = 30n; // trailing aktif saat profit >= 30 bps
const TRAIL_DIST_BPS = 100n; // trailing 100 bps dari peak
const PACER_START = 200; // scored bar mulai quota engine
const PACER_EXIT_BAR = 220; // hold kalah/kecil di-staged-exit dari bar ini
const PACER_LAST = 238; // pacer berhenti (sisa bar tidak cukup untuk pasangan probe)
const PROBE_NOTIONAL = 100_500_000n; // $100.50 micro-probe
const TRIM_NOTIONAL = 108_000_000n; // trim $108
const REBUY_NOTIONAL = 105_000_000n; // re-buy $105
const TRIM_MIN_PROFIT = 300_000_000n; // hold menang: profit >= $300
const STAGE_MIN_VALUE = 200_000_000n; // staged exit hanya untuk posisi > $200

// --- state (modul, deterministik) ---
const closes: number[] = [];
const highs: number[] = [];
const lows: number[] = [];
const pureLs: number[] = [];
let emaFastWarm: number[] = [];
let emaSlowWarm: number[] = [];
let emaFast: number | null = null;
let emaSlow: number | null = null;
let filledTrades = 0;
let scaleBars = 0;
let peakProfitBps = 0n;
let exitBarsLeft = 0;
let probeArmed = false;
let probeHeld = false;
let probeId: string | null = null;
let probeSellId: string | null = null;
let trimWaiting: string | null = null;
let rebuyPending = false;
let rebuyId: string | null = null;
let idSeq = 1;

function nextId(prefix: string): string {
  return `${prefix}${idSeq++}`;
}

function emaStep(warm: number[], value: number | null, span: number, close: number): number | null {
  if (value !== null) return value + (2 / (span + 1)) * (close - value);
  warm.push(close);
  if (warm.length === span) return warm.reduce((a, x) => a + x, 0) / span;
  return null;
}

function pushBar(bar: Bar): void {
  const c = Number(bar.c);
  closes.push(c);
  highs.push(Number(bar.h));
  lows.push(Number(bar.l));
  const depth = bar.c_depth.length > 0 ? Number(bar.c_depth[0]) : 0;
  pureLs.push(depth > 0 && c > 0 ? depth / Math.sqrt(c) : 0);
  emaFast = emaStep(emaFastWarm, emaFast, EMA_FAST, c);
  emaSlow = emaStep(emaSlowWarm, emaSlow, EMA_SLOW, c);
}

/** qty (qty_scale 8) untuk nilai `notional` quote units pada harga `price` (price_scale 5), dibulatkan ke atas. */
function qtyFor(notional: bigint, price: bigint): bigint {
  return (notional * 10_000_000n + price - 1n) / price;
}

function rocBps(lookback: number): number | null {
  const n = closes.length;
  if (n <= lookback) return null;
  const ago = closes[n - 1 - lookback];
  if (ago <= 0) return null;
  return ((closes[n - 1] - ago) / ago) * 10_000;
}

function rangeBps(): number | null {
  const n = closes.length;
  if (n < RANGE_WINDOW) return null;
  let hi = -Infinity;
  let lo = Infinity;
  for (let i = n - RANGE_WINDOW; i < n; i++) {
    if (highs[i] > hi) hi = highs[i];
    if (lows[i] < lo) lo = lows[i];
  }
  const c = closes[n - 1];
  if (c <= 0) return null;
  return ((hi - lo) / c) * 10_000;
}

function kaufmanEr(): number | null {
  const n = closes.length;
  if (n <= RANGE_WINDOW) return null;
  let sum = 0;
  for (let i = n - RANGE_WINDOW; i < n; i++) sum += Math.abs(closes[i] - closes[i - 1]);
  if (sum <= 0) return null;
  return Math.abs(closes[n - 1] - closes[n - 1 - RANGE_WINDOW]) / sum;
}

function pureLChangeBps(): number | null {
  const n = pureLs.length;
  if (n <= PUREL_WINDOW) return null;
  const ago = pureLs[n - 1 - PUREL_WINDOW];
  if (ago <= 0) return null;
  return ((pureLs[n - 1] - ago) / ago) * 10_000;
}

/** L1: pasar hidup (range + efisiensi cukup). */
function chopOk(): boolean {
  const r = rangeBps();
  const er = kaufmanEr();
  return r !== null && er !== null && r >= RANGE_MIN_BPS && er >= ER_MIN;
}

/** L2: tren + pure-LP + anti-chase. */
function trendOk(): boolean {
  if (emaFast === null || emaSlow === null || emaFast <= emaSlow) return false;
  const roc = rocBps(ROC_LOOKBACK);
  if (roc === null || roc < ROC_ENTRY_BPS) return false;
  const pl = pureLChangeBps();
  if (pl === null || pl < PUREL_MIN_BPS) return false;
  const chase = rocBps(ROC_CHASE_LOOKBACK);
  if (chase === null || chase >= ROC_CHASE_MAX_BPS) return false;
  return true;
}

/** Profit posisi dalam bps terhadap cost (bigint, bisa negatif). */
function profitBps(state: BarsState, held: { qty: bigint; cost: bigint }): bigint {
  if (held.cost <= 0n) return 0n;
  const value = state.value(SYM, held.qty);
  return ((value - held.cost) * 10_000n) / held.cost;
}

/** Staged exit 2 bar: bar pertama jual setengah chunk $100, bar kedua sisanya. */
function stagedExitOrders(state: BarsState, held: { qty: bigint; cost: bigint }): SellInput[] {
  const close = state.close(SYM);
  if (close === null || close <= 0n) return [{ side: 'sell', symbol: SYM, qty: held.qty, max_slippage_bps: SELL_SLIP }];
  const value = state.value(SYM, held.qty);
  if (exitBarsLeft <= 1 || value <= STAGE_MIN_VALUE) {
    exitBarsLeft = 0;
    return [{ side: 'sell', symbol: SYM, qty: held.qty, max_slippage_bps: SELL_SLIP }];
  }
  const nChunks = Number(value / TRANCHE);
  const half = Math.max(1, Math.ceil(nChunks / 2));
  const chunkQty = qtyFor(TRANCHE, close);
  const orders: SellInput[] = [];
  let remaining = held.qty;
  for (let i = 0; i < half && remaining > 0n; i++) {
    const q = remaining <= chunkQty ? remaining : chunkQty;
    orders.push({ side: 'sell', symbol: SYM, qty: q, max_slippage_bps: SELL_SLIP });
    remaining -= q;
  }
  exitBarsLeft -= 1;
  return orders;
}

function scaleInOrders(state: BarsState): BuyInput[] {
  const orders: BuyInput[] = [];
  let cash = state.cash;
  for (let i = 0; i < TRANCHES_PER_BAR && cash >= TRANCHE; i++) {
    orders.push({ side: 'buy', symbol: SYM, notional_quote_units: TRANCHE, max_slippage_bps: BUY_SLIP });
    cash -= TRANCHE;
  }
  if (orders.length > 0) scaleBars += 1;
  return orders;
}

await runBars({
  onBatch(state, batch) {
    for (const bar of batch.bars) if (bar.symbol === SYM) pushBar(bar);
    for (const f of batch.fills) if (f.status === 'filled') filledTrades += 1;

    // Konfirmasi fill pacer dari bar sebelumnya.
    if (probeId !== null) {
      const pf = batch.fills.find((f) => f.client_id === probeId);
      if (pf !== undefined) {
        if (pf.status === 'filled') probeHeld = true;
        probeId = null;
      }
    }
    if (probeSellId !== null) {
      const ps = batch.fills.find((f) => f.client_id === probeSellId);
      if (ps !== undefined) {
        if (ps.status === 'filled') probeHeld = false;
        probeSellId = null;
      }
    }
    if (trimWaiting !== null) {
      const tf = batch.fills.find((f) => f.client_id === trimWaiting);
      if (tf !== undefined) {
        if (tf.status === 'filled') rebuyPending = true;
        trimWaiting = null;
      }
    }
    if (rebuyId !== null) {
      const rf = batch.fills.find((f) => f.client_id === rebuyId);
      if (rf !== undefined) {
        if (rf.status === 'filled') rebuyPending = false;
        rebuyId = null;
      }
    }

    if (state.warmingUp) return [];
    const scored = state.seq - state.warmupBars;
    const held = state.positions.get(SYM);
    const close = state.close(SYM);
    if (close === null || close <= 0n) return [];

    // Exit yang sedang berjalan selalu didahulukan; pacer ikut berhenti.
    if (exitBarsLeft > 0) {
      if (held === undefined) {
        exitBarsLeft = 0;
        probeHeld = false;
        return [];
      }
      probeArmed = false;
      probeHeld = false;
      trimWaiting = null;
      rebuyPending = false;
      return stagedExitOrders(state, held);
    }

    // --- posisi dipegang ---
    if (held !== undefined) {
      // Probe micro ($100.50) yang terisi -> jual habis, ulangi tiap bar sampai terisi.
      if (probeArmed || probeHeld) {
        probeArmed = false;
        probeSellId = nextId('ps');
        return [{ side: 'sell', symbol: SYM, qty: held.qty, max_slippage_bps: SELL_SLIP, client_id: probeSellId }];
      }
      const pb = profitBps(state, held);
      if (pb > peakProfitBps) peakProfitBps = pb;
      const value = state.value(SYM, held.qty);
      // L4: stop awal + trailing stop.
      if (pb <= STOP_INIT_BPS || (peakProfitBps >= TRAIL_ARM_BPS && pb <= peakProfitBps - TRAIL_DIST_BPS)) {
        probeArmed = false;
        probeHeld = false;
        trimWaiting = null;
        rebuyPending = false;
        exitBarsLeft = 2;
        return stagedExitOrders(state, held);
      }
      // L5: re-buy setelah trim terisi.
      if (rebuyPending && state.cash >= REBUY_NOTIONAL) {
        rebuyId = nextId('rb');
        return [{ side: 'buy', symbol: SYM, notional_quote_units: REBUY_NOTIONAL, max_slippage_bps: BUY_SLIP, client_id: rebuyId }];
      }
      // L5: hold menang -> trim $108 lalu re-buy $105 (selama kuota < 20).
      if (scored >= PACER_START && scored < PACER_LAST && filledTrades < 20 && value - held.cost >= TRIM_MIN_PROFIT && trimWaiting === null && !rebuyPending) {
        const q = qtyFor(TRIM_NOTIONAL, close);
        if (q < held.qty) {
          trimWaiting = nextId('tr');
          return [{ side: 'sell', symbol: SYM, qty: q, max_slippage_bps: SELL_SLIP, client_id: trimWaiting }];
        }
      }
      // L5: hold kalah/kecil di bar >= 220 -> staged exit dulu, baru flat pacer.
      if (scored >= PACER_START && scored >= PACER_EXIT_BAR && filledTrades < 20 && value - held.cost < TRIM_MIN_PROFIT) {
        exitBarsLeft = 2;
        return stagedExitOrders(state, held);
      }
      // L3: lanjut scale-in selama tren inti hidup dan kuota bar belum habis.
      if (scaleBars < MAX_SCALE_BARS && value < FULL_TARGET && emaFast !== null && emaSlow !== null && emaFast > emaSlow) {
        const roc = rocBps(ROC_LOOKBACK);
        if (roc !== null && roc >= ROC_ENTRY_BPS) return scaleInOrders(state);
      }
      return [];
    }

    // --- flat ---
    peakProfitBps = 0n;
    scaleBars = 0;
    // Probe yang terisi bar lalu -> jual sekarang; kalau tertolak, ulangi probe.
    if (probeArmed) {
      probeArmed = false;
      return [];
    }
    // L5: flat pacer micro-probe $100.50 (buy bar t, sell bar t+1).
    if (scored >= PACER_START && scored < PACER_LAST && filledTrades < 20 && state.cash >= PROBE_NOTIONAL) {
      probeId = nextId('pb');
      probeArmed = true;
      return [{ side: 'buy', symbol: SYM, notional_quote_units: PROBE_NOTIONAL, max_slippage_bps: BUY_SLIP, client_id: probeId }];
    }
    // L1 + L2: entry baru -> mulai scale-in.
    if (chopOk() && trendOk()) return scaleInOrders(state);
    return [];
  },
});
