# AoE Channels

Let an [Agent of Empires](https://www.agent-of-empires.com/) session ask a question in Slack. Reply in that thread to continue the same session, even when several agents are working in the same repository.

AoE Channels runs as an AoE plugin worker. Slack is its first messaging integration. The worker uses [Socket Mode](https://docs.slack.dev/apis/events-api/using-socket-mode/) over an outbound connection. It needs no public webhook, separate service, or desktop app.

## Try it

After setup, start a new structured session and tell the agent:

> Use the Channels ask tool to ask me which chart to show first. Wait for my Slack reply. Then confirm my choice in the same thread using the reply tool.

The Slack message includes the AoE session title, agent, a short session ID, and a question ID. The bot has one Slack identity across sessions. Each question starts its own thread.

- **`ask`** posts the question, returns its ID, and tells the agent to end its turn while it waits.
- **A human thread reply** from an allowed user goes to the session that asked. AoE can resume a stopped session or queue the reply while the agent works.
- **`reply`** lets the originating session send a follow-up in the same thread. The agent must call this tool to send an answer back to Slack.

Ordinary chat, progress updates, and transcripts stay out of Slack. The plugin does not automatically forward an agent's built-in question prompts. Tell the agent when to use `ask`. A new top-level Slack message does not start an agent session.

## Requirements

- Agent of Empires 1.28 or later in the 1.x series, running `aoe serve` with a reachable MCP endpoint for Claude Code.
- Node.js 22.15 or later. The worker uses built-in APIs and needs no npm dependencies.
- A Slack workspace where you can create and install an app. Use a dedicated channel and invite only trusted participants.

## 1. Create the Slack app

1. Open [Your Apps](https://api.slack.com/apps), choose **Create New App → From a manifest**, and paste [slack-app-manifest.yaml](slack-app-manifest.yaml).
2. Install the app to your workspace. Copy its **Bot User OAuth Token** (`xoxb-…`).
3. Under **Basic Information → App-Level Tokens**, generate a token with the `connections:write` scope. Copy this **app token** (`xapp-…`).
4. In the destination channel, run `/invite @aoe-channels`.

In a Slack web URL of the form `https://app.slack.com/client/T…/C…`, the first ID identifies the workspace and the second identifies the channel. Use **Copy member ID** in the profile menu for each person allowed to reply.

## 2. Install the plugin

```sh
aoe plugin install gh:wu-sheng/aoe-plugin-channels
```

Review the [capabilities](#permissions-and-privacy) before approving. The plugin ID is `ws.remotedev.aoe.channels`.

### Credentials

Create a file named `~/.config/aoe-channels/slack.json` as the account running the AoE daemon. If you set `XDG_CONFIG_HOME`, use its `aoe-channels/slack.json` instead. You can also point `AOE_CHANNELS_CREDENTIALS` at a different file outside the repository.

**Set permissions to `0600` before entering credentials.** Use a local editor and replace both placeholders in this JSON. Keep the tokens out of shell history, source control, and agent prompts.

```json
{
  "bot_token": "xoxb-…",
  "app_token": "xapp-…"
}
```

The worker checks file ownership and rejects group or other access. Processes running under the same account can still read the file.

### Routing

Use the plugin settings in AoE or edit the daemon's `config.toml`. Replace the example IDs.

```toml
[plugins."ws.remotedev.aoe.channels".settings]
team_id = "T0123ABCD"
channel_id = "C0123ABCD"
allowed_user_ids = ["U0123ABCD"]
question_ttl_minutes = 1440
max_active_questions = 200
```

Restart the daemon after installation or a credential change. For a managed daemon, use `aoe serve --restart`. If a service manager runs AoE, restart that service. Launch or restart the agent sessions that should receive the tools.

The worker requires both tokens, a workspace, a channel, and at least one allowed user. It verifies the bot's workspace with `auth.test` before posting. Check `aoe plugin logs ws.remotedev.aoe.channels` for the worker log path if setup fails.

## Agent support

Both paths expose `ask` and `reply` under the same MCP server name, `ws_remotedev_aoe_channels__channels`. AoE supplies the session identity. Agents cannot choose a destination session in tool arguments.

| Structured agent | How the tools reach it |
| --- | --- |
| Claude Code | AoE's native plugin MCP endpoint |
| Codex, Kiro, and other host agents accepting stdio MCP | A small [stdio connector](CONNECTOR.md) for each session, using a private Unix socket to reach the shared worker |

Terminal-only sessions receive no tools. The connector requires a Unix host and cannot serve sandboxed agents. Claude Code in a sandbox depends on [AoE's native MCP routing](https://github.com/agent-of-empires/agent-of-empires/blob/v1.28.0/docs/plugin-api.md#serving-mcp-servers-api_version--26).

## Permissions and privacy

| AoE capability | What the plugin uses it for |
| --- | --- |
| `runtime.worker` | Run the worker and store thread associations and recent event IDs |
| `mcp.serve` | Expose tools through AoE's per-session MCP endpoint |
| `mcp.rewrite` | Add the connector on supported host launches. This grant gives the hook visibility into the other MCP definitions passed by AoE. |
| `net` | Connect to Slack's Web API and Socket Mode gateway |
| `session.read` | Look up session names and tools and remove associations when a session is archived, trashed, or deleted |
| `session.message` | Deliver replies. AoE grants access to any session, and the plugin restricts delivery to the session associated with the Slack thread. |

Slack sends the app message events for public and private channels the bot has joined. The worker filters these events by workspace, channel, thread, and allowed user. It ignores bot messages, edits, deletes, and unrelated chatter. It requests no AoE transcript access. Anyone who can read the channel can see the questions, session labels, and follow-ups.

**Treat allowed users as trusted operators.** Their replies enter the agent session as messages and can trigger work with that session's permissions. AoE plugins run under the daemon's OS account. Review the code before installing.

## Delivery limits

- Links between threads and sessions survive worker restarts. By default they expire after 24 hours. The oldest can expire sooner if the count or storage limit is reached. Changing the workspace or channel prevents replies to old threads through the new route.
- Restart already-running stdio sessions after a worker or daemon restart to reconnect their tools. Incoming replies can still reach the original sessions while the connector is disconnected.
- Delivery is best effort. Socket Mode retries are deduplicated within a bounded history. A reply may be lost during an outage or if AoE rejects delivery. Check the session before retrying an important instruction.

## Development

Run `npm test` with Node.js 22.15 or later. Tests use a local WebSocket server, simulated Slack responses, and in-memory AoE messages. They require no Slack credentials.

The shared routing logic is in [src/core.mjs](src/core.mjs), the Slack adapter is in [src/slack](src/slack), and the worker is in [src/worker.mjs](src/worker.mjs).

## License

[Apache License 2.0](LICENSE)
