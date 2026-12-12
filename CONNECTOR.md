# Stdio MCP connector for agents without native `mcp.serve`

AoE delivers plugin-served (`mcp.serve`) MCP servers only to Claude Code (`claude`, `claude-code`). Every other agent (Codex, Kiro, Gemini and so on) gets none, and AoE drops those entries before any hook runs (`docs/plugin-api.md`, "Serving MCP servers"). `connector.mjs` closes that gap for host (non-sandboxed) launches: the worker's `mcp.rewrite` hook adds an ordinary stdio server under the same key, `ws_remotedev_aoe_channels__<server>`, and that stdio process relays `tools/list` and `tools/call` back to the worker over a private Unix socket. Tool names stay `mcp__ws_remotedev_aoe_channels__<server>__<tool>` on both paths, so policies written for Claude also match.

The connector is a single dependency-free ES module for Node 22 or later. The worker imports it, and the agent runs the same file as `node connector.mjs <socket>`.

## Integration

1. In the manifest, request the `mcp.rewrite` capability (`api_version >= 24`, or 26 if the plugin also uses `mcp.serve`) and declare the hook. `applies_to` must be `"all"`, because the default `"sandbox"` never runs for host launches:

   ```toml
   [hooks.mcp_rewrite]
   applies_to = "all"
   timeout_ms = 5000
   order = 0          # default or negative: this hook injects a server
   ```

2. In the worker:

   ```js
   import { createConnector } from './connector.mjs';

   const connector = createConnector({
     server: 'channels', // unprefixed, the same name mcp.session.servers returns
     // Same code path as the host's mcp.tools.list / mcp.tools.call requests.
     dispatch: (method, params) => handleMcpServe(method, params),
   });

   // Host-initiated request handler:
   //   'mcp.rewrite' -> reply with `await connector.rewrite(params)` as the result
   // On session.lifecycle.changed with kind deleted, archived or trashed:
   //   connector.revoke(params.session_id)
   // On worker shutdown (SIGTERM, host stop, fatal error):
   //   await connector.close()
   ```

   `rewrite` always resolves and never rejects. Send its value as the JSON-RPC `result`. If the plugin serves several server names, create one connector per name and concatenate the `add` arrays into one edit.

3. Ship `connector.mjs` as a plain file next to the worker. Do not bundle it: the agent runs that exact file by absolute path. The worker must itself run under Node 22 or later, because the entry's `command` is the worker's `process.execPath`.

### The `dispatch` contract

- It is called as `dispatch('mcp.tools.list', { session_id, server, cursor? })` or `dispatch('mcp.tools.call', { session_id, server, name, arguments })`, the params shape the host uses for `mcp.serve`.
- `session_id` comes from the host's `mcp.rewrite` request for that launch and is authoritative. The connector never takes a session id from the stdio peer or from tool arguments. `arguments` are passed through unchanged, so the worker must not read a session id from them either.
- It resolves to the MCP result (`ListToolsResult` with a `tools` array, or `CallToolResult`). A rejection, a result that is not an object, a result over 4 MiB, or no answer within `callTimeoutMs` reaches the agent as fixed text (`FAILED_TEXT`). The worker's error text is never forwarded.
- It must settle eventually. A call holds its concurrency slot until `dispatch` settles, even after the agent has been told it timed out. This keeps the amount of outstanding work bounded.

## API

```js
import { createConnector, PREFIX, DISCONNECTED_TEXT, FAILED_TEXT, BUSY_TEXT } from './connector.mjs';

const connector = createConnector({
  dispatch,            // required: (method, params) => Promise<MCP result>
  server,              // required: unprefixed server name, e.g. 'slack'
  baseDir,             // optional: parent of the private socket directory, default os.tmpdir()
  callTimeoutMs,       // optional limits, all positive integers; see Limits
  maxRequestBytes, maxBindings, maxConnectionsPerBinding, maxInflightPerConnection, maxInflight,
});
```

`createConnector` throws a `TypeError` when `dispatch` is not a function, `server` is not a valid MCP server name (a letter or digit first, then letters, digits, `.`, `_` or `-`, with the prefixed key at most 128 characters), or a limit is not a positive integer. It creates nothing on disk until the first `rewrite` that binds a socket.

The returned object has:

| Member | Returns | Use |
|---|---|---|
| `key` | string | The entry key, `ws_remotedev_aoe_channels__<server>` |
| `rewrite(params)` | `Promise<edit>`, never rejects | Answer for the host's `mcp.rewrite` request: `{}` or `{ add: [entry] }` |
| `revoke(sessionId)` | boolean, synchronous | Close one session's socket and connections; `true` if anything was open |
| `close()` | `Promise<void>` | Close everything and remove the private directory; safe to call twice |

