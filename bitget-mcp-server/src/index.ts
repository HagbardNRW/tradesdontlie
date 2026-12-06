#!/usr/bin/env node
/**
 * bitget-mcp-server: read-only Bitget futures market data over MCP (stdio).
 * Public endpoints only, no API key, no trading.
 */
import { McpServer } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import * as z from "zod/v4";
import {
  CHARACTER_LIMIT,
  GRANULARITIES,
  GRANULARITY_MS,
  PRODUCT_TYPES,
  getCandles,
  getContract,
  getDepth,
  getFunding,
  getOpenInterest,
  getTicker,
  getTickers,
  normalizeSymbol,
  type ProductType,
  type RawTicker
} from "./api.js";
import { atr, average, berlinTime, ema, fmt, goldenPocket, pct, splitClosed } from "./indicators.js";
import { buildPlan, fetchMarketFacts, pineScript, type SetupPlan } from "./setup.js";
import { writeFile } from "node:fs/promises";
import { isAbsolute } from "node:path";

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: true } as const;

const symbolField = z
  .string()
  .min(2)
  .max(40)
  .describe("Contract symbol, e.g. 'BTCUSDT', 'SOLUSDT'. Short forms like 'sol' or 'SOLUSDT.P' are accepted.");
const productTypeField = z.enum(PRODUCT_TYPES).default("USDT-FUTURES").describe("Bitget product type. Default USDT-FUTURES.");
const formatField = z.enum(["markdown", "json"]).default("markdown").describe("'markdown' for readable text, 'json' for structured data");

function text(t: string) {
  return { content: [{ type: "text" as const, text: t }] };
}
function json(data: Record<string, unknown>) {
  return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }], structuredContent: data };
}

function tickerView(t: RawTicker) {
  return {
    symbol: t.symbol,
    last: Number(t.lastPr),
    mark: t.markPrice !== undefined ? Number(t.markPrice) : undefined,
    index: t.indexPrice !== undefined ? Number(t.indexPrice) : undefined,
    bid: t.bidPr !== undefined ? Number(t.bidPr) : undefined,
    ask: t.askPr !== undefined ? Number(t.askPr) : undefined,
    high24h: Number(t.high24h),
    low24h: Number(t.low24h),
    change24h: Number(t.change24h),
    volume24h_base: Number(t.baseVolume),
    volume24h_usdt: Number(t.usdtVolume ?? t.quoteVolume ?? NaN),
    funding_rate: t.fundingRate !== undefined ? Number(t.fundingRate) : undefined,
    open_interest_base: t.holdingAmount !== undefined ? Number(t.holdingAmount) : undefined,
    ts: Number(t.ts),
    time_berlin: berlinTime(Number(t.ts))
  };
}

