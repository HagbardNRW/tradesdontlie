/**
 * TradingView helper: turns a wave (swing high/low) into a full rulebook plan
 * (golden pocket, entry, stop behind the wick + ATR buffer, TP1/TP2, CRV incl. fees,
 * 15m volume threshold, alerts) and exports plans as one Pine Script indicator.
 */
import { GRANULARITY_MS, getCandles, getContract, getTicker, type ProductType } from "./api.js";
import { atr, average, goldenPocket, splitClosed } from "./indicators.js";

export interface SetupInput {
  symbol: string; // Bitget symbol, e.g. SOLUSDT
  direction: "long" | "short";
  swing_high: number;
  swing_low: number;
  entry?: number;
  wick_extreme?: number;
  stop_buffer_atr?: number; // 0.3–0.5
  tp1?: number;
  tp2?: number;
  atr_5m?: number;
  vol_avg_15m?: number;
  taker_fee?: number;
}

export interface MarketFacts {
  price?: number;
  time?: number;
  atr5m?: number;
  volAvg15m?: number;
  takerFee?: number;
  source: string;
  errors: string[];
}

export interface Alarm {
  name: string;
  price: number;
  condition: string;
}

export interface SetupPlan {
  symbol: string;
  tv_symbol: string;
  direction: "long" | "short";
  zone_from: number;
  zone_to: number;
  entry: number;
  stop: number;
  stop_reference: number;
  stop_buffer: number;
  tp1: number;
  tp2: number;
  tp_source: string;
  risk: number;
  fee_distance: number;
  fees_included: boolean;
  crv_tp1: number;
  crv_tp2: number;
  crv_ok: boolean;
  vol_threshold_1_3?: number;
  vol_threshold_1_5?: number;
  atr5m?: number;
  price?: number;
  price_time?: number;
  alarms: Alarm[];
  warnings: string[];
  data_source: string;
}

/** Fetches ATR(14) 5m, 15m volume average and taker fee from Bitget. Never throws. */
export async function fetchMarketFacts(symbol: string, productType: ProductType, signal?: AbortSignal): Promise<MarketFacts> {
  const facts: MarketFacts = { source: "Bitget", errors: [] };
  const now = Date.now();
  await Promise.all([
    getTicker(symbol, productType, signal)
      .then(t => {
        facts.price = Number(t.lastPr);
        facts.time = Number(t.ts);
      })
      .catch(e => facts.errors.push(`Kurs: ${(e as Error).message}`)),
    getCandles(symbol, productType, "5m", 60, signal)
      .then(c => {
        facts.atr5m = atr(splitClosed(c, GRANULARITY_MS["5m"], now).closed, 14);
      })
      .catch(e => facts.errors.push(`ATR 5m: ${(e as Error).message}`)),
    getCandles(symbol, productType, "15m", 30, signal)
      .then(c => {
        const closed = splitClosed(c, GRANULARITY_MS["15m"], now).closed;
        facts.volAvg15m = average(closed.slice(-20).map(x => x.volume));
      })
      .catch(e => facts.errors.push(`Volumen 15m: ${(e as Error).message}`)),
    getContract(symbol, productType, signal)
      .then(c => {
        facts.takerFee = Number(c.takerFeeRate);
      })
      .catch(e => facts.errors.push(`Gebühren: ${(e as Error).message}`))
  ]);
  return facts;
}

/** Step for "round numbers" near a price, e.g. 1 for 59.6, 1000 for 43,700, 0.01 for 0.74. */
export function roundStep(price: number): number {
  return Math.pow(10, Math.floor(Math.log10(price)) - 1) * (price / Math.pow(10, Math.floor(Math.log10(price))) >= 5 ? 10 : 1);
}

export function tickDecimals(price: number): number {
  const abs = Math.abs(price);
  return abs >= 1000 ? 1 : abs >= 10 ? 2 : abs >= 1 ? 3 : abs >= 0.01 ? 5 : 8;
}

