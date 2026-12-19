# Conventions for agents

## Product philosophy

This plugin provides minimal, reliable messaging between OpenCode sessions within the same project.

## Design principles

- Use native OpenCode capabilities and existing tools whenever possible.
- Keep installation free of additional runtime prerequisites.
- Minimize the number of model-facing tools.
- Prefer deleting code over introducing abstractions.
- Keep configuration optional.
- Require a concrete user need that justifies the maintenance cost of each feature.
- Preserve delivery guarantees explicitly promised by the plugin.
- Avoid speculative optimizations.
- When in doubt, leave it out.

## Non-goals

- Agent orchestration.
- Task management.
- Agent lifecycle management.
- Role management.
- Workflow engines.
- Distributed messaging infrastructure.
- File locking and resource coordination.
- Custom user interfaces.

## Workflow

- Run the checks listed in README before finishing.
- Use one-line semantic commit messages.
- Explain non-obvious intent in comments and docs. Avoid repeating the code or README.
