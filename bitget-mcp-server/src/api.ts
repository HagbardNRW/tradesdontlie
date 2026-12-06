/**
 * Bitget public REST client (v2 mix = futures). No API key: only public market endpoints.
 */

export const API_BASE_URL = (process.env.BITGET_API_BASE ?? "https://api.bitget.com").replace(/\/$/, "");
export const CHARACTER_LIMIT = 25_000;

export const PRODUCT_TYPES = ["USDT-FUTURES", "USDC-FUTURES", "COIN-FUTURES"] as const;
export type ProductType = (typeof PRODUCT_TYPES)[number];

export const GRANULARITIES = ["1m", "3m", "5m", "15m", "30m", "1H", "4H", "6H", "12H", "1D", "1W"] as const;
export type Granularity = (typeof GRANULARITIES)[number];

export const GRANULARITY_MS: Record<Granularity, number> = {
  "1m": 60_000,
  "3m": 180_000,
  "5m": 300_000,
  "15m": 900_000,
  "30m": 1_800_000,
  "1H": 3_600_000,
  "4H": 14_400_000,
  "6H": 21_600_000,
  "12H": 43_200_000,
  "1D": 86_400_000,
  "1W": 604_800_000
};

interface Envelope<T> {
  code: string;
  msg: string;
  requestTime?: number;
  data: T;
}

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status?: number
  ) {
    super(message);
  }
}

function httpErrorMessage(status: number): string {
  switch (status) {
    case 400:
      return "Bitget rejected the request (HTTP 400). Check the symbol (e.g. 'BTCUSDT', no dash or suffix) and productType.";
    case 403:
      return "Access to api.bitget.com was refused (HTTP 403). The network or a proxy blocks Bitget; run this server on a machine that can reach api.bitget.com.";
    case 429:
      return "Bitget rate limit hit (20 requests/s per IP). Wait a few seconds and try again.";
    default:
      return status >= 500
        ? `Bitget returned HTTP ${status} (server problem). Try again in a minute.`
        : `Bitget returned HTTP ${status}.`;
  }
}

export async function bitgetGet<T>(
  path: string,
  params: Record<string, string | number | undefined>,
  signal?: AbortSignal
): Promise<T> {
  const url = new URL(`${API_BASE_URL}${path}`);
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== "") url.searchParams.set(key, String(value));
  }

  const signals = [AbortSignal.timeout(15_000)];
  if (signal) signals.push(signal);

  let response: Response;
  try {
    response = await fetch(url, {
      headers: { Accept: "application/json", "User-Agent": "bitget-mcp-server/1.0" },
      signal: AbortSignal.any(signals)
    });
  } catch (error) {
    if (error instanceof DOMException && error.name === "TimeoutError") {
      throw new ApiError("Bitget did not respond within 15 seconds. Try again.");
    }
    throw new ApiError(`Could not reach ${API_BASE_URL}: ${(error as Error).message}. Check the internet connection.`);
  }

  let body: Envelope<T> | undefined;
  try {
    body = (await response.json()) as Envelope<T>;
  } catch {
    body = undefined;
  }

  if (!response.ok) {
    const detail = body?.msg ? ` Bitget says: ${body.msg}` : "";
    throw new ApiError(httpErrorMessage(response.status) + detail, response.status);
  }
  if (!body) throw new ApiError("Bitget returned a response that is not JSON.");
  if (body.code !== "00000") {
    throw new ApiError(`Bitget error ${body.code}: ${body.msg}. Check symbol and productType.`);
  }
  return body.data;
}

/** Normalizes user input like "sol", "SOL/USDT", "SOLUSDT.P", "SOL-USDT" to "SOLUSDT". */
export function normalizeSymbol(input: string, productType: ProductType): string {
  const raw = input.toUpperCase().replace(/^BITGET:/, "").replace(/\.P$/, "").replace(/[^A-Z0-9]/g, "");
  const base = raw.replace(/(USDT|USDC|USD)?(PERP)?$/, "") || raw;
  const suffix = productType === "USDT-FUTURES" ? "USDT" : productType === "USDC-FUTURES" ? "PERP" : "USD";
  return base + suffix;
}

// ---- Typed endpoint helpers ----

export interface Candle {
  ts: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  quoteVolume: number;
}