const round = (n: number, d: number) => Number(n.toFixed(d));

export function tvSymbol(symbol: string): string {
  return `BITGET:${symbol}.P`;
}

export function buildPlan(input: SetupInput, facts?: MarketFacts): SetupPlan {
  const { direction, swing_high: hi, swing_low: lo } = input;
  if (!(hi > lo)) throw new Error("swing_high muss größer als swing_low sein.");
  const warnings: string[] = [];
  const sign = direction === "long" ? 1 : -1;
  const d = tickDecimals(hi);
  const range = hi - lo;

  const gp = goldenPocket(direction, hi, lo);
  // near edge = where price enters the zone first; far edge = deeper end
  const nearEdge = direction === "short" ? gp.from : gp.to;
  const farEdge = direction === "short" ? gp.to : gp.from;

  const entry = input.entry ?? nearEdge;

  const atr5m = input.atr_5m ?? facts?.atr5m;
  if (!atr5m || !Number.isFinite(atr5m)) {
    throw new Error("ATR (5m) fehlt: Bitget nicht erreichbar. Gib atr_5m manuell an (z. B. aus dem ATR-Indikator in TradingView, Länge 14, 5m-Chart).");
  }
  const bufFactor = input.stop_buffer_atr ?? 0.5;
  const buffer = atr5m * bufFactor;
  const stopRef = input.wick_extreme ?? farEdge;
  let stop = stopRef - sign * buffer;

  // Rule 3: never directly at a round number. If one lies between the wick and the stop
  // (or just beyond the stop), move the stop past it by 0.3 ATR.
  const step = roundStep(stopRef);
  const nextRound = direction === "short" ? Math.ceil(stopRef / step) * step : Math.floor(stopRef / step) * step;
  const roundBetween = direction === "short" ? nextRound >= stopRef && nextRound <= stop + 0.25 * atr5m : nextRound <= stopRef && nextRound >= stop - 0.25 * atr5m;
  if (roundBetween) {
    stop = nextRound - sign * 0.3 * atr5m;
    warnings.push(`Runde Zahl ${nextRound} lag am Stop, Stop dahinter gelegt.`);
  }

  if (input.wick_extreme === undefined) {
    warnings.push("Stop ist vorläufig: berechnet hinter der Zonen-Kante. Nach dem Trigger mit wick_extreme (Dochtende) neu rechnen.");
  }

  // Default targets: fib levels of the same wave (0.382 retracement, then the wave's extreme)
  let tpSource = "eigene Ziele";
  const tp1 = input.tp1 ?? (direction === "short" ? lo + range * 0.382 : hi - range * 0.382);
  const tp2 = input.tp2 ?? (direction === "short" ? lo : hi);
  if (input.tp1 === undefined || input.tp2 === undefined) {
    tpSource = "Standard: 0,382-Fib und Wellen-Extrem. Besser durch echte Gegenzonen (FVG, POC, Gegen-Golden-Pocket) ersetzen.";
  }

  const takerFee = input.taker_fee ?? facts?.takerFee;
  const feesIncluded = takerFee !== undefined && Number.isFinite(takerFee);
  const feeDist = feesIncluded ? entry * takerFee! * 2 : 0;
  const risk = (entry - stop) * sign;
  if (risk <= 0) throw new Error("Stop liegt auf der falschen Seite des Entry. Prüfe entry, wick_extreme und Richtung.");
  const crv = (tp: number) => ((tp - entry) * sign - feeDist) / (risk + feeDist);
  const crv1 = crv(tp1);
  const crv2 = crv(tp2);
  if (crv2 < 2) warnings.push(`CRV bis TP2 nur ${crv2.toFixed(2)}: Regel verlangt mindestens 1:2. Position verkleinern oder auslassen.`);
  if ((tp1 - entry) * sign <= 0) warnings.push("TP1 liegt nicht in Trade-Richtung.");
  if (!feesIncluded) warnings.push("Gebühren nicht abrufbar: CRV ist ohne Gebühren.");

  const vol = input.vol_avg_15m ?? facts?.volAvg15m;
  const tp75 = entry + (tp1 - entry) * 0.75;
  const zoneWord = direction === "short" ? "Short" : "Long";

  const alarms: Alarm[] = [
    { name: `${zoneWord}-Zone erreicht`, price: round(nearEdge, d), condition: direction === "short" ? "Kurs steigt über" : "Kurs fällt unter" },
    { name: "Zone ungültig (15m-Schluss dahinter)", price: round(farEdge, d), condition: direction === "short" ? "15m schließt über" : "15m schließt unter" },
    { name: "Stop", price: round(stop, d), condition: direction === "short" ? "Kurs steigt über" : "Kurs fällt unter" },
    { name: "75 % Weg zu TP1: Gewinn sichern vorbereiten", price: round(tp75, d), condition: direction === "short" ? "Kurs fällt unter" : "Kurs steigt über" },
    { name: "TP1 (50 % schließen, Stop auf Einstand +0,1 %)", price: round(tp1, d), condition: direction === "short" ? "Kurs fällt unter" : "Kurs steigt über" },
    { name: "TP2 (30 % schließen)", price: round(tp2, d), condition: direction === "short" ? "Kurs fällt unter" : "Kurs steigt über" }
  ];

  return {
    symbol: input.symbol,
    tv_symbol: tvSymbol(input.symbol),
    direction,
    zone_from: round(Math.min(gp.from, gp.to), d),
    zone_to: round(Math.max(gp.from, gp.to), d),
    entry: round(entry, d),
    stop: round(stop, d),
    stop_reference: round(stopRef, d),
    stop_buffer: buffer,
    tp1: round(tp1, d),
    tp2: round(tp2, d),
    tp_source: tpSource,
    risk,
    fee_distance: feeDist,
    fees_included: feesIncluded,
    crv_tp1: crv1,
    crv_tp2: crv2,
    crv_ok: crv2 >= 2,
    vol_threshold_1_3: vol ? vol * 1.3 : undefined,
    vol_threshold_1_5: vol ? vol * 1.5 : undefined,
    atr5m,
    price: facts?.price,
    price_time: facts?.time,
    alarms,
    warnings,
    data_source: facts && facts.errors.length < 4 ? `Bitget${facts.errors.length ? " (teilweise)" : ""}` : "manuelle Eingaben"
  };
}

