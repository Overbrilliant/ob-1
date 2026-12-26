// Smoke test: connect to the mock MCP server, list + call a tool, and verify deferred-tool loading.
// Usage: bun run scripts/mcp-smoke.ts
import { StdioMcpClient } from "../src/mcp/client.ts";
import { makeMcpLoaderTool } from "../src/mcp/manager.ts";
import type { Tool } from "../src/agent/tools.ts";

const client = new StdioMcpClient("mock", { command: "bun", args: ["run", "scripts/mock-mcp-server.ts"] });
await client.connect();

const tools = await client.listTools();
console.log("tools:", tools.map((t) => `${t.name}${t.annotations?.readOnlyHint ? " (read-only)" : ""}`).join(", "));

const out = await client.callTool("echo", { text: "hello MCP" });
console.log("call echo:", out);

client.close();

let ok = tools.length === 1 && tools[0].name === "echo" && out.includes("hello MCP");

// --- deferred MCP tool loading: tools are inactive until load_mcp_tool activates them ---
const live = new Map<string, Tool>();
const fake: Tool = { def: { name: "mcp__demo__ping", description: "ping a host", input_schema: { type: "object", properties: {} } }, mutating: false, run: () => "pong" };
const deferred = new Map<string, Tool>([[fake.def.name, fake]]);
const loader = makeMcpLoaderTool(live, deferred);
const catalogued = loader.def.description.includes("mcp__demo__ping"); // names visible up front
const notYetActive = !live.has("mcp__demo__ping");
const res = await loader.run({ name: "demo" });
const activated = live.has("mcp__demo__ping") && String(res).includes("Activated");
console.log("loader:", { catalogued, notYetActive, activated });
ok = ok && catalogued && notYetActive && activated;

// --- regression: stdio client fails fast on premature server exit (no 15s hang) ---
{
  const dying = new StdioMcpClient("dying", { command: "bun", args: ["-e", "process.exit(0)"] });
  const t0 = performance.now();
  let failedFast = false;
  try { await dying.connect(5_000); } catch (e) { failedFast = /closed/i.test((e as Error).message) && performance.now() - t0 < 2_000; }
  dying.close();
  console.log("dying server fails fast:", failedFast);
  ok = ok && failedFast;
}

// --- regression: chatty stderr (>128KB) must not deadlock stdio MCP server + split UTF-8 survives ---
{
  const script = `
    process.stderr.write("x".repeat(200_000));
    const dec = new TextDecoder();
    let buf = "";
    for await (const chunk of Bun.stdin.stream()) {
      buf += dec.decode(chunk, { stream: true });
      let nl;
      while ((nl = buf.indexOf("\\n")) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        if (msg.method === "initialize") {
          process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2024-11-05", capabilities: {}, serverInfo: { name: "utf8", version: "1" } } }) + "\\n");
        } else if (msg.method === "tools/call") {
          const payload = Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "ok-🚀-日本語" }] } }) + "\\n");
          const split = payload.indexOf(0xf0) + 2; // cut right in the middle of the 4-byte 🚀 emoji
          process.stdout.write(payload.subarray(0, split));
          await Bun.sleep(10);
          process.stdout.write(payload.subarray(split));
        }
      }
    }
  `;
  const chatty = new StdioMcpClient("chatty", { command: "bun", args: ["-e", script] });
  await chatty.connect(5_000);
  const res = await chatty.callTool("demo", {});
  chatty.close();
  const utf8Ok = res === "ok-🚀-日本語";
  console.log("chatty stderr + split UTF-8:", { utf8Ok, res });
  ok = ok && utf8Ok;
}

if (!ok) { console.error("\n✗ MCP smoke FAILED"); process.exit(1); }
console.log("\n✓ MCP smoke passed (stdio client + deferred tool loading)");
process.exit(0);
