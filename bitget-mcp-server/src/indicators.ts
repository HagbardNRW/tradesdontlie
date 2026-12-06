import type { Candle } from "./api.js";

/** EMA seeded with the SMA of the first `period` values. Returns NaN if too few values. */
export function ema(values: number[], period: number): number {
  if (values.length < period) return NaN;
  const k = 2 / (period + 1);
  let e = values.slice(0, period).reduce((a, b) => a + b, 0) / period;
  for (let i = period; i < values.length; i++) e = values[i] * k + e * (1 - k);
  return e;
}

/** Wilder ATR over closed candles. */
export function atr(candles: Candle[], period: number): number {
  if (candles.length < period + 1) return NaN;
  const trs: number[] = [];
  for (let i = 1; i < candles.length; i++) {
    const c = candles[i];
    const prev = candles[i - 1].close;
    trs.push(Math.max(c.high - c.low, Math.abs(c.high - prev), Math.abs(c.low - prev)));
  }
  let a = trs.slice(0, period).reduce((x, y) => x + y, 0) / period;
  for (let i = period; i < trs.length; i++) a = (a * (period - 1) + trs[i]) / period;
  return a;
}

export function average(values: number[]): number {
  return values.length ? values.reduce((a, b) => a + b, 0) / values.length : NaN;
}

/** Splits candles into closed ones and the still-open last candle (if its period has not ended). */
export function splitClosed(candles: Candle[], periodMs: number, now = Date.now()): { closed: Candle[]; open?: Candle } {
  const last = candles[candles.length - 1];
  if (last && last.ts + periodMs > now) return { closed: candles.slice(0, -1), open: last };
  return { closed: candles };
}

/**
 * Golden pocket (61.8–65 % retracement) of a wave.
 * Short zone: wave from swing high down to swing low, retracement measured up from the low.
 * Long zone: wave from swing low up to swing high, retracement measured down from the high.
 */
export function goldenPocket(direction: "long" | "short", swingHigh: number, swingLow: number) {
  const range = swingHigh - swingLow;
  if (direction === "short") {
    return { from: swingLow + range * 0.618, to: swingLow + range * 0.65 };
  }
  return { from: swingHigh - range * 0.65, to: swingHigh - range * 0.618 };
}

/** Rounds to a sensible number of significant decimals for display. */
export function fmt(n: number, digits?: number): string {
  if (!Number.isFinite(n)) return "n/a";
  if (digits !== undefined) return n.toFixed(digits);
  const abs = Math.abs(n);
  const d = abs >= 1000 ? 1 : abs >= 10 ? 2 : abs >= 1 ? 3 : abs >= 0.01 ? 5 : 8;
  return n.toFixed(d);
}

export function pct(n: number, digits = 2): string {
  return Number.isFinite(n) ? `${(n * 100).toFixed(digits)} %` : "n/a";
}

/** German time (Europe/Berlin) for display. */
export function berlinTime(ms: number): string {
  return new Date(ms).toLocaleString("de-DE", { timeZone: "Europe/Berlin", hour12: false });
}
