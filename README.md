# OpenCode Chat Plugin

A small OpenCode plugin for messages between agent sessions in the same project.

## Purpose

The plugin gives agents two tools:

- `agent_send` sends an event to another session.
- `agent_read` reads the current session inbox.

An append-only JSONL journal is the authoritative record. OpenCode supplies the runtime and delivers events as synthetic messages.

Each event has a stable ID. A retry with the same ID does not create a second message. The plugin replays pending events at startup. It does not use a polling loop.

Cross-project access is disabled. The plugin has no runtime dependencies.

## Checks

The project is tested with Bun 1.4.5 and OpenCode 2.4.5.

```sh
bun install --frozen-lockfile
bun run typecheck
bun run test
bun run test:integration
```

The integration test uses two real OpenCode sessions.
