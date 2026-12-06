// Offline smoke test of the Mastra mapping agent: a scripted model (no OpenAI call) drives the real tools
// explore-site -> map-capture -> read-run-file -> verify-run against a local portal, then answers.
//   DADI_USER=.. DADI_PASS=.. DADI_<SITE>_SECRET=user:pass npx tsx test/agent-smoke.ts http://127.0.0.1:8771/ /tmp/smoke_run
import { RequestContext } from "@mastra/core/request-context";
import { MastraLanguageModelV2Mock } from "@mastra/core/test-utils/llm-mock";
import { createMappingAgent } from "../src/mastra/agent.js";

const [url, runDir] = [process.argv[2] || "http://127.0.0.1:8771/", process.argv[3] || "/tmp/dadi_agent_smoke"];
const plan: [string, unknown][] = [
  ["explore-site", { url, task: "search and view dispatch guides", maxPages: 8, outDir: runDir }],
  ["map-capture", { runDir, task: "search and view dispatch guides", businessActions: ["search guide", "view guide detail"] }],
  ["read-run-file", { runDir, file: "report.md", maxChars: 2000 }],
  ["verify-run", { runDir }],
];
const usage = { inputTokens: 10, outputTokens: 10, totalTokens: 20 };
const stream = (parts: any[]) => new ReadableStream({ start(c) { parts.forEach((p) => c.enqueue(p)); c.close(); } });
/** The scripted model's next move: the next tool of the plan, then the final answer. */
function next(opts: any) {
  const toolMsgs = opts.prompt.filter((m: any) => m.role === "tool");
  const done = toolMsgs.reduce((n: number, m: any) => n + m.content.length, 0);
  if (done < plan.length) {
    const [toolName, input] = plan[done];
    return { content: [{ type: "tool-call", toolCallId: `c${done}`, toolName, input: JSON.stringify(input) }], finishReason: "tool-calls" };
  }
  return { content: [{ type: "text", text: "mapped and verified" }], finishReason: "stop" };
}
const model = new MastraLanguageModelV2Mock({
  doGenerate: async (opts: any) => {
    const n = next(opts);
    return { ...n, usage, warnings: [], request: {}, response: { id: "r", modelId: "mock", timestamp: new Date(0) } } as any;
  },
  doStream: async (opts: any) => {
    const n: any = next(opts);
    const head = [{ type: "stream-start", warnings: [] }, { type: "response-metadata", id: "r", modelId: "mock", timestamp: new Date(0) }];
    const body = n.content[0].type === "text"
      ? [{ type: "text-start", id: "t" }, { type: "text-delta", id: "t", delta: n.content[0].text }, { type: "text-end", id: "t" }]
      : n.content;
    return { stream: stream([...head, ...body, { type: "finish", finishReason: n.finishReason, usage }]) };
  },
});

const rc = new RequestContext();
rc.set("allowWrites", false);
rc.set("decider", "rules");
if (process.env.DADI_REGISTRY) rc.set("registry", process.env.DADI_REGISTRY);
const out = await createMappingAgent(model).generate(`Site: ${url}\nTask: search and view dispatch guides`, { maxSteps: 10, requestContext: rc });
const calls = out.steps.flatMap((s: any) => (s.toolCalls || []).map((c: any) => (c.payload || c).toolName));
const results = out.steps.flatMap((s: any) => (s.toolResults || []).map((r: any) => r.payload || r));
console.log("tool calls:", calls.join(" -> "));
for (const r of results) console.log(" ", r.toolName, JSON.stringify(r.result ?? r.output).slice(0, 240));
console.log("final:", out.text);
const ok = calls.join(",") === plan.map((p) => p[0]).join(",") && out.text === "mapped and verified" &&
  results.every((r: any) => !(r.isError || (r.result ?? r.output)?.error));
console.log(ok ? "SMOKE OK" : "SMOKE FAILED");
process.exitCode = ok ? 0 : 1;
