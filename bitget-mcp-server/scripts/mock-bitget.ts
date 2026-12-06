/** Minimal fake Bitget v2 mix API for offline tests. Prices follow a gentle sine wave. */
import { createServer, type Server } from "node:http";

const MS: Record<string, number> = { "1m": 6e4, "5m": 3e5, "15m": 9e5, "1H": 36e5, "4H": 144e5 };

function candles(base: number, gran: string, limit: number): string[][] {
  const step = MS[gran] ?? 9e5;
  const now = Math.floor(Date.now() / step) * step;
  const rows: string[][] = [];
  for (let i = limit - 1; i >= 0; i--) {
    const ts = now - i * step;
    const o = base * (1 + 0.02 * Math.sin(i / 7));
    const c = base * (1 + 0.02 * Math.sin((i - 1) / 7));
    rows.push([String(ts), o.toFixed(2), (Math.max(o, c) * 1.003).toFixed(2), (Math.min(o, c) * 0.997).toFixed(2), c.toFixed(2), String(1000 + (i % 5) * 100), "0"]);
  }
  return rows;
}

export function startMock(): Promise<{ server: Server; url: string }> {
  const server = createServer((req, res) => {
    const u = new URL(req.url ?? "/", "http://x");
    const sym = u.searchParams.get("symbol") ?? "BTCUSDT";
    const base = sym.startsWith("BTC") ? 43700 : 59;
    const ok = (data: unknown) => {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ code: "00000", msg: "success", requestTime: Date.now(), data }));
    };
    const tick = (s: string, b: number, ch: string) => ({ symbol: s, lastPr: String(b), askPr: String(b), bidPr: String(b), high24h: String(b * 1.05), low24h: String(b * 0.95), ts: String(Date.now()), change24h: ch, baseVolume: "1000", usdtVolume: String(b * 1000), fundingRate: "0.0001", holdingAmount: "5000", markPrice: String(b), indexPrice: String(b) });
    switch (u.pathname) {
      case "/api/v2/mix/market/ticker": return ok([tick(sym, base, "0.0575")]);
      case "/api/v2/mix/market/tickers": return ok([tick("BTCUSDT", 43700, "-0.002"), tick("SOLUSDT", 59, "0.0575"), tick("ETHUSDT", 1369, "-0.006")]);
      case "/api/v2/mix/market/candles": {
        if (sym === "BADUSDT") { res.statusCode = 400; return res.end(JSON.stringify({ code: "40034", msg: "Parameter does not exist" })); }
        return ok(candles(base, u.searchParams.get("granularity") ?? "15m", Number(u.searchParams.get("limit") ?? 100)));
      }
      case "/api/v2/mix/market/current-fund-rate": return ok([{ symbol: sym, fundingRate: "0.0001", fundingRateInterval: "8", nextUpdate: String(Date.now() + 36e5) }]);
      case "/api/v2/mix/market/open-interest": return ok({ openInterestList: [{ symbol: sym, size: "5000" }], ts: String(Date.now()) });
      case "/api/v2/mix/market/contracts": return ok([{ symbol: sym, baseCoin: "SOL", quoteCoin: "USDT", makerFeeRate: "0.0002", takerFeeRate: "0.0006", minTradeNum: "0.1", maxLever: "100", fundInterval: "8", symbolStatus: "normal" }]);
      case "/api/v2/mix/market/merge-depth": return ok({ asks: [[59.01, 10], [59.02, 50]], bids: [[59, 20], [58.99, 70]], ts: String(Date.now()), scale: "0.01" });
      default: res.statusCode = 404; res.end("{}");
    }
  });
  return new Promise(resolve => server.listen(0, "127.0.0.1", () => {
    const a = server.address();
    resolve({ server, url: `http://127.0.0.1:${typeof a === "object" && a ? a.port : 0}` });
  }));
}