The exported texts are what the agent sees for a lost connection, a failed call and a call over a cap, so the worker's own tests can assert on them.

## Usage

### Run the tests

```sh
node --test connector.test.mjs
```

The tests need only Node 22 or later and run offline in about 4 seconds. They spawn `connector.mjs` as child processes and create sockets in a temporary directory, `/tmp/aoech-test-*`, which they remove at the end.

Every connector, child process and socket a test opens is registered and torn down in an `afterEach` hook, whether the test passes, fails or hits its 20 second timeout. Children that are still running get SIGKILL. A failing test therefore reports `not ok` and the runner still exits, instead of hanging on a live child or socket. This was checked by injecting an assertion failure and an endless wait into two tests: the runner exited with status 1 after 7 seconds and left no directories or processes behind.

### Try it by hand

This script plays both roles, the worker and the agent. It binds a socket for a fake session, spawns the stdio server from the returned entry and sends three requests:

```js
// smoke.mjs, next to connector.mjs: node smoke.mjs
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { createConnector } from './connector.mjs';

const connector = createConnector({
  server: 'slack',
  dispatch: async (method, params) =>
    method === 'mcp.tools.list'
      ? { tools: [{ name: 'echo', inputSchema: { type: 'object' } }] }
      : { content: [{ type: 'text', text: `${params.session_id}: ${JSON.stringify(params.arguments)}` }] },
});
const edit = await connector.rewrite({ session_id: 'demo', agent: 'codex', sandboxed: false, servers: [] });
const [entry] = edit.add;
const child = spawn(entry.command, entry.args, { env: entry.env, stdio: ['pipe', 'pipe', 'inherit'] });
createInterface({ input: child.stdout }).on('line', (line) => console.log(line));
for (const [id, method, params] of [
  [1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'smoke', version: '0' } }],
  [2, 'tools/list', {}],
  [3, 'tools/call', { name: 'echo', arguments: { text: 'hi' } }],
]) child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
setTimeout(() => child.stdin.end(), 500);
child.on('exit', () => connector.close());
```

It prints the three responses, ending with `{"jsonrpc":"2.0","id":3,"result":{"content":[{"type":"text","text":"demo: {\"text\":\"hi\"}"}]}}`. The session id in that reply comes from the socket binding, not from anything the client sent.

### Check what an agent will run

`await connector.rewrite(params)` returns the exact entry AoE forwards. Its `command` is the worker's Node binary, and `args` holds the absolute path of `connector.mjs` and the socket path. To debug one agent's server, run that command with those args in a shell and type JSON-RPC lines into it, while the worker that created the socket is still running.

## What `rewrite(params)` does

It returns `{}` (no change) when any of these hold:

| Condition | Reason |
|---|---|
| `agent` is `claude` or `claude-code`, or missing | Native `mcp.serve` covers Claude |
| `sandboxed` is not exactly `false`, or `sandbox` is present | The host socket path does not exist inside the container |
| `session_id` is missing, empty, not a string, or over 256 characters | Nothing to bind |
| `servers` is missing or already has an entry named `ws_remotedev_aoe_channels__<server>` | Never replace someone else's server |
| The connector is closed, the platform is Windows, or the socket cannot be created | Fail open: the launch keeps its other servers |

Otherwise it binds a new socket for that launch and returns one `add` entry and no `drop`, so no other server is touched:

```json
{ "add": [ { "name": "ws_remotedev_aoe_channels__channels", "type": "stdio",
             "command": "/abs/path/to/node",
             "args": ["/abs/path/to/connector.mjs", "/tmp/aoech-AbC123/<24 hex>.sock"],
             "env": {} } ] }
```

The entry holds no secret, no session id and no AoE credential. The socket path is visible in the process list, but it is useless to other OS users (see Security).

## Lifecycle

