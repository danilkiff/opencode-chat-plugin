# OpenCode Chat Plugin

Messaging between agent sessions in one OpenCode project.

## Install

Clone the plugin outside your working project and get its absolute path.

```sh
git clone https://github.com/danilkiff/opencode-chat-plugin.git
cd opencode-chat-plugin
pwd
```

Add that path to the `plugins` array in your working project's `opencode.json`.

```json
{
  "plugins": ["/absolute/path/to/opencode-chat-plugin"]
}
```

Restart OpenCode. The official OpenCode 2.4.5 CLI loads the TypeScript directly.
No separate Bun installation or dependency install is needed to use the plugin.

Open two sessions in the same project and name one `Reviewer`. In the other, ask
“Find Reviewer, send it ping and ask it to reply pong once.” Approve tool calls
if prompted. Use trusted sessions, since incoming messages can start model turns.

## Tools

- `agent_list` — list recent unarchived peers in this project by ID and title (first OpenCode page).
- `agent_send` — send `body` to a session ID in `to`. Use a fresh `event_id` per project
  and reuse it only for identical retries. Optional `reply_to` is a reference supplied
  by the sender. The plugin checks its format only.
- `agent_read` — read incoming chat messages in the active OpenCode context, oldest
  first. Pass `next` as `after` for the next page. If compaction removes the cursor,
  start again without `after`.

## Delivery

OpenCode owns the queue and history. `admitted` means OpenCode accepted the message.
It can still be waiting for the recipient's current turn to finish. It appears in
`agent_read` once it enters the context. After compaction, older messages remain
in OpenCode's session history.

If sending fails, retry with the same arguments. OpenCode deduplicates by message
ID. The plugin rejects a returned payload that differs from the original request.
Successful retries also return `admitted`. Self and cross-project sends are rejected.

Upgrading from the JSONL version leaves old journals untouched. The plugin no
longer reads them or replays unsent events. Check pending work before upgrading.

## Checks

Tested with Bun 1.4.5 and OpenCode 2.4.5. Integration tests use a local scripted
model with real OpenCode sessions. No provider key is needed.

```sh
bun install --frozen-lockfile
bun run lint
bun run typecheck
bun run coverage
bun run test:integration
```

`bun run coverage` runs unit tests, prints a text report, writes lcov to `.coverage/`
and enforces the thresholds in `bunfig.toml`.
