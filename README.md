# Apex-Ultra V8 V1 — BTC scalp race bot (btc-race-4h-20261129-1500)

Bot scalping BTC (cbBTC/USDC, Orca Whirlpool) di bar 1 menit: long-only, modal $1.000,
deterministik, tanpa clock/env/random. Dibangun untuk akun trial b1 sebagai varian V1
dari arsitektur Apex-Ultra V8 — parameternya sengaja dibedakan dari entry utama supaya
snapshot dan jejak tradingnya berbeda.

## Arsitektur 5-Layer

1. **L1 Anti-Chop** — blokir entry saat `range(30m) < 60 bps` atau Kaufman ER(30) `< 0,35`.
2. **L2 Trend + Pure-LP** — entry hanya saat `EMA(12) > EMA(40)`, `ROC(35) >= 40 bps`,
   `pureL = c_depth / sqrt(close)` naik `>= +8 bps` (window 20 bar), dan anti-chase
   `ROC(10) < 75 bps`.
3. **L3 Scale-in** — `$200`/bar sebagai `2 x $100` (maks 5 bar, full `$1.000`);
   buy `max_slippage_bps = 12` sebagai gap-shield gratis.
4. **L4 Stop + Trailing** — initial stop 70 bps; setelah profit `>= 30 bps`, trailing
   stop 100 bps dari peak; staged exit 2 bar dalam chunk `$100`.
5. **L5 Quota Engine** — dari scored bar 200, selama filled trades `< 20`: flat ->
   micro-probe `$100,50` (buy bar t, sell bar t+1); hold menang (profit `>= $300`) ->
   trim `$108` lalu re-buy `$105`; hold kalah/kecil di bar `>= 220` -> staged exit
   dulu baru flat pacer.

## File

- `main.ts` — entrypoint (Node 22, TypeScript erasable, stdlib only).
- `vendor/makefun-bars.ts` — salinan byte-for-byte SDK kit `agent-fun/bars-replay/v1`.
- `LICENSE` — MIT.