export async function getCandles(
  symbol: string,
  productType: ProductType,
  granularity: Granularity,
  limit: number,
  signal?: AbortSignal
): Promise<Candle[]> {
  const rows = await bitgetGet<string[][]>(
    "/api/v2/mix/market/candles",
    { symbol, productType, granularity, limit },
    signal
  );
  return rows
    .map(r => ({
      ts: Number(r[0]),
      open: Number(r[1]),
      high: Number(r[2]),
      low: Number(r[3]),
      close: Number(r[4]),
      volume: Number(r[5]),
      quoteVolume: Number(r[6])
    }))
    .sort((a, b) => a.ts - b.ts);
}

export interface RawTicker {
  symbol: string;
  lastPr: string;
  askPr?: string;
  bidPr?: string;
  high24h: string;
  low24h: string;
  ts: string;
  change24h: string;
  baseVolume: string;
  quoteVolume?: string;
  usdtVolume?: string;
  indexPrice?: string;
  fundingRate?: string;
  holdingAmount?: string;
  markPrice?: string;
  open24h?: string;
}

export async function getTicker(symbol: string, productType: ProductType, signal?: AbortSignal): Promise<RawTicker> {
  const data = await bitgetGet<RawTicker[]>("/api/v2/mix/market/ticker", { symbol, productType }, signal);
  if (!data.length) throw new ApiError(`No ticker for ${symbol}. Use bitget_list_tickers to see valid symbols.`);
  return data[0];
}

export async function getTickers(productType: ProductType, signal?: AbortSignal): Promise<RawTicker[]> {
  return bitgetGet<RawTicker[]>("/api/v2/mix/market/tickers", { productType }, signal);
}

export interface RawFunding {
  symbol: string;
  fundingRate: string;
  fundingRateInterval?: string;
  nextUpdate?: string;
  minFundingRate?: string;
  maxFundingRate?: string;
}

export async function getFunding(symbol: string, productType: ProductType, signal?: AbortSignal): Promise<RawFunding> {
  const data = await bitgetGet<RawFunding[]>("/api/v2/mix/market/current-fund-rate", { symbol, productType }, signal);
  if (!data.length) throw new ApiError(`No funding rate for ${symbol}.`);
  return data[0];
}

export async function getOpenInterest(
  symbol: string,
  productType: ProductType,
  signal?: AbortSignal
): Promise<{ size: number; ts: number }> {
  const data = await bitgetGet<{ openInterestList: { symbol: string; size: string }[]; ts: string }>(
    "/api/v2/mix/market/open-interest",
    { symbol, productType },
    signal
  );
  const row = data.openInterestList?.[0];
  if (!row) throw new ApiError(`No open interest for ${symbol}.`);
  return { size: Number(row.size), ts: Number(data.ts) };
}

export interface RawContract {
  symbol: string;
  baseCoin: string;
  quoteCoin: string;
  makerFeeRate: string;
  takerFeeRate: string;
  minTradeNum?: string;
  minTradeUSDT?: string;
  pricePlace?: string;
  priceEndStep?: string;
  volumePlace?: string;
  sizeMultiplier?: string;
  minLever?: string;
  maxLever?: string;
  fundInterval?: string;
  symbolStatus?: string;
}

export async function getContract(symbol: string, productType: ProductType, signal?: AbortSignal): Promise<RawContract> {
  const data = await bitgetGet<RawContract[]>("/api/v2/mix/market/contracts", { symbol, productType }, signal);
  const row = data.find(c => c.symbol === symbol) ?? data[0];
  if (!row) throw new ApiError(`No contract config for ${symbol}.`);
  return row;
}

export async function getDepth(
  symbol: string,
  productType: ProductType,
  limit: string,
  precision: string,
  signal?: AbortSignal
): Promise<{ asks: [number, number][]; bids: [number, number][]; ts: number; scale?: string }> {
  const data = await bitgetGet<{ asks: (string | number)[][]; bids: (string | number)[][]; ts: string; scale?: string }>(
    "/api/v2/mix/market/merge-depth",
    { symbol, productType, limit, precision },
    signal
  );
  const conv = (rows: (string | number)[][]) => rows.map(r => [Number(r[0]), Number(r[1])] as [number, number]);
  return { asks: conv(data.asks ?? []), bids: conv(data.bids ?? []), ts: Number(data.ts), scale: data.scale };
}
