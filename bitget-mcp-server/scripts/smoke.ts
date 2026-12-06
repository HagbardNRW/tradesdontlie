/**
 * Self-check: starts the built server over stdio against a fake Bitget API, calls every tool, exits non-zero on failure.
 * Run: npm run build && npm run smoke   (set LIVE=1 to test against the real api.bitget.com instead)
 */
import { strict as assert } from "node:assert";
import { Client } from "@modelcontextprotocol/client";
import { getDefaultEnvironment, StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { startMock } from "./mock-bitget.js";

const mock = process.env.LIVE ? undefined : await startMock();
const client = new Client({ name: "smoke-test", version: "1.0.0" });
await client.connect(
  new StdioClientTransport({
    command: "node",
    args: ["dist/index.js"],
    env: { ...getDefaultEnvironment(), ...(mock ? { BITGET_API_BASE: mock.url } : {}) }
  })
);

const { tools } = await client.listTools();
assert.deepEqual(tools.map(t => t.name).sort(), [
  "bitget_get_candles", "bitget_get_contract_info", "bitget_get_funding_rate", "bitget_get_open_interest",
  "bitget_get_orderbook", "bitget_get_ticker", "bitget_list_tickers", "bitget_rule_check", "tv_pine_script", "tv_plan_setup"
]);

const call = async (name: string, args: Record<string, unknown>) => {
  const r = await client.callTool({ name, arguments: args });
  const t = (r.content as { type: string; text: string }[])[0]?.text ?? "";
  console.error(`--- ${name} ${r.isError ? "(ERROR)" : ""}\n${t.slice(0, 2000)}\n`);
  return { ...r, t };
};

let r = await call("bitget_get_ticker", { symbol: "sol" });
assert.ok(!r.isError && r.t.includes("SOLUSDT"));
r = await call("bitget_list_tickers", { sort_by: "change", limit: 2 });
assert.ok(!r.isError && r.t.includes("offset=2"));
r = await call("bitget_get_candles", { symbol: "SOLUSDT.P", granularity: "15m", limit: 5, response_format: "json" });
assert.ok(!r.isError && (r.structuredContent as { count: number }).count === 5);
r = await call("bitget_get_funding_rate", { symbol: "SOLUSDT" });
assert.ok(!r.isError);
r = await call("bitget_get_open_interest", { symbol: "SOLUSDT" });
assert.ok(!r.isError);
r = await call("bitget_get_contract_info", { symbol: "SOLUSDT" });
assert.ok(!r.isError && r.t.includes("Taker"));
r = await call("bitget_get_orderbook", { symbol: "SOLUSDT" });
assert.ok(!r.isError);
r = await call("bitget_rule_check", { symbol: "SOLUSDT", direction: "short", swing_high: 64.71, swing_low: 51.71, entry: 59.6, stop: 60.4, tp1: 58.1, tp2: 56.6 });
assert.ok(!r.isError && r.t.includes("Golden Pocket") && r.t.includes("59.74 bis 60.16"));
r = await call("tv_plan_setup", { symbol: "SOLUSDT", direction: "short", swing_high: 64.71, swing_low: 51.71, response_format: "json" });
{
  const p = r.structuredContent as { zone_from: number; zone_to: number; entry: number; stop: number; tp1: number; tp2: number; crv_tp2: number };
  assert.ok(!r.isError && p.zone_from === 59.74 && p.zone_to === 60.16 && p.entry === 59.74);
  assert.ok(p.stop > 60.16 && p.tp1 < p.entry && p.tp2 === 51.71 && p.crv_tp2 > 2);
}
r = await call("tv_plan_setup", { symbol: "BTCUSDT", direction: "long", swing_high: 45370, swing_low: 40784.4, atr_5m: 80, vol_avg_15m: 120, taker_fee: 0.0006 });
assert.ok(!r.isError && r.t.includes("LONG") && r.t.includes("inkl. Gebühren"));
r = await call("tv_plan_setup", { symbol: "SOLUSDT", direction: "short", swing_high: 51, swing_low: 60 });
assert.ok(r.isError);
r = await call("tv_pine_script", {
  setups: [
    { symbol: "SOLUSDT", direction: "short", swing_high: 64.71, swing_low: 51.71, wick_extreme: 60.2 },
    { symbol: "BTCUSDT", direction: "short", swing_high: 45370, swing_low: 40784.4 }
  ],
  save_path: "/tmp/smoke-setups.pine"
});
assert.ok(!r.isError && r.t.includes("//@version=6") && r.t.includes('str.startswith(syminfo.ticker, "SOLUSDT")') && r.t.includes("Gespeichert"));
if (mock) {
  r = await call("bitget_get_candles", { symbol: "BAD" });
  assert.ok(r.isError && r.t.includes("HTTP 400"));
}

await client.close();
mock?.server.close();
console.error("smoke test passed");
