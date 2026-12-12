# AoE Channels

Let an [Agent of Empires](https://www.agent-of-empires.com/) session ask a question in Slack. Reply in that thread to continue the same session, even when several agents are working in the same repository.

AoE Channels runs as an AoE plugin worker. Slack is its first messaging integration. The worker uses [Socket Mode](https://docs.slack.dev/apis/events-api/using-socket-mode/) over an outbound connection. It needs no public webhook, separate service, or desktop app.

## Try it

After setup, start a new structured session and tell the agent:

> Use the Channels ask tool to ask me which chart to show first. Wait for my Slack reply. Then confirm my choice in the same thread using the reply tool.

The Slack message includes the AoE session title, agent, a short session ID, and a question ID. The bot has one Slack identity across sessions. Each question that reaches Slack starts its own thread.

- **`ask`** returns a question ID and asks the agent to end its turn. It posts immediately unless you enable the [dashboard wait](#dashboard-first-wait) or [adaptive delivery](#adaptive-delivery).
- **A human thread reply** from an allowed user goes to the session that asked. AoE can resume a stopped session or queue the reply while the agent works.
- **`reply`** lets the originating session send a follow-up in the same thread. The agent must call this tool to send an answer back to Slack.

Ordinary chat, progress updates, and transcripts stay out of Slack. With adaptive delivery enabled, the plugin can send a link to an unanswered native choice or approval. It leaves the question text and options in AoE. Tell the agent when to use `ask`. A new top-level Slack message does not start an agent session.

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
dashboard_wait_seconds = 0   # 0 = post to Slack immediately (v0.1 behavior)
```

Restart the daemon after installation or a credential change. For a managed daemon, use `aoe serve --restart`. If a service manager runs AoE, restart that service. Launch or restart the agent sessions that should receive the tools.

The worker requires both tokens, a workspace, a channel, and at least one allowed user. It verifies the bot's workspace with `auth.test` before posting. Check `aoe plugin logs ws.remotedev.aoe.channels` for the worker log path if setup fails.

## Adaptive delivery

Version 0.3 adds an optional integration with [Remote Dev Desktop](https://github.com/wu-sheng/remote-dev-desktop). The desktop's **Profile** menu controls all sessions for one workstation. Reply routing remains specific to the thread that asked.

Add these settings to the same plugin settings table above. Replace the example origin with the HTTPS origin of your desktop. A value of 0 for `dashboard_activity_window_seconds` (the default) disables this integration and native reminders.

```toml
dashboard_wait_seconds = 120
dashboard_activity_window_seconds = 1800
slack_activity_window_seconds = 300
blocking_question_timeout_seconds = 1800
dashboard_url = "https://desktop.example.org"
```

Starting in 0.3.1, the desktop profile shows **Slack Not Connected** until the plugin
verifies its configuration and receives Slack’s Socket Mode handshake. Enable adaptive
delivery to use the controls. During a disconnect, new adaptive tool requests report the
problem and pending notifications wait for the connection to return. The worker publishes
only its connection flag, timestamp and process ID in a private `slack-status.json` beside
the desktop activity file. It refreshes this status every ten seconds while connected.

**Leaving** immediately sends new questions to Slack. The next check also releases pending questions after checking for answers. Leaving persists through Slack conversations, inactivity and restarts. Choose **Auto** or type or answer in the desktop's dashboard to return.

**Auto** uses these settings across all agents.

| Situation | Slack delivery |
| --- | --- |
| No desktop tab online | Immediately |
| Open but idle tab | After two minutes without a dashboard answer |
| Recent explicit input in the dashboard | Quiet for 30 minutes. A choice that blocks work can still generate one reminder 30 minutes after it was raised. |
| More recent message from an allowed Slack user | Immediately for five minutes after the last message in the configured channel, unless the user returns to the dashboard |

A top-level Slack message counts as activity only. It starts no session. For an MCP question, any dashboard prompt in the same session after the ask counts as an answer. Use `ask(question, blocking=true)` when the user must make a decision before work can continue. A blocking deadline runs from the question's creation. Activity in another session does not restart it.

### Native questions and approvals

The worker checks AoE 1.28's local event metadata for unresolved form questions and approvals in live sessions. It pairs requests and answers by their IDs. The Slack reminder identifies the session and includes a link if `dashboard_url` is configured. Resolve the request **on the dashboard**. A Slack reply to this reminder cannot approve an action. The worker does not send native question text, tools, options or answers to Slack.

The worker checks about every five seconds while configured. It records native reminder IDs before posting to avoid repeats after a restart. Delivery is best effort. A failed post can lose a reminder. Old requests from before a destination change and requests older than twice the blocking timeout or one hour, whichever is longer, are skipped.

### Desktop activity data

The desktop and worker run under the same workstation account. The desktop writes the mode, online flag and activity and update timestamps to `~/.local/state/remote-dev-desktop/channels.json`. Only tabs using the desktop frame send heartbeats. Full-screen plain AoE windows cannot report their presence this way. A missing or stale state file falls back to the fixed wait when there is no recent Slack activity.

With adaptive delivery enabled, the worker reads session-scoped metadata in `acp_events.db` periodically. It keeps the timestamp of the most recent authorized Slack message for the configured workspace and channel, and bounded native reminder records in plugin storage. The worker does not store typed input for presence checks.

## Dashboard-first wait

With adaptive delivery off, set `dashboard_wait_seconds = 120` to give the user two minutes to answer on the website. The setting accepts 1 to 3600 seconds. The default of 0 posts immediately and skips the event database.

1. When an agent calls `ask`, the worker saves the latest event sequence number for that session. The tool returns a question ID and tells the agent to show the question once in chat and end its turn.
2. At the deadline, the worker checks for a later `UserPromptSent` event from the dashboard in that session. It excludes synthetic prompts and messages relayed from other sessions or plugins. Any qualifying message counts, even if it changes the subject. Opening a tab, reading, typing without sending, or answering in a different session leaves the timer running.
3. If the user has yet to reply, the worker checks that the session and Slack destination are still valid and posts once. Thread replies and `reply` work as usual.

The worker uses `node:sqlite` to open AoE 1.28's local `$XDG_CONFIG_HOME/agent-of-empires/acp_events.db` read-only. The default directory is `~/.config/agent-of-empires`. Bound queries return a sequence number or a boolean. The worker does not fetch message text or poll the database between the two checks. Node 22 may log an experimental SQLite warning.

- Each session has at most one pending question. Repeating the same question keeps the ID and deadline. A different question replaces the previous one.
- If the worker cannot read the database, store the question, or verify the session, it keeps Slack quiet and reports the problem to the agent when possible. Each question can contain up to 3,000 UTF-8 bytes.
- Archiving, trashing or deleting the session cancels its pending question. A workspace or channel change cancels questions for the old destination. A question overdue by more than `question_ttl_minutes` expires. Changing the delay affects new questions.
- A Slack request can succeed even if the response gets lost. The worker reports an unconfirmed post to the session and avoids automatic retries.

### Stored state

Held questions are stored in `plugin.storage` under the key `pending.v1`, separate from thread links in `state.v1`. Each record holds the question text, session ID, workspace and channel, deadline, baseline sequence number, and the post attempt count. The key is capped at 16,000 bytes and 32 records. Records survive worker restarts, and deadlines that passed while the worker was down fire when it starts again. Before posting, the worker marks the record. If the worker stops mid-post, the restarted worker does not post again, because it can't tell whether Slack received the post. It tells the session to ask again instead. A settings reload never re-arms or re-posts a held question.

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

Slack sends the app message events for public and private channels the bot has joined. The worker filters these events by workspace, channel, thread, and allowed user. It ignores bot messages, edits, deletes, and unrelated chatter. The optional dashboard wait reads local event metadata as described above. Anyone who can read the channel can see the questions, session labels, and follow-ups.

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
