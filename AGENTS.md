# Conventions for agents

## Implementation constraints

- `src/api.ts` is the contract with the OpenCode plugin host (`ctx.session`: `get`,
  `context`, `synthetic`, `hook`). Do not assume other host methods.
- Never touch journal files directly: use `Journal` / `JournalStore`. All reads and
  appends go through `serialize` per path; completed records are validated strictly,
  torn tails are handled in `journal.ts`.
- Idempotency and conflict recovery are coupled: `messageIDFor(event_id)`, `metadata`
  (`from`, `to`, `event_id`, `type`, `reply_to`), `matchesExisting` and the 409 flow in
  `performDelivery` must change together. On mismatch the event stays pending without a
  receipt.
- Status vocabulary is `admitted` / `already_admitted` (`admitted` in `agent_read`).
- OpenCode returns the existing item on a same-ID, same-session synthetic retry; 409
  means a conflicting session, type or record. `test:integration` exercises these REST
  endpoints (`/synthetic`, `/message`, `/inbox`); mocks belong in `test/`.

## Workflow

- Run the checks listed in README before finishing.
- Commits: semantic, one line.
- Comments and docs explain non-obvious intent only; do not restate code or README.
