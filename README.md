# AoE Channels

Choose an existing [Agent of Empires](https://www.agent-of-empires.com/) session from a Slack DM, or let the agent start a thread with a question. Reply in that thread to continue the same session, even when several agents are working in the same repository.

AoE Channels runs as an AoE plugin worker. Slack is its first messaging integration. The worker uses [Socket Mode](https://docs.slack.dev/apis/events-api/using-socket-mode/) over an outbound connection. It needs no public webhook, separate service, or desktop app.

[Architecture and thread routing](ARCHITECTURE.md) · [MCP connector](CONNECTOR.md)

## Start a conversation in a DM

After [setup](#1-create-the-slack-app), open the app's **Messages** tab in Slack. Send `sessions` as a new message. You can also ask “Could you list active sessions?”

| Send in the DM | Result |
| --- | --- |
| `sessions` | Active sessions, with the agent, status and a short ID |
| `all` | Include idle and stopped sessions |
| `search observability` | Search titles, agent names and ID prefixes, including idle sessions |
| `search the project that monitors AI agents` | [Find sessions by description](#search-by-description) with optional Claude assistance |
| `next` or `prev` | Move through a long list |
| `2` | Pick the second result from the latest list. To pick from an older list, reply under that list. |
| `open <title or ID prefix>` | Open a unique match, or see a list of candidates |
| `help` | Show the available commands |

**Every pick starts a new Slack thread.** Choose **Reply in thread** under the bot's new session message to send your first prompt. Continue there for answers and clarifying questions. Pick the same session again for a different topic. The older thread stays usable. Both threads share the agent’s existing session and history. For independent agent context, use separate AoE sessions. The plugin never chooses a default agent for unrelated DM text.

Lists last 15 minutes in the worker's memory. Numbers refer to the IDs in the list you saw. Archived, trashed and snoozed sessions are excluded. The bot checks the session again before delivering a reply. If the agent is busy, AoE may queue your message.

When a DM arrives, the prompt tells the agent to call `reply` with that thread's `question_id` for each answer. A follow-up `ask` carrying the same ID goes directly into that thread. Independent questions omit the ID and follow the usual notification policy. These are explicit tool calls. The worker never mirrors the agent's transcript to Slack.

### Search by description

Send `search the project that monitors AI agents` or `which session is working on database migrations?` as a new DM. Check the numbered suggestions, then send a number to start a thread. Searching alone sends nothing to the sessions. If a search is still running, wait for its results before choosing. Send `all` for the full list.

Search checks names, agent tools and ID prefixes locally. It can also handle abbreviations and typos. For searches by meaning, set `session_search_agent = "claude"` under [Routing](#routing) and sign in to the Claude CLI as the account running AoE. When a direct match fails, the worker can ask Claude Haiku to rank up to 50 candidates. If Claude is unavailable or exceeds 12 seconds, search falls back to local matching.

**Privacy and cost.** Assisted search uses your Claude account and may consume quota. It sends the search text and numbered session titles, agent names and statuses to the model. Keep secrets out of titles and queries. The worker omits session ID, path and transcript fields. The model cannot inspect conversations, open a session or run tools. Leave the setting empty for local search only.

## Let an agent start a thread

After setup, start a new structured session and tell the agent:

> Use the Channels ask tool to ask me which chart to show first. Wait for my Slack reply. Then confirm my choice in the same thread using the reply tool.

The Slack message includes the AoE session title, agent, a short session ID, and a question ID. The bot has one Slack identity across sessions. Each independent question that reaches Slack starts its own thread.

- **`ask`** returns a question ID and asks the agent to end its turn. It posts immediately unless you enable the [dashboard wait](#dashboard-first-wait) or [adaptive delivery](#adaptive-delivery).
- **A human thread reply** from an allowed user goes to the session that asked. AoE can resume a stopped session or queue the reply while the agent works.
- **`reply`** lets the originating session send a follow-up in the same thread. The worker sends only explicit answers. A fallback command is available for older host sessions.

Ordinary chat, progress updates, and transcripts stay out of Slack. With adaptive delivery enabled, the plugin can remind you about native choices and approvals. You can also [enable answers in a private DM](#native-questions-and-approvals). Tell the agent when to use `ask`. A new top-level Slack message does not start an agent session.

## Requirements

- Agent of Empires 1.28 or later in the 1.x series, running `aoe serve` with a reachable MCP endpoint for Claude Code.
- Node.js 22.15 or later. The worker uses built-in APIs and needs no npm dependencies.
- A Slack workspace where you can create and install an app. Use a one-to-one DM or a dedicated channel with trusted members.

## 1. Create the Slack app

1. Open [Your Apps](https://api.slack.com/apps), choose **Create New App → From a manifest**, and paste the [DM manifest](slack-dm-manifest.yaml) for session selection or the [channel manifest](slack-app-manifest.yaml) for a shared channel.
2. Install the app to your workspace. Copy its **Bot User OAuth Token** (`xoxb-…`).
3. Under **Basic Information → App-Level Tokens**, generate a token with the `connections:write` scope. Copy this **app token** (`xapp-…`).
4. For a DM, open the installed app's **Messages** tab. Copy the link to a message and use the `D…` conversation ID following `/archives/` as `channel_id`. Set `allowed_user_ids` to your member ID. For a channel, invite the bot with `/invite @aoe-channels`.

To adapt an existing app for DMs, enable **App Home → Messages Tab** and allow users to send messages. Add the `message.im` bot event, grant `chat:write` and `im:history`, and reinstall the app. The DM manifest includes `im:write` so an installer can use `conversations.open` to obtain the conversation ID. The plugin uses the ID you configure.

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
session_search_agent = ""   # optional, set to "claude" for assisted DM search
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
its connection flag, timestamp and process ID in a private `slack-status.json` beside
the desktop activity file. Version 0.6.0 adds the activity windows and timestamps needed for
the desktop countdown. The worker refreshes its status every ten seconds while connected.

**Leaving** immediately sends new questions to Slack. The next check also releases pending questions after checking for answers. Leaving persists through Slack conversations, inactivity and restarts. Choose **Auto** or type or answer in the desktop dashboard to return. With the updated desktop, explicit web input also returns you to Auto during a temporary Slack disconnect.

**Auto** uses these settings across all agents. On a compatible desktop, **Auto 29:59** counts down from the latest dashboard input. At zero, **Leave (Auto)** means immediate Slack delivery, with unanswered items rechecked on the next poll. The next dashboard input resets the timer. A newer Slack message can also trigger immediate forwarding. The countdown itself never posts a message.

| Situation | Slack delivery |
| --- | --- |
| No desktop tab online | Immediately |
| Open tab with no known input | After two minutes without a dashboard answer |
| Web activity window expires on a desktop reporting `autoLeave: true` | Immediately, even if the tab stays open. Older desktops retain the previous weak presence policy. |
| Recent explicit input in the dashboard | Quiet for 30 minutes. A choice that blocks work can still generate one reminder 30 minutes after it was raised. |
| More recent message from an allowed Slack user | Immediately for five minutes after the last message in the configured channel, unless the user returns to the dashboard |

In shared channels, a top-level message counts as activity only. In the configured bot DM it can also list, search or select an existing session. For an MCP question, any dashboard prompt in the same session after the ask counts as an answer. Use `ask(question, blocking=true)` when the user must make a decision before work can continue. A blocking deadline runs from the question's creation. Activity in another session does not restart it.

### Native questions and approvals

The worker checks AoE 1.28's local event metadata for unresolved form questions and approvals in live sessions. It pairs requests and answers by their IDs. By default Slack gets the session label and a link if you set `dashboard_url`. These reminders can only be answered in AoE. Shared channels always use this mode.

**To answer in a personal DM** with version 0.7.0 or later, enable adaptive delivery, set a `D…` conversation ID, and allow only your own Slack member ID. In [Slack Apps](https://api.slack.com/apps), select your app, enable **Interactivity & Shortcuts → Interactivity** and save. The DM manifest already enables it for new apps. [Socket Mode](https://docs.slack.dev/apis/events-api/using-socket-mode/) carries button clicks without a public Request URL.

Add these lines to the same plugin settings table.

```toml
native_replies = true
native_replies_port = 8080  # AoE's local HTTP port
```

In version 0.9.0, the Slack notification preview for eligible forms starts with the questions and numbered choices. Previews may be shortened by your device. Open the DM to read each full question and its option descriptions. Use the controls or reply **in that card’s thread**. Earlier reminders keep their original controls. You can still answer on the website. Once AoE resolves a request, another click cannot approve a later one.

| What the card asks | How to respond |
| --- | --- |
| One-time tool permission | Choose **Allow once** and confirm, or **Deny**. To type instead, send `allow` followed by the six characters on the card, or send `deny`. The full command appears as preformatted code that preserves line breaks, with other arguments listed outside it. |
| A list of answers | Select a button or use the command printed on the card, such as `pick 2`. |
| One choice or yes/no question | Choose a button to answer immediately. |
| Several choices or a question allowing multiple selections | Choose answers in each menu, then press **Submit answers** once. You can change your picks before submitting. |
| Text, custom answers or a mix of field types | Reply in the thread with one line per field. Use `1: 2` for the second option in field 1, `1: 1,3` for multiple selections, or `2: my comment` for a text field. Include all your answers in that reply. Menu selections are separate from typed replies. |

A reply in a card thread resolves only that request. Continue ordinary chat in the session’s conversation thread. Cards expire after 24 hours and can be evicted earlier when storage fills. If the result is uncertain, check the dashboard before acting again.

**Privacy and permissions** — Enabling this sends supported request details, including tool arguments and question options, to Slack. Form questions and choices may appear on your lock screen if notification previews are enabled. Tool commands stay out of the preview. Treat the DM as a place where you can authorize work on the machine. Slack retention policies apply. Only enable this for workloads you can share there. The worker reads the local daemon’s private `serve.token` and submits decisions to AoE over loopback. Configure the port only for a trusted AoE daemon. Use the dashboard for persistent permissions and requests marked dashboard-only. Incomplete, oversized or potentially sensitive previews can trigger this fallback. Pattern checks can miss secrets or flag harmless text.

The worker checks about every five seconds while configured. It records native reminder IDs before posting to avoid repeats after a restart. Delivery is best effort. A failed post can lose a reminder. Old requests from before a destination change and requests older than twice the blocking timeout or one hour, whichever is longer, are skipped.

### File requests

Version 0.8.0 reads Remote Dev Desktop file requests made by agents. The worker polls `GET /control/events` on the desktop's private socket at `$XDG_RUNTIME_DIR/remote-dev-desktop/files.sock` (or `/run/user/<uid>/remote-dev-desktop/files.sock`) every ten seconds. It uses a two-second timeout, a 256 KiB response limit, and only a socket owned by the worker's account. It never writes to the gateway. Without a desktop, the poll returns nothing and the plugin carries on.

- **Completion.** When the user completes an upload or download request, the requesting session gets one fixed message. The message contains only the transfer ID and asks the agent to call `file_request_status`. This works without Slack. The worker records the ID before sending, so a restart or failed send never repeats it. Requests already completed when 0.8.0 first runs are not announced.
- **Slack reminder.** With adaptive delivery on and a private DM with one allowed user, an active request gets one reminder. Timing follows the rules for blocking native requests: immediately when Leaving, otherwise after the wait or blocking timeout. Before posting, the worker checks again that the request is still active and that its session is live. The reminder contains generic text and a `https://<dashboard_url>/desktop?transfer=<id>` link. For sensitive requests it also omits the session label. It never includes file names, titles or paths. Shared channels get no file reminders. A destination change skips requests created before it.

Dedup state lives in `transfers.v1` and holds at most 200 IDs per list. IDs are removed after the gateway stops listing them. Questions and native reminders keep their existing timing.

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

If the worker has not seen the session list or call its MCP tools, a DM prompt can include a one-use local command as a fallback. It accepts the answer on standard input. The worker checks the same thread and session before posting. The key works for one reply, expires in an hour or on worker restart, and appears in the session prompt. Keep the command private. The agent still needs to use a tool or run the command to answer. Receiving a delivery confirmation only means that AoE accepted the message.

Terminal-only sessions receive no tools. The connector requires a Unix host and cannot serve sandboxed agents. Claude Code in a sandbox depends on [AoE's native MCP routing](https://github.com/agent-of-empires/agent-of-empires/blob/v1.28.0/docs/plugin-api.md#serving-mcp-servers-api_version--26).

## Permissions and privacy

| AoE capability | What the plugin uses it for |
| --- | --- |
| `runtime.worker` | Run the worker and store thread associations and recent event IDs |
| `mcp.serve` | Expose tools through AoE's per-session MCP endpoint |
| `mcp.rewrite` | Add the connector on supported host launches. This grant gives the hook visibility into the other MCP definitions passed by AoE. |
| `net` | Connect to Slack's Web API and Socket Mode gateway and, for native replies, the local AoE HTTP API |
| `session.read` | Look up session names and tools and remove associations when a session is archived, trashed, or deleted |
| `session.message` | Deliver replies. AoE grants access to any session, and the plugin restricts delivery to the session associated with the Slack thread. |

The DM manifest subscribes to direct messages sent to the app. The channel manifest subscribes to messages in public and private channels the bot has joined. The worker filters these events by workspace, channel, thread, and allowed user. It ignores bot messages, edits, deletes, and unrelated chatter. The optional dashboard wait reads local event metadata as described above. Anyone who can read the channel can see the questions, session labels, and follow-ups.

**Treat allowed users as trusted operators.** Their replies enter the agent session as messages and can trigger work with that session's permissions. AoE plugins run under the daemon's OS account. Review the code before installing.

## Delivery limits

- Selected DM conversations survive worker restarts and have no inactivity timeout. The worker keeps up to 150 of the most recently opened conversations within a 60,000-byte budget in `dm.v1`. Each link records IDs and timestamps. Archiving, trashing or deleting a session removes its links. A missing link never redirects to another session.
- Threads started by an agent's independent question survive worker restarts. By default they expire after 24 hours. The oldest can expire sooner if the count or storage limit is reached. Changing the workspace or channel prevents replies to old threads through the new route.
- Restart already-running stdio sessions after a worker or daemon restart to reconnect their tools. Incoming replies can still reach the original sessions while the connector is disconnected.
- Delivery is best effort. Socket Mode retries are deduplicated within a bounded history. A reply may be lost during an outage or if AoE rejects delivery. Check the session before retrying an important instruction.

## Development

Run `npm test` with Node.js 22.15 or later. Tests use a local WebSocket server, simulated Slack responses, and in-memory AoE messages. They require no Slack credentials.

The shared routing logic is in [src/core.mjs](src/core.mjs), the Slack adapter is in [src/slack](src/slack), and the worker is in [src/worker.mjs](src/worker.mjs).

## License

[Apache License 2.0](LICENSE)
