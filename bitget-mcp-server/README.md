# bitget-mcp-server

MCP server with two parts:

1. **TradingView helper**: turns a wave into a full rulebook plan (golden pocket, entry, stop behind the wick + ATR buffer, TP1/TP2, CRV incl. fees, trigger volume, alerts) and exports all plans as **one Pine Script** that draws the zones in every chart tab and fires the alerts.
2. **Bitget futures market data**, read-only, from public endpoints. No API key, **cannot place orders**.

## TradingView helper

| Tool | What it does |
|---|---|
| `tv_plan_setup` | Plan for one symbol: zone, entry, SL, TP1, TP2, CRV, volume threshold, alert list |
| `tv_pine_script` | Plans for up to 20 symbols as one Pine Script v6 indicator (optionally saved as a `.pine` file) |

Example: "Zeichne SOL short, Welle 64,71 bis 51,71, und BTC short, Welle 45.370 bis 40.784" → `tv_pine_script` with two setups.

How the levels are computed:
- **Zone:** golden pocket 61.8–65 % of the wave.
- **Entry:** the zone edge the price reaches first, unless you pass `entry`.
- **Stop:** behind `wick_extreme` (the trigger candle's wick end), or before the trigger behind the far edge of the zone, plus 0.3–0.5 × ATR(14) 5m. If a round number sits right at the stop, the stop moves past it.
- **Targets:** without `tp1`/`tp2` it falls back to the 0.382 fib and the wave extreme. Replace these with real counter zones (FVG, POC, golden pocket of the other side).
- **CRV:** includes the Bitget taker fee for entry and exit and warns when it is below 1:2.

In TradingView:
1. Pine Editor → paste the script → Add to chart. Add the indicator in every tab; each tab draws only the plan of its own symbol (`BITGET:SOLUSDT.P` → plan `SOLUSDT`).
2. In each tab create one alert: condition = the indicator → "Any alert() function call". It then alerts on zone touch, 15m trigger (close back through the edge, wick, candle colour, volume ≥ 1.3× of the 20-candle average), close beyond the zone, SL, 75 % of the way to TP1, TP1 and TP2.
3. The trigger alert uses the chart's candles, so keep that tab on 15m.

The helper does not judge the BTC filter, the structure or the score. That stays your check.

If Bitget is not reachable, pass `atr_5m` (and optionally `vol_avg_15m`, `taker_fee`) manually.

## Bitget market data

| Tool | What it returns |
|---|---|
| `bitget_get_ticker` | Price, mark/index, bid/ask, 24h high/low/change, volume, funding, OI (time in Berlin time) |
| `bitget_list_tickers` | Scanner over all contracts, sorted by volume, change, biggest movers or funding |
| `bitget_get_candles` | Up to 1000 OHLCV candles (1m to 1W), marks the still-open candle |
| `bitget_get_funding_rate` | Current funding, interval, next settlement |
| `bitget_get_open_interest` | Open interest in coins and USDT |
| `bitget_get_contract_info` | Maker/taker fees (public default tier), min size, max leverage, status |
| `bitget_get_orderbook` | Order book snapshot with the biggest bid/ask walls |
| `bitget_rule_check` | All numbers for a rulebook check in one call: BTC filter facts, EMA50 (4h) gate, 24h gate, ATR(14) 5m stop buffer, 15m volume average with 1.3×/1.5× thresholds, minutes left in the 15m candle, funding, fees, golden pocket from a swing, CRV incl. fees |

`bitget_rule_check` reports facts only. Whether BTC is "strongly bearish" or a trigger is valid stays your call.

## Install (local, Claude Desktop)

Needs Node.js 20 or newer.

```bash
git clone https://github.com/hagbardnrw/tradesdontlie.git
cd tradesdontlie/bitget-mcp-server
npm install
npm run build
```

Then add it to Claude Desktop under Settings → Developer → Edit Config (`claude_desktop_config.json`), with your own absolute path:

```json
{
  "mcpServers": {
    "bitget": {
      "command": "node",
      "args": ["/ABSOLUTER/PFAD/tradesdontlie/bitget-mcp-server/dist/index.js"]
    }
  }
}
```

Restart Claude Desktop. The tools appear under the name `bitget`.

For Claude Code: `claude mcp add bitget -- node /ABSOLUTER/PFAD/tradesdontlie/bitget-mcp-server/dist/index.js`

## Why local?

The Claude cloud environment blocks `api.bitget.com`, so this server has to run on your own computer, where Bitget is reachable.

## Test

```bash
npm run build
npm run smoke          # against a built-in fake Bitget API (offline)
LIVE=1 npm run smoke   # against the real api.bitget.com
```

`BITGET_API_BASE` overrides the API host (used by the offline test).
