# How AoE Channels routes a Slack conversation

The plugin runs as a child of the AoE daemon. One worker serves all eligible sessions on the workstation. Slack Socket Mode carries events over an outbound WebSocket. The worker sends messages through Slack's Web API. The desktop is optional and supplies presence information for adaptive delivery.

## Two threads, one session

A Slack thread identifies a topic. An AoE session owns the conversation history, tools, working directories and permissions. Picking the same session twice gives the user two ways to talk to the same agent. **Decisions and edits in either thread can affect the other.** Create separate AoE sessions when the tasks require separate agent context.

```mermaid
sequenceDiagram
    participant U as Slack DM
    participant W as Channels worker
    participant H as AoE daemon
    participant S as Selected session
    U->>W: search api
    W->>H: sessions.list
    H-->>W: IDs, titles, agents and status
    W-->>U: Numbered results
    U->>W: Pick the same session twice
    W->>H: Verify session and save each thread link
    W-->>U: Thread A and thread B
    U->>W: Reply in A
    W->>H: sessions.message.send with reference A
    H->>S: Deliver or queue
    S->>W: ask with reference A
    W-->>U: Clarification in A
    U->>W: Reply in B
    W->>H: sessions.message.send with reference B
    H->>S: Same session and context
    S->>W: reply with reference B
    W-->>U: Answer in B
```

1. The [Slack adapter](src/slack/adapter.mjs) checks workspace, destination, recipient allowlist and message type. It ignores edits, bots and other destinations. Authorized input also updates the global Slack activity time.
2. The [picker](src/picker.mjs) handles commands only in a configured bot DM. Each list holds a snapshot of session IDs for 15 minutes in memory. Numbered choices use that snapshot and recheck the selected ID with AoE. A worker restart clears menus. Send `sessions` again to refresh.
3. Each successful selection creates a new top-level Slack message. The [store](src/store.mjs) links its root timestamp, workspace, destination and member to one exact AoE session ID and a generated `question_id`. The reference contains no routing information itself. Renaming a session or reordering the results cannot change the destination.
4. The [worker](src/worker.mjs) passes the message and its thread reference to the chosen session. The delivery receipt means AoE accepted the input. A busy session may queue it. Separate Slack threads share that queue.
5. The agent must explicitly send the answer with `reply` or ask a follow-up with `ask` and the supplied `question_id`. The [core](src/core.mjs) checks session ownership and routing before posting. A follow-up goes to the referenced thread even if a newer thread exists. An independent `ask` without the ID follows the notification policy and can start another thread. Browser transcripts are never mirrored.

## How a description becomes a list

The [search module](src/session-search.mjs) ranks eligible sessions from AoE. Direct matches stay local. With `session_search_agent = "claude"`, a descriptive query with no direct hit can start one short-lived Claude Haiku process. The worker passes a JSON document on standard input, with the query and up to 50 numbered titles, tool names and statuses. It keeps the mapping to AoE IDs in memory. It passes only `HOME`, `PATH` and `LANG` as environment variables and disables tools, MCP, slash commands and session persistence. The CLI uses the daemon account's Claude credentials.

The worker accepts only a list of in-range numbers, removes duplicates and shows up to ten results. It constructs the displayed rows from fresh AoE data. It never prints model prose. A failed, invalid or timed-out response triggers local fuzzy matching. A valid empty list means no suggestions. Use `all` when the title gives too little context.

Only one ranking request runs at a time. It runs outside the DM queue so existing thread replies can continue. A new list or search supersedes the user's earlier search. While the new search is pending, a bare number cannot select from the previous list. A reply under a specific unexpired menu still uses that menu. The picker rechecks the destination and user before posting. Only a user's explicit pick can bind a thread.

## Process and trust boundaries

AoE supplies the caller's session identity through native MCP for Claude Code or the session's [stdio connector](CONNECTOR.md). The worker uses AoE's session API and plugin storage. It can message any session under its grants, so treat every allowed Slack member as a trusted operator. A DM should have one allowed human. The agent inherits its existing permissions.

When the worker has no evidence that a session has used its MCP tools, it can include a fallback [reply command](bin/dm-reply.mjs) in the delivered prompt. The command receives the answer on standard input. The [local listener](src/dm-return.mjs) runs inside the worker, accepts only a one-use key and message over a private Unix socket, and supplies the original session and thread to the usual reply checks. The command is sensitive because the key is in the agent's prompt. It expires in one hour or earlier on use, revocation, eviction or worker shutdown. No Slack credentials are included.

