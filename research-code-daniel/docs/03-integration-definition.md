# 03 · Integration definition format

An agent describes a new integration as one JSON object, the **integration definition**. It submits the object through `harness-host broker integration.create`. Harness core has no provider list. Each provider, its transport, its operations and its connection probe come from this object.

This page gives the exact format that the host accepts. The rules come from the validator code, not from the advertised schema:

- [`definition.mjs`](../source/host/src/integrations/definition.mjs): `integration()`, the version 2 entry point.
- [`validation.mjs`](../source/host/src/capabilities/validation.mjs): `httpIntegration()`, `schema()`, `validateValue()`, `safeSvg()`.
- `object()` and `text()` in `host/src/workers/validation.mjs` (not in the snapshot; unchanged by the PR). `object(value, keys)` rejects anything that is not a plain object and any key not in `keys`. `text(value, name, max = 1000)` requires a string that is not blank after trimming and is at most `max` characters long.

The three complete examples at the end were run through `integration()` and `CapabilityCatalog.createIntegration()` at merge commit `487cf18`, and all three passed.

> All file links point at the snapshot in [`../source`](../source).

## Contents

1. [How a definition is submitted](#1-how-a-definition-is-submitted)
2. [Top-level fields](#2-top-level-fields)
3. [Operations](#3-operations)
4. [The value schema subset](#4-the-value-schema-subset)
5. [Transports: http, mcp, cli](#5-transports-http-mcp-cli)
6. [Capabilities, operations and grants](#6-capabilities-operations-and-grants)
7. [Credentials are referenced, never inlined](#7-credentials-are-referenced-never-inlined)
8. [Worked examples](#8-worked-examples)
9. [Common rejections](#9-common-rejections)
10. [Notes and uncertainties](#10-notes-and-uncertainties)

---

## 1. How a definition is submitted

```sh
# 1. Read the contract and host identity first.
harness-host broker integration.context

# 2. Register one immutable revision. Needs the catalog.write grant.
harness-host broker integration.create '{"requestId":"exa-2026-11-08","definition":{ ... }}'

# 3. Ask the user for access to some of its operations.
harness-host broker integration.request '{"requestId":"connect-exa","id":"exa","revision":"2026-11-08","operations":["search"]}'
```

What happens on `integration.create` (`createRunBroker` in [`workers/api.mjs`](../source/host/src/workers/api.mjs), then `CapabilityCatalog.createIntegration` in [`catalog.mjs`](../source/host/src/capabilities/catalog.mjs)):

- The broker input may only contain `requestId` (a non-blank string, at most 500 characters) and `definition`.
- The broker namespaces the request ID as `worker:<workerId>:<requestId>`.
- `integration(definition, { allowOrigin })` validates the definition and returns a deep copy.
- The record is stored under `(userId, "integration", id, revision)` together with a receipt.
  - The same request ID with the same payload returns the stored record.
  - The same request ID with a different payload fails: `conflict`, "Request id collision".
  - An existing `id` + `revision` with different content fails: `conflict`, "Revision already exists". **Revisions are immutable. Change the definition by registering a new `revision`.**
- Registration grants nothing. Credentials and grants come only from the connect flow ([04](04-connection-lifecycle.md)).

`integration.request` only accepts a definition with `version: 2`. Otherwise it fails with "This definition does not describe managed setup".

---

## 2. Top-level fields

`integration()` first calls `object(definition, [...])` with this exact key list: `version`, `id`, `revision`, `name`, `category`, `svg`, `source`, `origins`, `auth`, `operations`, `capabilities`, `headers`, `transport`, `setup`, `probe`. **Any other key is rejected** with "Invalid input fields".

| Field | Type | Required | Validation (source) |
| --- | --- | --- | --- |
| `version` | number | yes | Must be exactly `2` ("Unsupported integration version"). If `version` is missing, the code falls back to the older HTTP-only format (`httpIntegration`), which rejects `transport`, `setup` and `probe`. |
| `id` | string | yes | `text(..., 200)` and `^[A-Za-z0-9_-]{1,128}$`. No dots or spaces ("Invalid integration id"). |
| `revision` | string | yes | Non-blank, at most 200 characters. Any text, such as `"1"` or `"2026-11-08"`. |
| `name` | string | yes | Non-blank, at most 200. Shown in the app. |
| `category` | string | yes | Non-blank, at most 200. |
| `svg` | string | yes | `safeSvg`. See [SVG rules](#svg-rules). |
| `source` | object | yes | Exactly the keys `docsUrl`, `sourceUrl`, `version`. Both URLs must be `https:` with no username, password or `#fragment`. `version` is non-blank, at most 1000 characters (a provider version or research date). |
| `origins` | string[] | yes, for every transport | 1 to 100 entries. Each must equal its own `new URL(o).origin`: scheme, host and optional port only, no path, no trailing slash, no credentials. Must be `https:`. `http:` is accepted only if the host's `allowOrigin(origin)` returns true. The production adapters return `false`; tests use this hook. |
| `headers` | object | no | Constant, non-secret metadata headers. See [Headers](#headers). |
| `auth` | object | yes, for every transport | Keys `type`, `vaultRef`, `header`. See [§7](#7-credentials-are-referenced-never-inlined). |
| `capabilities` | string[] | yes | 1 to 100 non-blank strings, each at most 200 characters ("Invalid capabilities"). |
| `operations` | object | yes | 1 to 100 entries. Each key is the operation name: non-blank, at most 200 characters. See [§3](#3-operations). |
| `transport` | object | yes | Keys allowed: `kind`, `endpoint`, `command`, `credentialEnv`. `kind` is `"http"`, `"mcp"` or `"cli"`. See [§5](#5-transports-http-mcp-cli). |
| `setup` | object | yes | Exactly `label`, `guideUrl`, `permissions`. See [Setup](#setup). |
| `probe` | object | yes | Exactly `operation`, `input`, `cost`. See [Probe](#probe). |

### SVG rules

`safeSvg` in `validation.mjs` accepts only inert vector shapes:

- A string of at most 50,000 characters that starts with `<svg` and ends with `</svg>`, ignoring leading and trailing whitespace.
- These substrings are rejected **anywhere** in the string, case-insensitively: `<!`, `<?`, `&`, an event attribute (`on…=`), `href`, `style`, `url(`. This includes `<title>` text. A title such as "Stylebook" fails.
- Allowed tags only: `svg`, `g`, `path`, `circle`, `rect`, `line`, `polyline`, `polygon`, `ellipse`, `title`. A `<text>` or `<defs>` element fails.
- No stray `<` may remain after the tags are removed.
- `xmlns="http://www.w3.org/2000/svg"` is fine.

### Headers

`headers` is optional. It is for constant headers such as an API version.

- Each name must match `^(accept|x-[a-z0-9-]*version)$`, case-insensitively. For example `accept`, `x-api-version` or `x-northwind-api-version`.
- Names must be unique, ignoring case.
- Each value is a non-empty string of printable ASCII (`0x20` to `0x7e`), at most 200 characters.
- With `auth.type: "apiKey"`, no header may share the credential header's name ("Credential header conflicts with metadata").
- `Authorization`, `Cookie` and any other names are rejected ("Invalid integration header").

### Setup

`setup` drives the Integrations screen and the "Create your key" link.

| Key | Type | Rule |
| --- | --- | --- |
| `label` | string | Non-blank, at most 100 characters. The label of the key field. |
| `guideUrl` | string | `https:`, no username, password or fragment. A query string is allowed. It should be the provider's official key-creation page. It becomes the `Create your key` action. |
| `permissions` | string[] | Must be an array, 0 to 50 entries. Each is non-blank and at most 200 characters. Shown to the user as the permissions to choose. |

### Probe

The probe is the live check that Harness runs on the owning host before it marks a connection `connected`.

| Key | Type | Rule |
| --- | --- | --- |
| `operation` | string | Must name a declared operation whose `effect` is `"read"` ("The connection probe must be a declared read"). |
| `input` | any JSON | Must pass `validateValue(operation.inputSchema, input)`. |
| `cost` | string | Non-blank, at most 500 characters. Shown to the user as "Connection check: …". State honestly whether the probe is billed. |

---

## 3. Operations

Each value in `operations` is checked with `object(operation, [...])` against this key list: `method`, `path`, `tool`, `args`, `stdin`, `capability`, `inputSchema`, `outputSchema`, `effect`. Any other key, including `description`, is rejected.

Fields for every transport:

| Key | Type | Required | Rule |
| --- | --- | --- | --- |
| `capability` | string | yes | Must be one of the top-level `capabilities` ("Unknown operation capability"). |
| `effect` | `"read"` or `"write"` | yes | "Declare each operation's effect". Only a `read` may be the probe. |
| `inputSchema` | value schema | yes | See [§4](#4-the-value-schema-subset). |
| `outputSchema` | value schema | yes | The result is checked against it after every call. |

Fields per transport:

| Transport | Required keys | Rules |
| --- | --- | --- |
| `http` | `method`, `path` | `method` is one of `GET`, `POST`, `PUT`, `PATCH`, `DELETE`. `path` must match `^/(?!/)[^?#\\]*$`: it starts with exactly one `/` and has no `?`, `#` or backslash. It must not contain space or control characters, or the encoded sequences `%2f`, `%5c`, `%00`, `%0a`, `%0d`. |
| `mcp` | `tool` | Non-blank, at most 200 characters. The tool name on the MCP server. `method` and `path` are allowed keys but are ignored. |
| `cli` | `args`, `stdin` | `args` is an array of at most 100 items. It may be empty. Each item is either a non-blank literal string of at most 2000 characters, or `{ "input": "<property>" }`, where the property must be declared in `inputSchema.properties` ("Unknown CLI input"). `stdin` is `"json"` (the whole input is written to stdin as JSON) or `"none"`. |

For all transports, the code first runs a shared check (`httpIntegration`) with a placeholder `GET /` for each operation. That check verifies capabilities and schemas. Then it runs the transport-specific checks above.

---

## 4. The value schema subset

`inputSchema` and `outputSchema` use a small JSON Schema subset. It is enforced by `schema()` and checked at run time by `validateValue()`.

| Rule | Detail |
| --- | --- |
| Allowed keywords | `type`, `properties`, `required`, `additionalProperties`, `items`, `enum`. Anything else (`description`, `minLength`, `pattern`, `format`, `$ref`, `oneOf` …) fails with "Invalid input fields". |
| `type` | Required. One of `object`, `array`, `string`, `number`, `integer`, `boolean`, `null`. A single string, not an array of types. |
| `object` | `properties` is required and must be an object (it may be `{}`). Each property name must be non-blank. `required` must list only declared properties. `additionalProperties` must be a boolean if present. |
| `array` | `items` is required. |
| Scalars | Must not have `properties`, `required`, `items` or `additionalProperties`. |
| `enum` | Optional. A non-empty array of at most 100 values. Values are compared with `JSON.stringify`. |
| Depth | Nesting deeper than 12 levels fails. |

Run-time behavior that often surprises people:

- **Extra keys are rejected unless `additionalProperties` is exactly `true`.** Leaving it out acts like `false`. Use `{"type":"object","properties":{},"additionalProperties":true}` to accept any object.
- `integer` accepts only safe integers. `number` must be finite.
- An MCP result is the whole `tools/call` result object, for example `{ "content": [...] }`. Its `outputSchema` must accept that shape.
- A CLI result is whatever JSON the command prints. An `array` output schema is valid when the CLI prints a list.

---

## 5. Transports: http, mcp, cli

### Validation rules

| `transport` key | `http` | `mcp` | `cli` |
| --- | --- | --- | --- |
| `kind` | `"http"` | `"mcp"` | `"cli"` |
| `endpoint` | not used | Required. A URL whose origin is listed in `origins`. No username, password, query string or fragment ("Invalid MCP endpoint"). A missing endpoint throws a URL parse error. | not used |
| `command` | not used | not used | Required. Matches `^[A-Za-z0-9_-][A-Za-z0-9._-]{0,127}$`: a bare program name on `PATH`. No `/`, no spaces, no arguments. |
| `credentialEnv` | not used | not used | Required. Matches `^[A-Z][A-Z0-9_]{0,100}_(?:TOKEN\|KEY\|SECRET)$`, for example `GH_TOKEN` or `EXA_API_KEY`. `NODE_OPTIONS` and `PATH` cannot pass. |

### How each transport executes

All three run inside `executeManaged` in [`execute.mjs`](../source/host/src/integrations/execute.mjs). Before the call, it validates `input` against `inputSchema`. After the call, it re-checks authorization, rejects any result whose strings or keys contain the secret, and validates the result against `outputSchema`. The deadline is the catalog's `deadlineMs` (at most 10 s).

**http** (`executeHttp` in [`transport.mjs`](../source/host/src/capabilities/transport.mjs)):

- URL: `new URL(op.path, origin)`. The agent passes `origin` to `integration.execute`. It must be one of `origins`. For HTTP, `catalog.execute` requires it. The connection probe uses `origins[0]`.
- Body: `JSON.stringify(input)` for `POST`, `PUT`, `PATCH` and `DELETE`. **A `GET` sends no body and no query string.** The input is not sent at all, so a `GET` operation should use an empty input schema. This is a reading of the code, not a documented rule.
- Headers: `accept: application/json`, `user-agent: Harness-Integration/1`, then the declared `headers`, then the credential. The credential goes in `authorization: Bearer <key>` for `bearer`, or in `<auth.header>: <key>` for `apiKey`.
- Limits: the response status must be 2xx, the body must be JSON, the request at most 256 KiB, the response at most 1 MiB. The host name must resolve only to public addresses. Loopback, private, link-local and documentation ranges are refused.

**mcp** (`executeMcp`):

- JSON-RPC over HTTP POST to `transport.endpoint`. It accepts `application/json` or `text/event-stream` responses. The credential header is built the same way as for HTTP.
- Sequence: `initialize` (sends `protocolVersion: "2025-06-18"` and accepts `2024-11-05`, `2025-03-26`, `2025-06-18` or `2025-11-25`), then `notifications/initialized`, then `tools/list` page by page (at most 100 cursors) until `tool` is found, then `tools/call` with `arguments: input`.
- `mcp-session-id` is carried forward. `isError: true` in the result fails the call ("MCP tool reported an error").
- This covers **remote** MCP servers only. The code has no local stdio MCP process transport.

**cli** (`executeCli`):

- `spawn(command, args, { shell: false, detached: true })`. Arguments are passed as an array. Shell syntax in input is literal text.
- The environment holds only `PATH`, `LANG=C.UTF-8`, and `HOME`, `GH_CONFIG_DIR`, `CODEX_HOME` and `CLAUDE_CONFIG_DIR`, all set to a fresh temporary directory. The key goes into `[credentialEnv]`. Machine-level CLI logins and config files are therefore invisible.
- `{ "input": "x" }` arguments must be a string, number or boolean. The value must not start with `-` or contain NUL, CR or LF ("CLI input cannot change command options"). Literal strings in `args` may start with `-`.
- The command must exit with code 0 and print JSON on stdout (at most 1 MiB). stderr is ignored. The process group is killed when the command ends or is aborted, and the temporary profile is deleted.
- `auth.type` and `origins` are validated but not used by the CLI path. Only `vaultRef` (to find the key) and `credentialEnv` (to pass it) matter.

### Failure reasons

`executeManaged` attaches a `reason` that becomes the connection state:

| Provider result | `reason` / state |
| --- | --- |
| HTTP 401 | `expired` |
| HTTP 403 | `scopeDenied` |
| HTTP 402 or 429 | `quotaReached` |
| Anything else: other status, network, MCP error, CLI exit code, bad JSON | `unavailable` |

The CLI and MCP tool-level errors carry no HTTP status, so they always map to `unavailable`. MCP transport-level HTTP errors do carry a status.

---

## 6. Capabilities, operations and grants

- **Capabilities** are labels that you choose, such as `search.read` or `repo.read`. Several operations may share one capability.
- **Grant strings** have the form `<id>@<revision>:<capability>`, for example `exa@2026-11-08:search.read`. `checkGrant` in `catalog.execute` checks this exact string. `native.resolveGrants` only keeps grants whose `<id>@<revision>:` prefix matches one of the worker's `integrations` references.
- **Requested operations.** `integration.request` takes the list of operations the agent wants. They are sorted and de-duplicated. Each must be declared. When the probe succeeds, `activate` grants the capability of each requested operation.
- **Operation-level check.** `canExecute` also requires the operation to be in the connection's `operations` list. A grant for a capability therefore does not unlock other operations that share it. One review fix made this explicit. Example below: a connection that requests only `viewer` and `repo_view` cannot call `issue_list`, even though `issue_list` shares `repo.read` with `repo_view`.
- **Discovery.** After connection, `harness-host broker discovery` lists, per integration, the `accounts` (`connection-<uuid>`) and the operations that are both granted and allowed for that connection, with their schemas. The agent must use that `accountId` in `integration.execute`.

```sh
harness-host broker integration.execute '{"accountId":"connection-<uuid from discovery>","id":"exa","revision":"2026-11-08","operation":"search","input":{"query":"vector databases","numResults":3},"origin":"https://api.exa.ai"}'
```

For `mcp` and `cli`, leave `origin` out. The catalog derives it from the MCP endpoint, or ignores it for CLI.

---

## 7. Credentials are referenced, never inlined

A definition names a **credential slot**. It never carries a credential value.

| `auth` key | Rule |
| --- | --- |
| `type` | `"apiKey"` or `"bearer"`. These are the only managed auth types (`integrationContext().authentication`). |
| `vaultRef` | Non-blank, at most 128 characters, `^[A-Za-z0-9._@-]+$`, not `.` or `..`. A non-secret name such as `exa.key` or `github.token`. |
| `header` | **Required** for `apiKey`: `^[A-Za-z0-9-]+$`, and not `host`, `cookie`, `authorization`, `content-length` or `connection`. **Forbidden** for `bearer` ("Invalid bearer header"). |

How the key reaches the call:

1. The user types the key in **Integrations**. The connect input is checked as one line of at most 65,536 characters.
2. The owner stores it under `(vaultRef, accountId)`. The `accountId` is `connection-<uuid>` and is unique per connection request. The owner also assigns the slot `<workerId>:<integrationId>:<accountId>:<vaultRef>` to the worker.
3. On each call, `catalog.execute` loads the key through `secretStore.get`. It puts the key in the header (`http`, `mcp`) or the environment variable (`cli`), and nowhere else.

Why a definition cannot leak a key:

- Every object in the definition is closed. Unknown keys such as `apiKey`, `token` or `secret` are rejected.
- `headers` only accepts `accept` and `x-…version` names.
- The MCP endpoint may not carry a query string or userinfo. This rules out the common `?apiKey=` pattern.
- At run time, any result that echoes the key is rejected, and error text that contains the key is replaced.

The receipts in `integration_mutations` store only a SHA-256 digest of `[action, connectionId, secret]`.

The agent never sees the key. It sees `accountId`, the connection state and the action links.

---

## 8. Worked examples

All three examples pass `integration()` and `CapabilityCatalog.createIntegration()` at `487cf18` exactly as printed. Passing validation is not the same as working against the live provider. Before you use an example, check the provider's current documentation for endpoints, field names, commands and key pages.

### 8.1 Exa-style API-key HTTP integration

This example models the Exa case from the original problem: a search API with an `x-api-key` header. Sofia's real live definition is not in this snapshot. This is a reconstruction for illustration.

```json
{
  "version": 2,
  "id": "exa",
  "revision": "2026-11-08",
  "name": "Exa",
  "category": "Research",
  "svg": "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 24 24\"><title>Exa</title><path d=\"M5 4h14v3H8v3.5h10v3H8V17h11v3H5z\"/></svg>",
  "source": {
    "docsUrl": "https://docs.exa.ai/reference/search",
    "sourceUrl": "https://docs.exa.ai/reference/search",
    "version": "Exa Search API, researched 2026-11-08"
  },
  "origins": ["https://api.exa.ai"],
  "auth": { "type": "apiKey", "vaultRef": "exa.key", "header": "x-api-key" },
  "transport": { "kind": "http" },
  "setup": {
    "label": "Exa API key",
    "guideUrl": "https://dashboard.exa.ai/api-keys",
    "permissions": ["Search API access"]
  },
  "probe": {
    "operation": "search",
    "input": { "query": "Harness connection check", "numResults": 1 },
    "cost": "One billed Exa search request with one result"
  },
  "capabilities": ["search.read"],
  "operations": {
    "search": {
      "method": "POST",
      "path": "/search",
      "effect": "read",
      "capability": "search.read",
      "inputSchema": {
        "type": "object",
        "properties": {
          "query": { "type": "string" },
          "numResults": { "type": "integer" },
          "type": { "type": "string", "enum": ["auto", "fast", "keyword", "neural"] }
        },
        "required": ["query"],
        "additionalProperties": false
      },
      "outputSchema": {
        "type": "object",
        "properties": {
          "results": {
            "type": "array",
            "items": { "type": "object", "properties": {}, "additionalProperties": true }
          }
        },
        "required": ["results"],
        "additionalProperties": true
      }
    }
  }
}
```

Notes:

- `search` is `POST`, so the input is sent as the JSON body. A `GET` would send no input.
- The probe costs money: it runs one real search. `cost` says so, and the app shows it before the user connects.
- `numResults` is `integer`, so `1.5` would be rejected. Without `"additionalProperties": true` in `inputSchema`, any extra input key is rejected too.

### 8.2 GitHub through the `gh` CLI

This follows the user's "prefer a CLI with an API key" rule. `gh` reads `GH_TOKEN`. The temporary `HOME` and `GH_CONFIG_DIR` mean that a `gh auth login` on the machine is never used. The live GitHub connection was left for the user's own from-zero test, so this definition is illustrative and was not run live.

```json
{
  "version": 2,
  "id": "github",
  "revision": "1",
  "name": "GitHub",
  "category": "Developer tools",
  "svg": "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 24 24\"><title>GitHub</title><circle cx=\"12\" cy=\"12\" r=\"10\"/></svg>",
  "source": {
    "docsUrl": "https://cli.github.com/manual/gh_help_environment",
    "sourceUrl": "https://github.com/cli/cli",
    "version": "gh CLI manual, researched 2026-11-08"
  },
  "origins": ["https://api.github.com"],
  "auth": { "type": "bearer", "vaultRef": "github.token" },
  "transport": { "kind": "cli", "command": "gh", "credentialEnv": "GH_TOKEN" },
  "setup": {
    "label": "GitHub fine-grained token",
    "guideUrl": "https://github.com/settings/personal-access-tokens/new",
    "permissions": ["Metadata: Read-only", "Contents: Read-only", "Issues: Read-only"]
  },
  "probe": { "operation": "viewer", "input": {}, "cost": "Free; one authenticated GitHub API request" },
  "capabilities": ["identity.read", "repo.read"],
  "operations": {
    "viewer": {
      "args": ["api", "user"],
      "stdin": "none",
      "effect": "read",
      "capability": "identity.read",
      "inputSchema": { "type": "object", "properties": {}, "additionalProperties": false },
      "outputSchema": {
        "type": "object",
        "properties": { "login": { "type": "string" } },
        "required": ["login"],
        "additionalProperties": true
      }
    },
    "repo_view": {
      "args": ["repo", "view", { "input": "repo" }, "--json", "name,description,url,visibility"],
      "stdin": "none",
      "effect": "read",
      "capability": "repo.read",
      "inputSchema": {
        "type": "object",
        "properties": { "repo": { "type": "string" } },
        "required": ["repo"],
        "additionalProperties": false
      },
      "outputSchema": { "type": "object", "properties": {}, "additionalProperties": true }
    },
    "issue_list": {
      "args": ["issue", "list", "--repo", { "input": "repo" }, "--state", { "input": "state" }, "--json", "number,title,state,url"],
      "stdin": "none",
      "effect": "read",
      "capability": "repo.read",
      "inputSchema": {
        "type": "object",
        "properties": {
          "repo": { "type": "string" },
          "state": { "type": "string", "enum": ["open", "closed", "all"] }
        },
        "required": ["repo", "state"],
        "additionalProperties": false
      },
      "outputSchema": {
        "type": "array",
        "items": { "type": "object", "properties": {}, "additionalProperties": true }
      }
    }
  }
}
```

Notes:

- `auth` and `origins` are required even for a CLI. Here they only document the slot name and the API the CLI talks to.
- `"--json"` and `"--repo"` are literal arguments, so a leading `-` is fine. A `repo` input such as `--help` would be rejected.
- `issue_list` prints a JSON array, so its `outputSchema` is `type: "array"`.
- All operations are `read`. The v4 plan's acceptance scope did not allow changes to GitHub repositories.
- Grants example: `integration.request` with `"operations": ["viewer", "repo_view"]` grants `github@1:identity.read` and `github@1:repo.read`. `issue_list` still fails `canExecute`, because it is not in the connection's operation list.

### 8.3 Fictional provider over remote MCP

"Northwind Notes" is invented. Its `.example` domain will not resolve, so execution would fail at DNS ("Unable to resolve integration host"). It shows the MCP fields, a `bearer` token, an optional version header and a mix of read and write operations.

```json
{
  "version": 2,
  "id": "northwind-notes",
  "revision": "1",
  "name": "Northwind Notes",
  "category": "Productivity",
  "svg": "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 24 24\"><title>Northwind Notes</title><rect x=\"4\" y=\"3\" width=\"16\" height=\"18\" rx=\"2\"/><line x1=\"8\" y1=\"8\" x2=\"16\" y2=\"8\"/></svg>",
  "source": {
    "docsUrl": "https://docs.northwind-notes.example/mcp",
    "sourceUrl": "https://docs.northwind-notes.example/mcp/tools",
    "version": "Fictional provider for documentation"
  },
  "origins": ["https://mcp.northwind-notes.example"],
  "headers": { "x-northwind-api-version": "2026-01" },
  "auth": { "type": "bearer", "vaultRef": "northwind.token" },
  "transport": { "kind": "mcp", "endpoint": "https://mcp.northwind-notes.example/mcp" },
  "setup": {
    "label": "Northwind access token",
    "guideUrl": "https://app.northwind-notes.example/settings/tokens",
    "permissions": ["notes:read", "notes:write"]
  },
  "probe": {
    "operation": "search_notes",
    "input": { "query": "connection check", "limit": 1 },
    "cost": "Free; one read-only search"
  },
  "capabilities": ["notes.read", "notes.write"],
  "operations": {
    "search_notes": {
      "tool": "search_notes",
      "effect": "read",
      "capability": "notes.read",
      "inputSchema": {
        "type": "object",
        "properties": { "query": { "type": "string" }, "limit": { "type": "integer" } },
        "required": ["query"],
        "additionalProperties": false
      },
      "outputSchema": {
        "type": "object",
        "properties": {
          "content": {
            "type": "array",
            "items": { "type": "object", "properties": {}, "additionalProperties": true }
          }
        },
        "additionalProperties": true
      }
    },
    "create_note": {
      "tool": "create_note",
      "effect": "write",
      "capability": "notes.write",
      "inputSchema": {
        "type": "object",
        "properties": { "title": { "type": "string" }, "body": { "type": "string" } },
        "required": ["title", "body"],
        "additionalProperties": false
      },
      "outputSchema": { "type": "object", "properties": {}, "additionalProperties": true }
    }
  }
}
```

Notes:

- The endpoint `https://mcp.northwind-notes.example/mcp` has origin `https://mcp.northwind-notes.example`, which is listed in `origins`. Adding `?token=…` to the endpoint would be rejected.
- `x-northwind-api-version` matches `x-[a-z0-9-]*version`. A header named `x-trace-id` would not.
- The output schemas accept the MCP `tools/call` result object (`content` array plus any other fields).
- `create_note` is a `write`, so it cannot be the probe. It needs `notes.write` granted through a connection that requested `create_note`.

---

## 9. Common rejections

These messages were observed by running mutated copies of the examples through `integration()` at `487cf18`:

| Mistake | Error message |
| --- | --- |
| `description` (or any unknown key) in an operation or a schema | `Invalid input fields` |
| A key field such as `auth.secret` | `Invalid input fields` |
| `version` missing while `transport` is present | `Invalid input fields` (legacy path) |
| `version: 3` | `Unsupported integration version` |
| Operation without `effect` | `Declare each operation's effect` |
| Probe names a `write` operation | `The connection probe must be a declared read` |
| `probe.input` does not match `inputSchema` | `JSON does not match schema` |
| `id` contains a dot | `Invalid integration id` |
| Origin with a trailing slash or path, or `http:` | `Invalid allowed origin` |
| HTTP `path` with `?` or `%2f` | `Invalid operation` |
| Operation capability not in `capabilities` | `Unknown operation capability` |
| `capabilities: []` | `Invalid capabilities` |
| `apiKey` with header `Authorization` | `Invalid API key header` |
| `bearer` with a `header` | `Invalid bearer header` |
| `vaultRef: ".."` | `Invalid vault reference` |
| `headers: { "authorization": … }` or `x-trace` | `Invalid integration header` |
| `setup.guideUrl` over `http:` | `Invalid credential guide` |
| `setup.permissions` missing | `Invalid integration permissions` |
| SVG containing `style` or a `<text>` tag | `Unsafe SVG` |
| Object schema without `properties` | `Object schema requires properties` |
| `required` lists an undeclared property | `Invalid required properties` |
| CLI `credentialEnv: "NODE_OPTIONS"` or lowercase; `command` with `/` or a space | `Invalid managed CLI` |
| CLI `{ "input": "x" }` not in `inputSchema.properties` | `Unknown CLI input` |
| CLI `stdin` missing | `Invalid CLI operation` |
| MCP endpoint with a query string, or on an unlisted origin | `Invalid MCP endpoint` |
| MCP operation without `tool` | `Invalid MCP tool` |

---

## 10. Notes and uncertainties

- **The advertised schema is looser than the validator.** `discovery` returns `definitionSchema` from [`workers/api.mjs`](../source/host/src/workers/api.mjs). Its `required` list leaves out `version`, `transport`, `setup` and `probe`. Its operation schema does not require `effect`, and its `setup.permissions` has no item limit. `integration.context` returns a field-by-field description instead. The validator in `definition.mjs` is the authority. If the two disagree, follow this page.
- **`integrationDefinitionSchema`** in `definition.mjs` is only a description string. It points agents to `integration.context`.
- **GET operations ignore input.** This conclusion comes from reading `executeHttp`; no test covers it. If a provider needs query parameters, use a `POST` endpoint, or a CLI that takes arguments.
- **The legacy format** (no `version`) still exists for older HTTP definitions and native catalog rows. It cannot use managed setup.
- **Provider facts in the examples** (Exa endpoint and fields, `gh` flags, GitHub token page) were not checked against live services for this page.