function createServer(): McpServer {
  const server = new McpServer({ name: "bitget-mcp-server", version: "1.0.0" });

  // ---- Ticker ----
  server.registerTool(
    "bitget_get_ticker",
    {
      title: "Get Bitget futures ticker",
      description: `Current Bitget futures price for one contract: last, mark, index, bid/ask, 24h high/low/change, 24h volume, funding rate and open interest, with the time in German time.

Use this whenever a live Bitget price with source and time is needed. Example: "Wo steht SOL auf Bitget?" -> symbol="SOLUSDT".`,
      inputSchema: z.strictObject({ symbol: symbolField, product_type: productTypeField, response_format: formatField }),
      annotations: READ_ONLY
    },
    async ({ symbol, product_type, response_format }, ctx) => {
      const sym = normalizeSymbol(symbol, product_type);
      const t = tickerView(await getTicker(sym, product_type, ctx.mcpReq.signal));
      if (response_format === "json") return json(t);
      return text(
        [
          `# ${t.symbol} (Bitget ${product_type})`,
          `Kurs ${fmt(t.last)} | Mark ${fmt(t.mark ?? NaN)} | Index ${fmt(t.index ?? NaN)} | Stand ${t.time_berlin} (Berlin)`,
          `Bid ${fmt(t.bid ?? NaN)} / Ask ${fmt(t.ask ?? NaN)}`,
          `24h: ${pct(t.change24h)} | Hoch ${fmt(t.high24h)} | Tief ${fmt(t.low24h)} | Volumen ${fmt(t.volume24h_usdt, 0)} USDT`,
          `Funding ${pct(t.funding_rate ?? NaN, 4)} | Open Interest ${fmt(t.open_interest_base ?? NaN)} ${t.symbol.replace(/USDT$|PERP$|USD$/, "")}`
        ].join("\n")
      );
    }
  );

  // ---- Tickers list / scanner ----
  server.registerTool(
    "bitget_list_tickers",
    {
      title: "List / scan Bitget futures tickers",
      description: `Lists all Bitget futures contracts of a product type, sorted and filtered, for market scans.

sort_by: 'volume' (24h USDT volume), 'change' (24h change), 'abs_change' (biggest movers either way), 'funding'.
Pagination via limit/offset; the result gives next_offset when more rows exist.
Example: "Top-Verlierer mit Volumen über 50 Mio" -> sort_by="change", order="asc", min_volume_usdt=50000000.`,
      inputSchema: z.strictObject({
        product_type: productTypeField,
        sort_by: z.enum(["volume", "change", "abs_change", "funding"]).default("volume").describe("Sort key"),
        order: z.enum(["desc", "asc"]).default("desc").describe("Sort order"),
        min_volume_usdt: z.number().min(0).default(0).describe("Only contracts with at least this 24h USDT volume"),
        limit: z.number().int().min(1).max(200).default(25).describe("Rows to return"),
        offset: z.number().int().min(0).default(0).describe("Rows to skip, for pagination"),
        response_format: formatField
      }),
      annotations: READ_ONLY
    },
    async ({ product_type, sort_by, order, min_volume_usdt, limit, offset, response_format }, ctx) => {
      const rows = (await getTickers(product_type, ctx.mcpReq.signal))
        .map(tickerView)
        .filter(t => (Number.isFinite(t.volume24h_usdt) ? t.volume24h_usdt : 0) >= min_volume_usdt);
      const key = (t: ReturnType<typeof tickerView>) =>
        sort_by === "volume"
          ? t.volume24h_usdt
          : sort_by === "change"
            ? t.change24h
            : sort_by === "abs_change"
              ? Math.abs(t.change24h)
              : (t.funding_rate ?? 0);
      rows.sort((a, b) => (order === "desc" ? key(b) - key(a) : key(a) - key(b)));

      const render = (n: number) => {
        const items = rows.slice(offset, offset + n);
        const nextOffset = offset + items.length;
        const hasMore = rows.length > nextOffset;
        const page = {
          total: rows.length,
          count: items.length,
          offset,
          tickers: items,
          has_more: hasMore,
          ...(hasMore ? { next_offset: nextOffset } : {})
        };
        if (response_format === "json") return { page, text: JSON.stringify(page, null, 2) };
        const lines = [
          `# Bitget ${product_type}: ${items.length} von ${rows.length} (sortiert nach ${sort_by}, ${order})`,
          items[0] ? `Stand ${items[0].time_berlin} (Berlin)` : "",
          "",
          "Symbol | Kurs | 24h | Volumen USDT | Funding",
          "---|---|---|---|---",
          ...items.map(
            t => `${t.symbol} | ${fmt(t.last)} | ${pct(t.change24h)} | ${fmt(t.volume24h_usdt, 0)} | ${pct(t.funding_rate ?? NaN, 4)}`
          )
        ];
        if (hasMore) lines.push("", `Mehr: erneut aufrufen mit offset=${nextOffset}.`);
        return { page, text: lines.join("\n") };
      };

      let n = limit;
      let result = render(n);
      while (n > 1 && result.text.length > CHARACTER_LIMIT) {
        n = Math.ceil(n / 2);
        result = render(n);
      }
      return response_format === "json"
        ? { content: [{ type: "text" as const, text: result.text }], structuredContent: result.page }
        : text(result.text);
    }
  );

  // ---- Candles ----
  server.registerTool(
    "bitget_get_candles",
    {
      title: "Get Bitget futures candles",
      description: `OHLCV candles for a Bitget futures contract, oldest first, times in German time. Up to 1000 candles (enough for EMA50/EMA200 on 4h).
The last candle may still be open; 'closed' tells you which. Volume is in the base coin.

Example: "15m-Kerzen von SOL" -> symbol="SOLUSDT", granularity="15m", limit=50.`,
      inputSchema: z.strictObject({
        symbol: symbolField,
        product_type: productTypeField,
        granularity: z.enum(GRANULARITIES).default("15m").describe("Candle size: 1m 3m 5m 15m 30m 1H 4H 6H 12H 1D 1W"),
        limit: z.number().int().min(1).max(1000).default(100).describe("Number of candles (max 1000)"),
        response_format: formatField
      }),
      annotations: READ_ONLY
    },
    async ({ symbol, product_type, granularity, limit, response_format }, ctx) => {
      const sym = normalizeSymbol(symbol, product_type);
      const candles = await getCandles(sym, product_type, granularity, limit, ctx.mcpReq.signal);
      const now = Date.now();
      let rows = candles.map(c => ({ ...c, time_berlin: berlinTime(c.ts), closed: c.ts + GRANULARITY_MS[granularity] <= now }));

      const render = () => {
        if (response_format === "json") {
          const data = { symbol: sym, granularity, count: rows.length, candles: rows };
          return { data, text: JSON.stringify(data) };
        }
        const lines = [
          `# ${sym} ${granularity} (Bitget, ${rows.length} Kerzen, älteste zuerst)`,
          "Zeit (Berlin) | Open | High | Low | Close | Volumen | geschlossen",
          "---|---|---|---|---|---|---",
          ...rows.map(c => `${c.time_berlin} | ${fmt(c.open)} | ${fmt(c.high)} | ${fmt(c.low)} | ${fmt(c.close)} | ${fmt(c.volume)} | ${c.closed ? "ja" : "nein"}`)
        ];
        return { data: undefined, text: lines.join("\n") };
      };
      let result = render();
      // Keep the newest candles when the answer is too long
      while (rows.length > 1 && result.text.length > CHARACTER_LIMIT) {
        rows = rows.slice(Math.floor(rows.length / 2));
        result = render();
      }
      if (result.data) return { content: [{ type: "text" as const, text: result.text }], structuredContent: result.data };
      return text(result.text);
    }
  );

  // ---- Funding ----
  server.registerTool(
    "bitget_get_funding_rate",
    {
      title: "Get Bitget funding rate",
      description: `Current funding rate of a Bitget futures contract, its interval in hours, next settlement (German time) and limits.
Positive funding: longs pay shorts. Example: "Funding SOL" -> symbol="SOLUSDT".`,
      inputSchema: z.strictObject({ symbol: symbolField, product_type: productTypeField, response_format: formatField }),
      annotations: READ_ONLY
    },
    async ({ symbol, product_type, response_format }, ctx) => {
      const sym = normalizeSymbol(symbol, product_type);
      const f = await getFunding(sym, product_type, ctx.mcpReq.signal);
      const data = {
        symbol: f.symbol,
        funding_rate: Number(f.fundingRate),
        interval_hours: f.fundingRateInterval ? Number(f.fundingRateInterval) : undefined,
        next_settlement: f.nextUpdate ? Number(f.nextUpdate) : undefined,
        next_settlement_berlin: f.nextUpdate ? berlinTime(Number(f.nextUpdate)) : undefined,
        min_rate: f.minFundingRate ? Number(f.minFundingRate) : undefined,
        max_rate: f.maxFundingRate ? Number(f.maxFundingRate) : undefined
      };
      if (response_format === "json") return json(data);
      return text(
        `# Funding ${data.symbol}\nRate ${pct(data.funding_rate, 4)} alle ${data.interval_hours ?? "?"} h | nächste Abrechnung ${data.next_settlement_berlin ?? "n/a"} (Berlin)\n` +
          (data.funding_rate > 0 ? "Longs zahlen an Shorts." : data.funding_rate < 0 ? "Shorts zahlen an Longs." : "Neutral.")
      );
    }
  );

  // ---- Open interest ----
  server.registerTool(
    "bitget_get_open_interest",
    {
      title: "Get Bitget open interest",
      description: `Total open interest of a Bitget futures contract, in the base coin and in USDT at the last price. Example: "OI von ETH" -> symbol="ETHUSDT".`,
      inputSchema: z.strictObject({ symbol: symbolField, product_type: productTypeField, response_format: formatField }),
      annotations: READ_ONLY
    },
    async ({ symbol, product_type, response_format }, ctx) => {
      const sym = normalizeSymbol(symbol, product_type);
      const [oi, t] = await Promise.all([
        getOpenInterest(sym, product_type, ctx.mcpReq.signal),
        getTicker(sym, product_type, ctx.mcpReq.signal)
      ]);
      const data = {
        symbol: sym,
        open_interest_base: oi.size,
        open_interest_usdt: oi.size * Number(t.lastPr),
        ts: oi.ts,
        time_berlin: berlinTime(oi.ts)
      };
      if (response_format === "json") return json(data);
      return text(`# Open Interest ${sym}\n${fmt(data.open_interest_base)} Coins ≈ ${fmt(data.open_interest_usdt, 0)} USDT | Stand ${data.time_berlin} (Berlin)`);
    }
  );

  // ---- Contract config / fees ----
  server.registerTool(
    "bitget_get_contract_info",
    {
      title: "Get Bitget contract info and fees",
      description: `Contract config of a Bitget futures contract: maker/taker fee rates (public default tier, your VIP rate may be lower), min order size, price step, max leverage, funding interval and status.
Use it for fee-inclusive CRV. Example: "Gebühren SOL" -> symbol="SOLUSDT".`,
      inputSchema: z.strictObject({ symbol: symbolField, product_type: productTypeField, response_format: formatField }),
      annotations: READ_ONLY
    },
    async ({ symbol, product_type, response_format }, ctx) => {
      const sym = normalizeSymbol(symbol, product_type);
      const c = await getContract(sym, product_type, ctx.mcpReq.signal);
      const data = {
        symbol: c.symbol,
        maker_fee_rate: Number(c.makerFeeRate),
        taker_fee_rate: Number(c.takerFeeRate),
        min_trade_base: c.minTradeNum ? Number(c.minTradeNum) : undefined,
        min_trade_usdt: c.minTradeUSDT ? Number(c.minTradeUSDT) : undefined,
        price_decimals: c.pricePlace ? Number(c.pricePlace) : undefined,
        max_leverage: c.maxLever ? Number(c.maxLever) : undefined,
        funding_interval_hours: c.fundInterval ? Number(c.fundInterval) : undefined,
        status: c.symbolStatus
      };
      if (response_format === "json") return json(data);
      return text(
        [
          `# ${data.symbol} Kontrakt`,
          `Maker ${pct(data.maker_fee_rate, 3)} | Taker ${pct(data.taker_fee_rate, 3)} (öffentlicher Standardsatz)`,
          `Min. Order ${data.min_trade_base ?? "n/a"} Coins / ${data.min_trade_usdt ?? "n/a"} USDT | Preis-Dezimalen ${data.price_decimals ?? "n/a"}`,
          `Max. Hebel ${data.max_leverage ?? "n/a"} | Funding alle ${data.funding_interval_hours ?? "?"} h | Status ${data.status ?? "n/a"}`
        ].join("\n")
      );
    }
  );

  // ---- Order book ----
  server.registerTool(
    "bitget_get_orderbook",
    {
      title: "Get Bitget order book",
      description: `Order book snapshot (merged depth) of a Bitget futures contract, with the largest bid/ask walls in the snapshot.
A snapshot only: walls can be pulled at any time. Example: "Orderbuch BTC" -> symbol="BTCUSDT", depth="50".`,
      inputSchema: z.strictObject({
        symbol: symbolField,
        product_type: productTypeField,
        depth: z.enum(["5", "15", "50", "max"]).default("50").describe("Levels per side"),
        precision: z.enum(["scale0", "scale1", "scale2", "scale3"]).default("scale0").describe("Price grouping: scale0 = none, scale1 = tick×10, ..."),
        response_format: formatField
      }),
      annotations: READ_ONLY
    },
    async ({ symbol, product_type, depth, precision, response_format }, ctx) => {
      const sym = normalizeSymbol(symbol, product_type);
      const book = await getDepth(sym, product_type, depth, precision, ctx.mcpReq.signal);
      const top = (rows: [number, number][]) => [...rows].sort((a, b) => b[1] - a[1]).slice(0, 3);
      const data = {
        symbol: sym,
        ts: book.ts,
        time_berlin: berlinTime(book.ts),
        best_bid: book.bids[0]?.[0],
        best_ask: book.asks[0]?.[0],
        bid_size_total: book.bids.reduce((s, r) => s + r[1], 0),
        ask_size_total: book.asks.reduce((s, r) => s + r[1], 0),
        largest_bids: top(book.bids),
        largest_asks: top(book.asks),
        bids: book.bids,
        asks: book.asks
      };
      if (response_format === "json") return json(data);
      return text(
        [
          `# Orderbuch ${sym} | ${data.time_berlin} (Berlin)`,
          `Best Bid ${fmt(data.best_bid ?? NaN)} / Best Ask ${fmt(data.best_ask ?? NaN)}`,
          `Summe Bids ${fmt(data.bid_size_total)} vs. Asks ${fmt(data.ask_size_total)} (in ${book.bids.length}/${book.asks.length} Stufen)`,
          `Größte Bids: ${data.largest_bids.map(([p, s]) => `${fmt(p)} (${fmt(s)})`).join(", ")}`,
          `Größte Asks: ${data.largest_asks.map(([p, s]) => `${fmt(p)} (${fmt(s)})`).join(", ")}`,
          "Hinweis: Momentaufnahme, Walls können jederzeit verschwinden."
        ].join("\n")
      );
    }
  );

  // ---- Rulebook metrics (workflow tool) ----
  server.registerTool(
    "bitget_rule_check",
    {
      title: "Rulebook metrics for a setup",
      description: `Collects the numbers a setup check needs in one call, all from Bitget:
- BTC filter facts: BTCUSDT price, distance to EMA50 (4h), last 4h and 24h change, 1h EMA20 slope
- Pair: price with time, 24h change, EMA50 (4h) and distance (gate: no long >5 % below, no short >5 % above; no long after -15 %, no short after +15 % in 24h)
- ATR(14) on 5m and the stop buffer 0.3–0.5 × ATR
- 15m volume: average of the last 20 closed candles, 1.3× / 1.5× thresholds, the last closed candle's ratio, minutes left in the running 15m candle
- Funding and taker/maker fees
- Optional: golden pocket 61.8–65 % from swing_high/swing_low, and CRV incl. fees for entry/stop/tp1/tp2

It reports facts only; trend judgement and trigger decisions stay with the trader.
Example: "Regelcheck SOL short, Welle 64.71 bis 51.71" -> symbol="SOLUSDT", direction="short", swing_high=64.71, swing_low=51.71.`,
      inputSchema: z.strictObject({
        symbol: symbolField,
        direction: z.enum(["long", "short"]).describe("Planned trade direction"),
        product_type: productTypeField,
        swing_high: z.number().positive().optional().describe("High of the last wave, for the golden pocket"),
        swing_low: z.number().positive().optional().describe("Low of the last wave, for the golden pocket"),
        entry: z.number().positive().optional().describe("Planned entry price, for CRV"),
        stop: z.number().positive().optional().describe("Planned stop price, for CRV"),
        tp1: z.number().positive().optional().describe("Target 1"),
        tp2: z.number().positive().optional().describe("Target 2 (CRV rule: at least 1:2 to TP2 incl. fees)"),
        response_format: formatField
      }),
      annotations: READ_ONLY
    },
    async (args, ctx) => {
      const { direction, product_type } = args;
      const signal = ctx.mcpReq.signal;
      const sym = normalizeSymbol(args.symbol, product_type);
      const btc = product_type === "USDT-FUTURES" ? "BTCUSDT" : normalizeSymbol("BTC", product_type);

      const [ticker, c4h, c5m, c15m, funding, contract, btcTicker, btc4h, btc1h] = await Promise.all([
        getTicker(sym, product_type, signal),
        getCandles(sym, product_type, "4H", 200, signal),
        getCandles(sym, product_type, "5m", 60, signal),
        getCandles(sym, product_type, "15m", 30, signal),
        getFunding(sym, product_type, signal).catch(() => undefined),
        getContract(sym, product_type, signal).catch(() => undefined),
        getTicker(btc, product_type, signal),
        getCandles(btc, product_type, "4H", 200, signal),
        getCandles(btc, product_type, "1H", 60, signal)
      ]);

      const now = Date.now();
      const price = Number(ticker.lastPr);
      const change24h = Number(ticker.change24h);
      const ema50_4h = ema(c4h.map(c => c.close), 50);
      const distEma = price / ema50_4h - 1;

      const closed5m = splitClosed(c5m, GRANULARITY_MS["5m"], now).closed;
      const atr5m = atr(closed5m, 14);

      const { closed: closed15, open: open15 } = splitClosed(c15m, GRANULARITY_MS["15m"], now);
      const last20 = closed15.slice(-21, -1);
      const lastClosed = closed15[closed15.length - 1];
      const volAvg = average(last20.map(c => c.volume));
      const minutesLeft = open15 ? Math.max(0, (open15.ts + GRANULARITY_MS["15m"] - now) / 60_000) : 0;

      const btcPrice = Number(btcTicker.lastPr);
      const btcEma50 = ema(btc4h.map(c => c.close), 50);
      const btcClosed4h = splitClosed(btc4h, GRANULARITY_MS["4H"], now).closed;
      const btcLast4h = btcClosed4h[btcClosed4h.length - 1];
      const btc1hCloses = splitClosed(btc1h, GRANULARITY_MS["1H"], now).closed.map(c => c.close);
      const btcEma20_1h = ema(btc1hCloses, 20);
      const btcEma20_1h_prev = ema(btc1hCloses.slice(0, -3), 20);

      const gateEma = direction === "long" ? distEma >= -0.05 : distEma <= 0.05;
      const gate24h = direction === "long" ? change24h > -0.15 : change24h < 0.15;

      const taker = contract ? Number(contract.takerFeeRate) : NaN;
      const maker = contract ? Number(contract.makerFeeRate) : NaN;
      const fundingRate = funding ? Number(funding.fundingRate) : NaN;

      let gp: { from: number; to: number } | undefined;
      if (args.swing_high && args.swing_low && args.swing_high > args.swing_low) {
        gp = goldenPocket(direction, args.swing_high, args.swing_low);
      }

      let crv: Record<string, number | string> | undefined;
      if (args.entry && args.stop && (args.tp1 || args.tp2)) {
        const sign = direction === "long" ? 1 : -1;
        const risk = (args.entry - args.stop) * sign;
        // Fees: taker on entry and exit (worst case), as a price distance
        const feeDist = Number.isFinite(taker) ? args.entry * taker * 2 : 0;
        const r = (tp?: number) => (tp ? ((tp - args.entry!) * sign - feeDist) / (risk + feeDist) : NaN);
        crv = {
          risk_price: risk,
          fee_distance: feeDist,
          crv_tp1: r(args.tp1),
          crv_tp2: r(args.tp2),
          fees_included: Number.isFinite(taker) ? "ja (Taker rein und raus)" : "nein, Gebühren nicht abrufbar"
        };
        if (risk <= 0) crv.warning = "Stop liegt auf der falschen Seite des Entry.";
      }

      const data = {
        symbol: sym,
        direction,
        time_berlin: berlinTime(Number(ticker.ts)),
        price,
        change24h,
        ema50_4h,
        distance_to_ema50_4h: distEma,
        gate_ema50_ok: gateEma,
        gate_24h_ok: gate24h,
        atr14_5m: atr5m,
        stop_buffer_low: atr5m * 0.3,
        stop_buffer_high: atr5m * 0.5,
        vol15m_avg20: volAvg,
        vol15m_threshold_1_3: volAvg * 1.3,
        vol15m_threshold_1_5: volAvg * 1.5,
        last_closed_15m: lastClosed
          ? {
              time_berlin: berlinTime(lastClosed.ts),
              open: lastClosed.open,
              high: lastClosed.high,
              low: lastClosed.low,
              close: lastClosed.close,
              volume: lastClosed.volume,
              volume_ratio: lastClosed.volume / volAvg
            }
          : undefined,
        running_15m: open15 ? { minutes_left: minutesLeft, volume_so_far: open15.volume } : undefined,
        funding_rate: fundingRate,
        maker_fee: maker,
        taker_fee: taker,
        golden_pocket: gp,
        price_in_golden_pocket: gp ? price >= gp.from && price <= gp.to : undefined,
        crv,
        btc: {
          price: btcPrice,
          ema50_4h: btcEma50,
          distance_to_ema50_4h: btcPrice / btcEma50 - 1,
          last_closed_4h_change: btcLast4h ? btcLast4h.close / btcLast4h.open - 1 : NaN,
          change24h: Number(btcTicker.change24h),
          ema20_1h_rising: btcEma20_1h > btcEma20_1h_prev
        }
      };

      if (args.response_format === "json") return json(data as unknown as Record<string, unknown>);

      const lines = [
        `# Regel-Kennzahlen ${sym} ${direction.toUpperCase()} | Bitget | ${data.time_berlin} (Berlin)`,
        "",
        "## BTC-Filter (Fakten, Urteil liegt bei dir)",
        `BTC ${fmt(btcPrice)} | Abstand EMA50 4h ${pct(data.btc.distance_to_ema50_4h)} | letzte 4h-Kerze ${pct(data.btc.last_closed_4h_change)} | 24h ${pct(data.btc.change24h)} | EMA20 1h ${data.btc.ema20_1h_rising ? "steigend" : "fallend"}`,
        "",
        "## Gate (Paar)",
        `Kurs ${fmt(price)} | 24h ${pct(change24h)} → ${gate24h ? "OK" : "VERSTOSS"} (Grenze 15 %)`,
        `EMA50 4h ${fmt(ema50_4h)} | Abstand ${pct(distEma)} → ${gateEma ? "OK" : "VERSTOSS"} (Grenze 5 %)`,
        "",
        "## Trigger-Zahlen 15m",
        `Volumen-Schnitt (20 geschlossene Kerzen) ${fmt(volAvg)} | Schwelle 1,3× = ${fmt(volAvg * 1.3)} | 1,5× = ${fmt(volAvg * 1.5)}`,
        lastClosed
          ? `Letzte geschlossene Kerze ${data.last_closed_15m!.time_berlin}: O ${fmt(lastClosed.open)} H ${fmt(lastClosed.high)} L ${fmt(lastClosed.low)} C ${fmt(lastClosed.close)} | Vol ${fmt(lastClosed.volume)} (${(lastClosed.volume / volAvg).toFixed(2)}×)`
          : "Keine geschlossene 15m-Kerze verfügbar.",
        open15 ? `Laufende 15m-Kerze: noch ${minutesLeft.toFixed(1)} Min., Volumen bisher ${fmt(open15.volume)}` : "",
        "",
        "## Stop-Puffer",
        `ATR(14) 5m ${fmt(atr5m)} → Puffer 0,3× = ${fmt(atr5m * 0.3)} bis 0,5× = ${fmt(atr5m * 0.5)} hinter das Dochtende`,
        "",
        "## Kosten",
        `Funding ${pct(fundingRate, 4)} | Maker ${pct(maker, 3)} | Taker ${pct(taker, 3)}`
      ];
      if (gp) {
        lines.push("", "## Golden Pocket", `${fmt(gp.from)} bis ${fmt(gp.to)} | Kurs ${data.price_in_golden_pocket ? "IN der Zone" : "außerhalb"}`);
      }
      if (crv) {
        lines.push(
          "",
          "## CRV",
          `Risiko ${fmt(Number(crv.risk_price))} | CRV TP1 ${Number.isFinite(Number(crv.crv_tp1)) ? Number(crv.crv_tp1).toFixed(2) : "n/a"} | CRV TP2 ${Number.isFinite(Number(crv.crv_tp2)) ? Number(crv.crv_tp2).toFixed(2) : "n/a"} | Gebühren: ${crv.fees_included}`,
          ...(crv.warning ? [`ACHTUNG: ${crv.warning}`] : [])
        );
      }
      return text(lines.filter(l => l !== undefined).join("\n"));
    }
  );

  // ---------------- TradingView helper ----------------

  const setupFields = {
    symbol: symbolField,
    direction: z.enum(["long", "short"]).describe("Trade direction"),
    swing_high: z.number().positive().describe("High of the last wave"),
    swing_low: z.number().positive().describe("Low of the last wave"),
    entry: z.number().positive().optional().describe("Own entry; default = near edge of the golden pocket"),
    wick_extreme: z.number().positive().optional().describe("Wick end of the trigger candle; default = far edge of the zone (provisional stop)"),
    stop_buffer_atr: z.number().min(0.3).max(0.5).default(0.5).describe("Stop buffer as a multiple of ATR(14) 5m, 0.3 to 0.5"),
    tp1: z.number().positive().optional().describe("Next counter zone; default = 0.382 fib of the wave"),
    tp2: z.number().positive().optional().describe("Second counter zone; default = wave extreme"),
    atr_5m: z.number().positive().optional().describe("Manual ATR(14) 5m if Bitget is not reachable"),
    vol_avg_15m: z.number().positive().optional().describe("Manual 15m volume average (20 candles)"),
    taker_fee: z.number().min(0).max(0.01).optional().describe("Manual taker fee rate, e.g. 0.0006")
  };
  const SetupSchema = z.strictObject(setupFields);
  type SetupArgs = z.infer<typeof SetupSchema>;

  const makePlan = async (a: SetupArgs, productType: ProductType, signal: AbortSignal): Promise<SetupPlan> => {
    const sym = normalizeSymbol(a.symbol, productType);
    const needsMarket = a.atr_5m === undefined || a.vol_avg_15m === undefined || a.taker_fee === undefined;
    const facts = needsMarket ? await fetchMarketFacts(sym, productType, signal) : undefined;
    return buildPlan({ ...a, symbol: sym }, facts);
  };

  const planText = (p: SetupPlan) => {
    const lines = [
      `# ${p.symbol} ${p.direction.toUpperCase()} | ${p.tv_symbol}`,
      p.price !== undefined ? `Kurs ${fmt(p.price)} | ${p.data_source} | ${berlinTime(p.price_time ?? Date.now())} (Berlin)` : `Datenquelle: ${p.data_source}`,
      `Zone (Golden Pocket 61,8–65 %): ${p.zone_from} bis ${p.zone_to}`,
      `Entry ${p.entry} | SL ${p.stop} (Docht/Kante ${p.stop_reference} + ${fmt(p.stop_buffer)} Puffer) | TP1 ${p.tp1} | TP2 ${p.tp2}`,
      `CRV TP1 ${p.crv_tp1.toFixed(2)} | CRV TP2 ${p.crv_tp2.toFixed(2)} ${p.fees_included ? "inkl. Gebühren" : "OHNE Gebühren"} → ${p.crv_ok ? "Regel 1:2 erfüllt" : "unter 1:2"}`,
      p.vol_threshold_1_3 ? `Trigger-Volumen 15m: mindestens ${fmt(p.vol_threshold_1_3)} (1,3×), Bonus ab ${fmt(p.vol_threshold_1_5!)} (1,5×)` : "Trigger-Volumen: nicht abrufbar",
      `Ziele: ${p.tp_source}`,
      "",
      "Alarme:",
      ...p.alarms.map(a => `- ${a.name}: ${a.condition} ${a.price}`),
      ...(p.warnings.length ? ["", "Hinweise:", ...p.warnings.map(w => `- ${w}`)] : [])
    ];
    return lines.join("\n");
  };

  server.registerTool(
    "tv_plan_setup",
    {
      title: "Plan a setup for TradingView",
      description: `Turns a wave into a complete rulebook plan for one symbol: golden pocket zone, entry, stop behind the wick plus 0.3–0.5 × ATR(5m) (moved past round numbers), TP1/TP2, CRV incl. Bitget fees, 15m trigger volume threshold, and the alert list (zone, invalidation, SL, 75 % to TP1, TP1, TP2).
Market numbers come from Bitget; if Bitget is unreachable pass atr_5m (and optionally vol_avg_15m, taker_fee) manually.
It does not judge the BTC filter or the trigger. Use tv_pine_script to draw several plans in TradingView.
Example: "SOL short, Welle 64.71 bis 51.71" -> symbol="SOLUSDT", direction="short", swing_high=64.71, swing_low=51.71.`,
      inputSchema: z.strictObject({ ...setupFields, product_type: productTypeField, response_format: formatField }),
      annotations: READ_ONLY
    },
    async (args, ctx) => {
      const plan = await makePlan(args, args.product_type, ctx.mcpReq.signal);
      if (args.response_format === "json") return json(plan as unknown as Record<string, unknown>);
      return text(planText(plan));
    }
  );

  server.registerTool(
    "tv_pine_script",
    {
      title: "Export setups as a TradingView Pine Script",
      description: `Builds plans for one or more symbols (same inputs as tv_plan_setup) and returns ONE Pine Script v6 indicator.
Add it to every chart tab: each tab draws only the plan of its own symbol (zone box, entry, SL, TP1, TP2) and fires alerts for zone touch, 15m trigger (close back through the edge, wick, colour, volume ≥ 1.3×), invalidation, SL, 75 % to TP1, TP1 and TP2.
In TradingView: Pine Editor → paste → Add to chart; then per tab one alert with condition "Any alert() function call".
Optional save_path writes the script to a .pine file (absolute path).`,
      inputSchema: z.strictObject({
        setups: z.array(SetupSchema).min(1).max(20).describe("One entry per symbol"),
        product_type: productTypeField,
        title: z.string().min(3).max(60).default("HagbardNRW – Setup-Zonen").describe("Indicator name in TradingView"),
        save_path: z.string().optional().describe("Absolute path for a .pine file, e.g. /Users/andi/Desktop/setups.pine")
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true }
    },
    async ({ setups, product_type, title, save_path }, ctx) => {
      const plans: SetupPlan[] = [];
      const failed: string[] = [];
      for (const s of setups) {
        try {
          plans.push(await makePlan(s, product_type, ctx.mcpReq.signal));
        } catch (e) {
          failed.push(`${s.symbol}: ${(e as Error).message}`);
        }
      }
      if (!plans.length) return { isError: true, content: [{ type: "text" as const, text: `Kein Setup berechnet.\n${failed.join("\n")}` }] };
      const code = pineScript(plans, title.replace(/"/g, "'"));
      let saved = "";
      if (save_path) {
        if (!isAbsolute(save_path) || !save_path.endsWith(".pine")) {
          saved = "Nicht gespeichert: save_path muss ein absoluter Pfad auf .pine sein.";
        } else {
          await writeFile(save_path, code, "utf8");
          saved = `Gespeichert unter ${save_path}.`;
        }
      }
      const summary = [
        `Pine-Script für ${plans.length} Setup(s): ${plans.map(p => `${p.symbol} ${p.direction}`).join(", ")}.`,
        ...plans.map(planText),
        ...(failed.length ? ["", "Nicht berechnet:", ...failed] : []),
        saved,
        "",
        "So geht's: Pine Editor öffnen, Code einfügen, \"Zum Chart hinzufügen\". In jedem Tab einen Alarm mit Bedingung \"" + title + "\" → \"Jeder alert()-Funktionsaufruf\" anlegen.",
        "",
        "```pine",
        code,
        "```"
      ];
      return text(summary.filter(Boolean).join("\n\n"));
    }
  );

  return server;
}

serveStdio(createServer);
console.error("bitget-mcp-server running on stdio");
