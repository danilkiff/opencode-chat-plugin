import assert from "node:assert/strict"
import { readFile, stat, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { test } from "bun:test"
import { Journal, JournalStore, messageIDFor, type EventInput } from "../src/journal.ts"
import { temporaryDirectory } from "./fixture.ts"

const input: EventInput = {
  id: "evt-1",
  from: "ses_sender",
  to: "ses_target",
  type: "message",
  body: "hello",
  reply_to: null,
}

test("journal persists the exact event and delivery receipt across reopen", async () => {
  const root = await temporaryDirectory()
  const path = join(root, "events.jsonl")
  const journal = new Journal(path, () => new Date("2026-01-02T03:04:05.000Z"))
  assert.deepEqual(await journal.appendEvent(input), {
    event: { record: "event", ...input, created_at: "2026-01-02T03:04:05.000Z" },
    created: true,
  })
  assert.equal((await journal.appendEvent(input)).created, false)
  await journal.appendReceipt(input.id)

  const records = (await readFile(path, "utf8")).trim().split("\n").map((line) => JSON.parse(line))
  assert.deepEqual(records, [
    { record: "event", ...input, created_at: "2026-01-02T03:04:05.000Z" },
    {
      record: "receipt",
      event_id: input.id,
      message_id: messageIDFor(input.id),
      delivered_at: "2026-01-02T03:04:05.000Z",
    },
  ])
  const snapshot = await new Journal(path).read()
  assert.equal(snapshot.events.length, 1)
  assert.equal(snapshot.receipts.get(input.id)?.message_id, messageIDFor(input.id))
  assert.equal((await stat(path)).mode & 0o777, 0o600)
})

test("event IDs cannot be reused with different content", async () => {
  const journal = new Journal(join(await temporaryDirectory(), "events.jsonl"))
  await journal.appendEvent(input)
  await assert.rejects(journal.appendEvent({ ...input, body: "changed" }), /already exists with different content/)
  assert.equal((await journal.read()).events[0].body, "hello")
})

test("concurrent identical appends create one event", async () => {
  const journal = new Journal(join(await temporaryDirectory(), "events.jsonl"))
  const results = await Promise.all(Array.from({ length: 20 }, () => journal.appendEvent(input)))
  assert.equal(results.filter((result) => result.created).length, 1)
  assert.equal((await journal.read()).events.length, 1)
})

test("corrupt or inconsistent journals fail loudly", async () => {
  const root = await temporaryDirectory()
  const path = join(root, "events.jsonl")
  await writeFile(path, "not-json\n")
  await assert.rejects(new Journal(path).read(), /events\.jsonl:1 is not valid JSON/)
  await writeFile(path, `${JSON.stringify({ record: "receipt", event_id: "missing", message_id: messageIDFor("missing"), delivered_at: new Date().toISOString() })}\n`)
  await assert.rejects(new Journal(path).read(), /receipt for unknown event missing/)
})

test("project journals are isolated", async () => {
  const store = new JournalStore(await temporaryDirectory())
  await store.forProject("project-a").appendEvent(input)
  await store.forProject("project/b").appendEvent({ ...input, id: "evt-2" })
  assert.equal((await store.forProject("project-a").read()).events[0].id, "evt-1")
  assert.equal((await store.forProject("project/b").read()).events[0].id, "evt-2")
  assert.equal(store.forProject("project-a"), store.forProject("project-a"))
})
