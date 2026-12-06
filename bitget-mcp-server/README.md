# bitget-mcp-server

Read-only MCP server for **Bitget futures market data**. It uses only public endpoints, so it needs no API key and **cannot place orders**.

## Tools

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
