# Conventions for agents

## Product philosophy

This plugin provides minimal, reliable messaging between OpenCode sessions within the same project.

## Design principles

- Prefer native OpenCode capabilities.
- Keep installation free of additional runtime prerequisites.
- Minimize the number of model-facing tools.
- Prefer deleting code over introducing abstractions.
- Keep configuration optional.
- Require a concrete use case for every new feature.
- Preserve delivery guarantees explicitly promised by the plugin.
- Avoid speculative optimizations.

## Non-goals

- Agent orchestration.
- Task management.
- Agent lifecycle management.
- Role management.
- Workflow engines.
- Distributed messaging infrastructure.
- File locking and resource coordination.
- Custom user interfaces.

## Before adding a feature

1. Can OpenCode already do this?
2. Can an existing tool solve this?
3. Is there a demonstrated user need?
4. Can we solve it with less code?
5. What maintenance cost does it introduce?

When in doubt, leave it out.

## Workflow

- Run the checks listed in README before finishing.
- Commits: semantic, one line.
- Comments and docs explain non-obvious intent only; do not restate code or README.
