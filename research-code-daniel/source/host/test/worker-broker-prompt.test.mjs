import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, chmod, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createWorkerPlatform } from "../src/workers/platform.mjs";
import { createWorkerProviderExecutor } from "../src/workers/provider-executor.mjs";

test("each turn replaces stale broker instructions and exposes only authorized tools", async t => {
  const root = await mkdtemp(join(tmpdir(), "worker-broker-prompt-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bin = join(root, "bin"); await mkdir(bin);
  const log = join(root, "prompt");
  const command = join(bin, "codex");
  await writeFile(command, `#!${process.execPath}\nconst fs=require('fs');let prompt='';process.stdin.on('data',c=>prompt+=c);process.stdin.on('end',()=>{fs.writeFileSync(${JSON.stringify(log)},JSON.stringify({prompt,brokerToken:process.env.HARNESS_RUN_TOKEN,brokerUrl:process.env.HARNESS_BROKER_URL}));for(const row of [{type:'thread.started',thread_id:'fixture'},{type:'item.completed',item:{type:'agent_message',text:'Hello'}},{type:'turn.completed',usage:{input_tokens:1,output_tokens:1}}])console.log(JSON.stringify(row));});\n`);
  await chmod(command, 0o700);
  for (const allowed of [false, true]) {
    const home = join(root, allowed ? "allowed" : "plain");
    const executor = createWorkerProviderExecutor({ home, resolveAccount: async () => ({ configDir: root }), resolveWorkspace: async () => root, env: { PATH: bin }, brokerUrl: () => "http://127.0.0.1:1/api/worker-broker" });
    const platform = await createWorkerPlatform({ home, start: false, executor, authorizeAccount: () => true, resolveGrants: () => allowed ? ["broker"] : [], broker: { register() {}, async revoke() {} } });
    try {
      const worker = platform.runtime.create({ userId: "local", requestId: "create", config: { name: "Codex", provider: "codex", accountId: "phone", model: "default", instructions: "" } });
      platform.runtime.submit({ userId: "local", workerId: worker.id, requestId: "message", content: "Hello" });
      await platform.drain();
      assert.equal(platform.runtime.view({ userId: "local", workerId: worker.id }).runs.at(-1).state, "succeeded");
      const { prompt, brokerToken, brokerUrl } = JSON.parse(await readFile(log, "utf8"));
      assert.equal(prompt.includes("Harness platform tools are available"), allowed);
      assert.equal(prompt.includes("Earlier platform setup instructions do not apply"), !allowed);
      assert.equal(Boolean(brokerToken && brokerUrl), allowed);
      assert.ok(prompt.includes("Use discovery only when the user's task needs platform capabilities") || !allowed);
      assert.ok(prompt.endsWith("Latest user message:\nHello"));
    } finally { await platform.close(); }
  }
});
