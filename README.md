# OpenCode Chat Plugin

Messaging between agent sessions in one OpenCode project.

## Tools

- `agent_send` — send an event to another session in the same project.
- `agent_read` — read the current session inbox.

The append-only JSONL journal is authoritative. Events have stable IDs, so retries are
idempotent. Pending events replay at startup without polling. Cross-project sends are
rejected. No runtime dependencies.

`admitted` (and `already_admitted`, `admitted: true` in `agent_read`) means OpenCode
accepted the synthetic message into the target inbox, not that the model processed it.

On HTTP 409 the plugin verifies the existing message (ID, text, sender, recipient and
event metadata) before recording a receipt; otherwise the event stays pending and the
call fails.

Journal records are newline-terminated. A torn trailing record is ignored and truncated
on the next append; corruption in a completed record fails loudly.

## Limits

- One OpenCode process per `dataRoot`: no cross-process locking.
- Each append and read parses the full journal; intended for small journals.
- No agent-to-agent E2E test: `test:integration` checks the transport against a real
  OpenCode server, not a model turn.

## Checks

Tested with Bun 1.4.5 and OpenCode 2.4.5.

```sh
bun install --frozen-lockfile
bun run lint
bun run typecheck
bun run coverage
bun run test:integration
```

`bun run coverage` runs unit tests, prints a text report, writes lcov to `.coverage/`
and enforces the thresholds in `bunfig.toml`.