// ---------------- Pine Script export ----------------

function pineNum(n: number): string {
  return Number.isFinite(n) ? String(n) : "na";
}

/**
 * One indicator for all plans. Each chart tab shows only the plan whose symbol matches
 * the tab (BITGET:SOLUSDT.P shows the SOLUSDT plan). Alerts via alert(): in TradingView
 * create one alert per tab with condition "Any alert() function call".
 */
export function pineScript(plans: SetupPlan[], title = "HagbardNRW – Setup-Zonen"): string {
  const blocks = plans
    .map(
      p => `    if str.startswith(syminfo.ticker, "${p.symbol}")
        isShort := ${p.direction === "short"}
        zLo := ${pineNum(p.zone_from)}
        zHi := ${pineNum(p.zone_to)}
        entry := ${pineNum(p.entry)}
        sl := ${pineNum(p.stop)}
        tp1 := ${pineNum(p.tp1)}
        tp2 := ${pineNum(p.tp2)}
        found := true`
    )
    .join("\n");

  return `//@version=6
// Generiert vom bitget-mcp-server (TradingView-Helfer). Neu erzeugen, wenn sich ein Setup ändert.
// Symbole: ${plans.map(p => p.tv_symbol).join(", ")}
// Alarme: pro Tab einen Alarm anlegen, Bedingung "${title}" -> "Jeder alert()-Funktionsaufruf".
// Der Trigger-Alarm wertet die Kerzen des Charts aus: dafür den Chart auf 15m stellen.
indicator("${title}", overlay = true, max_lines_count = 50, max_boxes_count = 10, max_labels_count = 50)

volFactor = input.float(1.3, "Volumen-Faktor Trigger", minval = 1.0, step = 0.1)
showLabels = input.bool(true, "Beschriftung anzeigen")

var bool isShort = false
var float zLo = na
var float zHi = na
var float entry = na
var float sl = na
var float tp1 = na
var float tp2 = na
var bool found = false

if barstate.isfirst
${blocks}

drawLevel(float price, color col, string txt, string style) =>
    line.new(bar_index - 40, price, bar_index, price, extend = extend.right, color = col, width = 2, style = style)
    if showLabels
        label.new(bar_index + 3, price, txt + " " + str.tostring(price), style = label.style_label_left, color = color.new(col, 80), textcolor = col, size = size.small)

var bool drawn = false
if found and barstate.islast and not drawn
    drawn := true
    zoneCol = isShort ? color.red : color.green
    box.new(bar_index - 40, zHi, bar_index, zLo, border_color = zoneCol, bgcolor = color.new(zoneCol, 85), extend = extend.right)
    drawLevel(entry, color.blue, isShort ? "SHORT Entry" : "LONG Entry", line.style_solid)
    drawLevel(sl, color.red, "SL", line.style_solid)
    drawLevel(tp1, color.green, "TP1 50%", line.style_dashed)
    drawLevel(tp2, color.green, "TP2 30%", line.style_dashed)

// ---- Alarme ----
volAvg = ta.sma(volume, 20)[1]
upperWick = high - math.max(open, close)
lowerWick = math.min(open, close) - low
tp75 = entry + (tp1 - entry) * 0.75

zoneTouch = isShort ? high >= zLo : low <= zHi
trigger = isShort ? (high >= zLo and close < zLo and close < open and upperWick > 0 and volume >= volFactor * volAvg) : (low <= zHi and close > zHi and close > open and lowerWick > 0 and volume >= volFactor * volAvg)
invalid = isShort ? close > zHi : close < zLo
slHit = isShort ? high >= sl : low <= sl
tp75Hit = isShort ? low <= tp75 : high >= tp75
tp1Hit = isShort ? low <= tp1 : high >= tp1
tp2Hit = isShort ? low <= tp2 : high >= tp2

if found
    if zoneTouch
        alert(syminfo.ticker + ": Kurs in der " + (isShort ? "Short" : "Long") + "-Zone. Auf 15m-Schluss warten.", alert.freq_once_per_bar)
    if trigger and barstate.isconfirmed
        alert(syminfo.ticker + ": TRIGGER erfüllt (Schluss zurück durch die Kante, Docht, Farbe, Volumen " + str.tostring(volume / volAvg, "#.##") + "x). Regelcheck machen!", alert.freq_once_per_bar_close)
    if invalid and barstate.isconfirmed
        alert(syminfo.ticker + ": Schluss hinter der Zone. Setup ungültig.", alert.freq_once_per_bar_close)
    if slHit
        alert(syminfo.ticker + ": Stop-Level " + str.tostring(sl) + " erreicht.", alert.freq_once_per_bar)
    if tp75Hit
        alert(syminfo.ticker + ": 75 % des Wegs zu TP1. Gewinnmitnahme vorbereiten.", alert.freq_once_per_bar)
    if tp1Hit
        alert(syminfo.ticker + ": TP1 erreicht. 50 % sichern, Stop auf Einstand +0,1 %.", alert.freq_once_per_bar)
    if tp2Hit
        alert(syminfo.ticker + ": TP2 erreicht. 30 % sichern, Rest als Runner.", alert.freq_once_per_bar)
`;
}