| State | Location | Lifetime |
| --- | --- | --- |
| DM conversation links | `dm.v1` in plugin storage | Up to 150 most recently opened links and 60,000 bytes. No inactivity timeout. |
| Agent-initiated question links and recent event IDs | `state.v1` | Questions default to 24 hours. Count and byte limits can evict older entries. |
| Questions waiting for a dashboard reply | `pending.v1` | Includes question text until delivery, cancellation, expiry or failure. |
| Slack activity and native reminders | `activity.v1` and `native.v1` | Route-specific activity timestamps and bounded reminder metadata. |
| Native DM cards | `native-cards.v1` | Up to 40 entries and 60,000 bytes. Each binding lasts at most 24 hours. Only routing data, request identifiers, a fingerprint, timestamps and processing state are stored. |
| Desktop presence | `channels.json` | Written by the desktop. The worker treats reports older than 35 seconds as unknown. |
| Slack availability | `slack-status.json` | Written by the worker. The desktop checks ownership, permissions, age and worker liveness. |

The two JSON files live in `~/.local/state/remote-dev-desktop/`. The plugin reads the local AoE event database for dashboard activity and native prompts when configured. It uses event metadata for these checks. By default native approvals and form choices are answered in AoE.

### Private DM decisions

With [native replies](README.md#native-questions-and-approvals) enabled, the worker can act on an existing AoE request without an agent tool call. The [delivery policy](src/adaptive.mjs) first decides when to notify. Only an eligible personal DM gets an interactive [card](src/slack/native-card.mjs). The worker reads the pending request from the local event database and associates the Slack root message with that exact request.

For forms, the [notification text](https://docs.slack.dev/reference/methods/chat.postMessage/) includes the questions and choices. Each choice menu uses the card key and field index. Socket Mode acknowledges individual menu changes without storing them. When the user presses **Submit answers**, the worker validates the [Slack interaction state](https://docs.slack.dev/reference/interaction-payloads/block_actions-payload/) against the original form. It maps option numbers through the same parser used for typed replies. Missing or invalid choices leave the card open.

The [reply controller](src/native-replies.mjs) checks the workspace, destination, member, original message and current pending request before submitting a decision. The [local client](src/native-api.mjs) uses the daemon’s private `serve.token` and calls the session’s approval or elicitation endpoint on `127.0.0.1`. The daemon owns the final decision and consumes the single-use request ID. The worker records an in-progress decision in durable storage before making the HTTP request. A timeout leaves the card closed to retries. A definitive validation error allows a correction in the same thread. No inbound Slack webhook, shell input or simulated keypress is involved.

Archiving, trashing or deleting a session drops its links. Snoozed sessions are hidden from the picker. If a link is missing, open a new thread. No thread is reassigned to a different session. Delivery is best effort. A network failure after a Slack write may leave the outcome unknown, so check the thread before repeating a request.

## Automatic Slack forwarding

The desktop sets `autoLeave: true` in `channels.json` to enable the transition. With a fresh online report and prior input, the [adaptive delivery policy](src/adaptive.mjs) counts from the later of the desktop input and AoE dashboard prompt. Once the configured web window expires, the next poll rechecks held questions and pending native requests for answers. Already answered items stay quiet. New questions are immediately eligible for Slack until fresh web input. The stored mode remains Auto. Older desktops and missing input history retain the existing wait rules.

While connected, the [status writer](src/status.mjs) can include `auto` with `webWindowMs`, `slackWindowMs`, `nativeWebAt` and `slackAt`. The desktop combines these with its own activity to render the countdown. A more recent Slack message inside the Slack window can make delivery immediate before the countdown expires. The worker makes each delivery decision independently of browser timers.

## File request events

[src/transfers.mjs](src/transfers.mjs) runs its own ten-second loop, separate from the adaptive tick, so completion prompts keep working while Slack is down. The production entrypoint injects the Unix socket reader. Tests inject fakes, and without a reader the loop never starts. Each poll validates the event list (32-hex IDs, known kinds and statuses) and drops anything else. Completion and reminder IDs are written to `transfers.v1` before the session message or Slack post, so each happens at most once. The reminder path calls the existing adaptive policy and `blockingDueAt`, then reads the events and the session list again just before posting. It never changes the state of questions or native reminders.

See [setup and operation](README.md) and the [desktop architecture](https://github.com/wu-sheng/remote-dev-desktop/blob/main/docs/architecture.md#aoe-channels-optional).
