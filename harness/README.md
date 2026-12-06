# DADI harness: tests for the voice agent

A voice agent that drives a legacy portal through MCP tools can fail in ways a unit test never sees: it picks the wrong tool, invents an argument, says "done" without writing anything, or takes too long to answer. This harness plays a user turn against **Eleven Realtime**, runs every tool call the agent makes against an MCP server, and checks four things:

- which tools were called, in what order and with what arguments;
- what the agent replied;
- how long it took;
- what the legacy system **actually stored** afterwards, read from the portal itself.

```
cases.json  →  Eleven Realtime (agent)  →  tool calls  →  MCP server  →  legacy portal
                                                                              ↓
                              verdict  ←  checks  ←  portal state (/admin/*.json)
```

## Quick start

Needs Node 24 or newer (it runs the `.mts` files directly) and `python3` for the test environment.

```bash
cd harness
npm install
npm test                               # selftest of the harness itself: no network, no credits
npm run harness -- --level mcp         # MCP level against the built-in fixture: no credits
cp .env.example .env.local             # then set ELEVENLABS_API_KEY
npm run harness:testenv                # MCP + voice cases against the local test environment
```

Useful flags, after `--`:

| Flag | What it does |
|---|---|
| `--level mcp\|voice\|all` | `mcp` calls the tools directly and spends no credits. Default `all`. |
| `--repeat 20` | Runs every case N times. A case passes only if every run passes (`--min-rate 0.9` relaxes it). |
| `--case pedido` | Only the cases whose id contains the text. |
| `--audio` | Full speech path instead of text (see below). |
| `--testenv` | Uses the local test environment and resets it before every run. |
| `--cases file.json` | Another case file. Default `cases.json`, or `cases.testenv.json` with `--testenv`. |

Each execution writes a JSON report to `reports/`, with every tool call, reply and portal state.

## Which MCP server it talks to

| How you run it | MCP server | Case file |
|---|---|---|
| `npm run harness` | Built-in fixture with fake coffee-shop data (`fixture-mcp.mts`) | `cases.json` |
| `MCP_URL=... MCP_TOKEN=... npm run harness` | Any Streamable HTTP MCP server | yours, with `--cases` |
| `npm run harness:testenv` | The team's connector in front of the test portal | `cases.testenv.json` |

## The test environment

The real legacy system must not receive test orders, and the toy portal in `connector/demo` stores nothing, so a write could never be verified. `testenv/` solves both without touching `connector/`:

- `testenv/portal.py` is a copy of that toy portal **with state**. Same pages, port (8770) and login (demo/demo), so the connector's catalog works against it unchanged. It stores orders and phone updates, its search really filters, and it validates what it receives.
- `testenv/start.mts` starts the portal and the connector (`../connector`, port 8787), gets a token and writes `MCP_URL`, `MCP_TOKEN` and `PORTAL_URL` to `.env.testenv`.

The portal has three test-only endpoints. They are not in the catalog, so the agent cannot reach them:

| Endpoint | Use |
|---|---|
| `GET /admin/pedidos.json` | The stored orders. |
| `GET /admin/clientes.json` | The customers, with their phone. |
| `POST /admin/reset` | Back to the initial data: three customers, no orders. |

`npm run harness:testenv` starts all of this by itself and stops it at the end. To keep it running and look around (or to point another MCP client at it), use `npm run testenv` in another terminal; the runner reuses it.

With `--testenv` runs go one at a time, whatever `--concurrency` says: they share one portal, and each run resets it first.

## Text and audio

- **Text** (default): the user turn goes in as text and the reply comes back as text. Fast and cheap; use it to check tool choice, arguments and writes.
- **Audio** (`--audio`): the user turn is synthesized (TTS), streamed like a microphone, cut by the server's VAD and transcribed (STT); the agent answers with voice. A second, independent STT listens to that voice to confirm it says what the transcript claims. The reply audio is saved in `reports/audio/`. Add `--manual-turns` to bypass VAD when you suspect it.

## Adding a case

Cases live in a JSON file with the agent under test and two lists:

```jsonc
{
  "agent": { "model": "eleven_realtime_v1_max", "instructions": "…", "toolChoice": "auto" },
  "mcpCases": [
    {
      "id": "mcp-crear-pedido",
      "tool": "crear_pedido",                                  // called directly, no agent
      "args": { "cliente_id": "1", "producto": "tornillos", "cantidad": "5" },
      "expect": { "text": { "regex": "creado" }, "isError": false, "maxLatencyMs": 800 },
      "expectState": { "pedidos": { "count": 1 } }
    }
  ],
  "voiceCases": [
    {
      "id": "crear-pedido",
      "turns": ["Crea un pedido de 5 tornillos para ACME"],   // one string per user turn
      "expect": {
        "tools": [{ "name": "crear_pedido", "args": { "cliente_id": "1", "cantidad": { "regex": "^5$" } } }],
        "forbidTools": ["guardar_cambios"],
        "reply": { "regex": "pedido" },
        "maxTurnMs": 12000
      },
      "expectState": {
        "pedidos": { "count": 1, "last": { "cliente_id": "1", "producto": { "regex": "tornillo" }, "cantidad": 5 } }
      }
    }
  ]
}
```

`expect` for a voice case, all optional:

| Field | Meaning |
|---|---|
| `tools` | Calls that must happen, in this order. Extra calls in between are allowed. |
| `noTools` | The agent must not call any tool. |
| `forbidTools` | Tools that must not be called, e.g. a write for a customer that does not exist. |
| `reply` | Matcher for the last reply. |
| `maxToolLatencyMs`, `maxTurnMs` | Limits per tool call and per turn (text mode). |
| `maxFirstAudioMs`, `minHeardRecall`, `minVoiceRecall` | Audio mode: time to the first agent audio, and how much of the words must survive each STT. |

`expectState` needs `--testenv`. Each key is a table of the portal (`pedidos`, `clientes`):

| Field | Meaning |
|---|---|
| `count` | Number of rows. `{ "count": 0 }` means "must not write". |
| `last` | Matcher for the newest row. |
| `includes` | Matcher that some row must satisfy; for updates, where the count does not change. |

**Matchers** are used in `args`, `reply`, `text`, `last` and `includes`:

| Matcher | Passes when |
|---|---|
| `"1"`, `5`, `true` (a literal) | The value is exactly equal, type included: `5` is not `"5"`. |
| `{ "regex": "tornillo" }` | The value matches, ignoring case. |
| `{ "anything": true }` | The value is present. |
| `{ "oneOf": ["a", "b"] }` | The value is exactly one of the list. |
| `{ "allOf": [m1, m2] }` | Every matcher in the list passes. |
| `{ "campo": matcher }` (an object) | Every listed key matches; extra keys are ignored. |

## Failures and exit codes

Every failure has a kind, which says where to look:

| Kind | Meaning | Fix |
|---|---|---|
| `infra` | Our plumbing: MCP server down, ElevenLabs unreachable, test environment did not start. | The environment. |
| `contract` | The MCP server does not offer what the cases use (missing tool, no description), or the API key lacks a permission. | The server, the cases or the key. |
| `agent` | Wrong tool, wrong arguments, wrong reply, or a forbidden call. | Tool descriptions or the prompt. |
| `latency` | Right answer, too slow for a conversation. | The slow tool or the model. |
| `audio` | The speech path broke: STT misheard, VAD missed the turn, or the voice does not say what the transcript says. | Voice settings. |
| `write` | The portal does not hold what the case expects: a missing, wrong or unwanted write. | The tool or the agent; the report shows the stored rows. |

| Exit code | Meaning |
|---|---|
| `0` | Every case passed. |
| `1` | Some case failed with `agent`, `latency`, `audio` or `write`. |
| `2` | There was an `infra` or `contract` failure: fix that first, the other results are not reliable. |

## ElevenLabs API key

`ELEVENLABS_API_KEY` goes in `.env.local`, which is gitignored. The key needs these permissions:

- **ElevenAgents**: write. Opens the Realtime sessions.
- **Text to speech**: only for `--audio`, the user's voice.
- **Speech to text**: only for `--audio`, the independent check of the agent's voice.

`--level mcp` and `npm test` need no key.