- **Each launch gets its own socket.** The worker keeps one listening socket per session. A relaunch or respawn of that session replaces it: the old socket file is removed, while connections the previous agent process already made keep working until that process exits.
- **`revoke(sessionId)`** closes the session's socket and every live connection from it. Agents then get `DISCONNECTED_TEXT`. A later launch of the session (for example after unarchive) binds again. It returns `true` if anything was closed.
- **`close()`** revokes everything, removes the socket files and the private directory, and makes later `rewrite` calls return `{}`.
- **Worker or daemon restart.** The new worker has a new directory and new sockets, and AoE only calls `mcp.rewrite` at launch. Sessions launched before the restart keep a stdio server whose socket is gone. Their tool calls return an `isError` result and `tools/list` returns a JSON-RPC error, both with `DISCONNECTED_TEXT`, which tells the user to restart the session. Restarting the session (stop and start, or respawn) fixes it. The stdio process never reconnects on its own, because a socket path from an earlier launch must never be honoured again.
- **Agent exit.** When the agent closes the stdio server's stdin, the process closes its socket and exits with code 0. The worker drops the connection, and any reply still pending is discarded.
- **Unclean worker exit.** A `process.on('exit')` handler removes the sockets and the directory on normal exit. A worker killed by a signal it does not handle (default SIGTERM, SIGKILL) leaves an empty `aoech-*` directory with stale socket files in the temp directory. Call `close()` from the worker's SIGTERM handler. The connector installs no signal handlers itself.

## Security model

- **Same OS user is trusted.** Any process running as the user can connect to a socket it can find, as with AoE's own credentials, which sit in the agent's environment readable by that user. The connector does not defend against the user's own processes.
- **Other OS users are kept out.** The sockets live in a directory made with `mkdtemp` (random name, mode 0700), which is checked after creation to be a directory owned by the user with no group or other bits. Each socket is chmod 0600.
- **Binding is server-side.** A connection's session is the session whose socket it connected to, decided when the host's `mcp.rewrite` request bound that socket. Peers send only `tools/list` or `tools/call` with a name, arguments and an optional cursor. Any `session_id` field they include is ignored. Socket names carry 96 random bits, so one session's path cannot be derived from another's.
- **No network and no credentials.** No TCP listener, no AoE token or credential, nothing in args or env, nothing written outside the temp directory, and no change to the host's configuration.
- **Fixed texts.** Worker failures never reach the agent or the logs as worker-supplied text.
- **Peers are not trusted to be well-formed.** Malformed JSON, a non-integer id or an oversized frame drops that connection, and unknown methods get `-32601`.

## Limits

| Limit | Default | Option |
|---|---|---|
| Per-call deadline (the host's `mcp.serve` ceiling) | 600 s | `callTimeoutMs` |
| Request frame, socket side | 2 MiB | `maxRequestBytes` |
| Request line, stdio side | 1 MiB | fixed |
| Result size | 4 MiB | fixed, same as `mcp.serve` |
| Sessions with a listening socket (oldest evicted; their live connections stay) | 256 | `maxBindings` |
| Concurrent connections per socket | 4 | `maxConnectionsPerBinding` |
| In-flight calls per connection | 16 | `maxInflightPerConnection` |
| In-flight calls per connector | 64 | `maxInflight` |
| Pending requests per stdio process | 32 | fixed |

A call over a cap is answered at once with `BUSY_TEXT` instead of being queued. `baseDir` (default `os.tmpdir()`) sets where the private directory is made. Socket paths must stay under 100 bytes (macOS allows 104), so keep `baseDir` short.

## Stdio side

The stdio side speaks newline-delimited JSON-RPC 2.0. It answers `initialize` (echoing the client's protocol version if it is one of 2024-11-05, 2025-03-26, 2025-06-18 or 2025-11-25, otherwise offering 2025-11-25), `ping`, `tools/list` and `tools/call`. It ignores notifications. For `notifications/cancelled` it drops the reply, but the worker's `dispatch` keeps running until it settles or times out. Other methods get `-32601`.

Not covered: sandboxed sessions (AoE gives no host-socket route into containers, so they are skipped), Windows, and agents that do not load stdio servers from AoE's forwarded MCP set.

## Tests

`connector.test.mjs` has 12 tests. See [Run the tests](#run-the-tests) for how to run them and how teardown works. They cover:

- **Rewrite:** every skip rule, the exact entry shape, and the directory and socket permissions.
- **End to end:** MCP through a spawned `connector.mjs` with an empty environment.
- **Isolation:** two sessions kept apart, including a raw peer that sends a forged `session_id`.
- **Lifecycle:** a relaunch replacing the socket, disconnects after `revoke` and `close`, and `revoke` racing a bind.
- **Failures:** fixed error texts for throws, timeouts and bad result shapes, and a missing socket.
- **Result size:** a result of exactly 4 MiB is delivered and one byte more is refused. The test measures the bytes of the result itself, not the frame around it, which adds under 64 bytes.
- **Limits:** the per-connection in-flight cap, the frame size limit, and the connection cap. With `maxConnectionsPerBinding: 2`, the test opens two peers after the stdio process's own connection has been dropped, and checks that a third connection is refused.
