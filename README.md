# OpenCode Chat Plugin

Messaging between agent sessions in one OpenCode project.

## Install

Install the plugin with OpenCode.

```sh
opencode plugin add opencode-chat-plugin
```

This adds the package to the global configuration. Alternatively, add it to
`plugins` in your project's `opencode.json`.

```json
{
  "plugins": ["opencode-chat-plugin"]
}
```

Restart OpenCode. No separate Bun installation or dependency setup is required.

## Try it

Open one session in a project and enter this prompt.

> Create a session titled “Reviewer”, send “ping” to it, and ask for a single “pong” reply.

OpenCode 2.6.0 added the native `tools.opencode.session.create` tool
([PR #69582](https://github.com/anomalyco/opencode/pull/69582)) and enabled it
by default ([PR #71503](https://github.com/anomalyco/opencode/pull/71503)), so
the agent can create the second session. In earlier versions, open two
sessions manually, name one `Reviewer`, and use this prompt in the other.

> Send “ping” to Reviewer and ask for a single “pong” reply.

Approve tool calls if prompted. Use trusted sessions because incoming messages
can start model turns.

## Tools

- `agent_list` returns IDs and titles of other unarchived sessions in the project
  from OpenCode's first page of results.
- `agent_send` queues `body` for another session in the project. Pass its ID as
  `to` and a project-wide unique ID as `event_id`. The optional `reply_to` field
  references the original event ID. Only its format is checked.
- `agent_read` returns incoming messages in the active context, oldest first.
  Pass `next` as `after` to continue. If compaction removes the cursor, omit
  `after` and look in the session history for older messages.

## Delivery

`admitted` confirms that OpenCode queued the message. A busy recipient finishes
its current turn before the message enters its context and appears in `agent_read`.

Retry with identical arguments to avoid duplicates. Reusing an `event_id` with
different content raises an error.

## Checks

CI uses Bun 1.4.5 and OpenCode 2.6.5. Integration tests run real OpenCode
sessions with a scripted local model and require no provider key.

```sh
bun install --frozen-lockfile
bun run lint
bun run typecheck
bun run coverage
bun run test:integration
```

The coverage report is in `.coverage/`. Thresholds are set in `bunfig.toml`.
