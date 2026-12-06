import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createWorkerPlatform } from "../src/workers/platform.mjs";
import { createWorkerProviderExecutor } from "../src/workers/provider-executor.mjs";

test("Codex follow-up turns resume native context after host reopen and keep other chats separate", async t => {
  const root = await mkdtemp(join(tmpdir(), "codex-conversation-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bin = join(root, "bin");
  const account = join(root, "account");
  await Promise.all([mkdir(bin), mkdir(account)]);
  const log = join(root, "calls.jsonl");
  await writeFile(join(bin, "codex"), `#!${process.execPath}
const fs = require('node:fs');
const { randomUUID } = require('node:crypto');
const args = process.argv.slice(2);
let prompt = '';
process.stdin.on('data', chunk => prompt += chunk);
process.stdin.on('end', () => {
  const resumed = args[1] === 'resume';
  const id = resumed ? args.at(-2) : randomUUID();
  const file = process.env.CODEX_HOME + '/' + id + '.json';
  const messages = resumed ? JSON.parse(fs.readFileSync(file, 'utf8')) : [];
  const message = prompt.split('Latest user message:\\n').at(-1);
  const reply = message === 'What was the word?' ? (messages.find(m => m.startsWith('Remember '))?.slice(9) ?? 'unknown') : 'Remembered';
  messages.push(message);
  fs.writeFileSync(file, JSON.stringify(messages));
  fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ args, prompt, id, resumed }) + '\\n');
  for (const event of [
    { type: 'thread.started', thread_id: id },
    { type: 'item.completed', item: { type: 'agent_message', text: reply } },
    { type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 2 } },
  ]) console.log(JSON.stringify(event));
});
`, { mode: 0o700 });
  const options = {
    home: join(root, "host"), start: false,
    executor: createWorkerProviderExecutor({
      home: join(root, "host"),
      resolveAccount: async () => ({ configDir: account }),
      resolveWorkspace: async () => root,
      env: { PATH: bin },
    }),
    authorizeAccount: () => true, resolveGrants: () => [],
  };
  let platform = await createWorkerPlatform(options);
  t.after(() => platform.close());
  const create = requestId => platform.runtime.create({
    userId: "local", requestId,
    config: { name: "Codex", provider: "codex", accountId: "phone", model: "selected", instructions: "" },
  });
  const worker = create("first-chat");
  const identity = { userId: "local", workerId: worker.id };
  platform.runtime.submit({ ...identity, requestId: "first", content: "Remember violet-742" });
  await platform.drain();
  await platform.close();
  platform = await createWorkerPlatform(options);
  platform.runtime.submit({ ...identity, requestId: "follow-up", content: "What was the word?" });
  await platform.drain();
  const view = platform.runtime.view(identity);
  assert.deepEqual(view.runs.map(run => run.state), ["succeeded", "succeeded"]);
  assert.equal(view.messages.at(-1).content, "violet-742");
  assert.equal(view.runs[0].result.resultId, view.runs[1].result.resultId);
  const separate = create("second-chat");
  platform.runtime.submit({ userId: "local", workerId: separate.id, requestId: "separate", content: "What was the word?" });
  await platform.drain();
  assert.equal(platform.runtime.view({ userId: "local", workerId: separate.id }).messages.at(-1).content, "unknown");
  const calls = (await readFile(log, "utf8")).trim().split("\n").map(JSON.parse);
  assert.deepEqual(calls.map(call => call.resumed), [false, true, false]);
  assert.ok(calls[1].prompt.endsWith("Latest user message:\nWhat was the word?"));
  assert.equal(calls[1].prompt.includes("violet-742"), false, "native resume supplies previous context without repeating it as new user input");
  assert.notEqual(calls[1].id, calls[2].id);
});
