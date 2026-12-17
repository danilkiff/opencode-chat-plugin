import assert from "node:assert/strict"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { test } from "bun:test"
import type { ExistingMessage, SessionApi, SessionInfo, SyntheticInput } from "../src/api.ts"
import { JournalStore, messageIDFor } from "../src/journal.ts"
import { Messenger, type SendInput } from "../src/messenger.ts"
import { temporaryDirectory } from "./fixture.ts"

const sessions = new Map<string, SessionInfo>([
  ["ses_sender", { id: "ses_sender", projectID: "project-a", title: " Sender " }],
  ["ses_target", { id: "ses_target", projectID: "project-a" }],
  ["ses_other", { id: "ses_other", projectID: "project-b" }],
])

async function harness() {
  const root = await temporaryDirectory()
  const sent: SyntheticInput[] = []
  const api: SessionApi = {
    async get({ sessionID }) {
      const session = sessions.get(sessionID)
      if (!session) throw new Error(`unknown session ${sessionID}`)
      return session
    },
    async context({ sessionID }) {
      return sent
        .filter((message) => message.sessionID === sessionID)
        .map((message) => ({
          id: message.id,
          type: "synthetic",
          text: message.text,
          metadata: message.metadata,
        }))
    },
    async synthetic(input) {
      sent.push(input)
      return syntheticItem(input)
    },
  }
  return { root, sent, api, messenger: new Messenger(new JournalStore(root), api) }
}

function syntheticItem(input: SyntheticInput): ExistingMessage {
  return {
    id: input.id,
    sessionID: input.sessionID,
    type: "synthetic",
    payload: { text: input.text, description: input.description, metadata: input.metadata },
  }
}

const input: SendInput = { event_id: "evt-1", to: "ses_target", body: "hello" }

test("send journals and delivers one scoped message; read exposes only the recipient inbox", async () => {
  const { messenger, root, sent } = await harness()
  assert.deepEqual(await messenger.send("ses_sender", input), {
    event_id: "evt-1",
    message_id: messageIDFor("evt-1"),
    status: "admitted",
  })
  assert.deepEqual(sent, [{
    sessionID: "ses_target",
    id: messageIDFor("evt-1"),
    text: "[agent-message from ses_sender event evt-1]\nhello",
    description: "Message from Sender",
    metadata: { from: "ses_sender", to: "ses_target", event_id: "evt-1", type: "message", reply_to: null },
    delivery: "queue",
  }])
  const snapshot = await new JournalStore(root).forProject("project-a").read()
  assert.deepEqual(snapshot.events[0], {
    record: "event",
    id: "evt-1",
    from: "ses_sender",
    to: "ses_target",
    type: "message",
    body: "hello",
    reply_to: null,
    created_at: snapshot.events[0].created_at,
  })
  assert.equal((await messenger.read("ses_sender")).events.length, 0)
  const inbox = await messenger.read("ses_target")
  assert.equal(inbox.events[0].admitted, true)
  assert.equal(inbox.events[0].message_id, messageIDFor("evt-1"))

  await messenger.send("ses_target", { event_id: "evt-reply", to: "ses_sender", body: "reply", reply_to: "evt-1" })
  const reply = (await messenger.read("ses_sender")).events[0]
  assert.equal(reply.reply_to, "evt-1")
  await assert.rejects(messenger.send("ses_sender", { event_id: "evt-bad", to: "ses_target", body: "bad", reply_to: "missing" }), /unknown reply_to/)
})

test("sequential and concurrent retries are idempotent; changed content is rejected", async () => {
  const { messenger, sent } = await harness()
  await messenger.send("ses_sender", input)
  assert.equal((await messenger.send("ses_sender", input)).status, "already_admitted")
  assert.equal(sent.length, 1)
  await assert.rejects(messenger.send("ses_sender", { ...input, body: "changed" }), /different content/)
  assert.equal(sent.length, 1)

  const concurrent = Array.from({ length: 10 }, () => messenger.send("ses_sender", { ...input, event_id: "evt-concurrent" }))
  await Promise.all(concurrent)
  assert.equal(sent.filter((message) => message.metadata.event_id === "evt-concurrent").length, 1)
})

test("self and cross-project sends are refused before journaling or delivery", async () => {
  const { messenger, root, sent } = await harness()
  await assert.rejects(messenger.send("ses_sender", { ...input, to: "ses_sender" }), /current session/)
  await assert.rejects(messenger.send("ses_sender", { ...input, to: "ses_other" }), /cross-project delivery is disabled/)
  assert.equal(sent.length, 0)
  assert.equal((await new JournalStore(root).forProject("project-a").read()).events.length, 0)
})

test("a transport failure leaves a pending event that an identical retry can deliver", async () => {
  const { messenger, api, root, sent } = await harness()
  api.synthetic = async () => { throw new Error("offline") }
  await assert.rejects(messenger.send("ses_sender", input), /offline/)
  assert.equal((await new JournalStore(root).forProject("project-a").read()).receipts.size, 0)
  api.synthetic = async (message) => { sent.push(message); return syntheticItem(message) }
  await messenger.send("ses_sender", input)
  assert.equal(sent.length, 1)
  assert.equal((await new JournalStore(root).forProject("project-a").read()).receipts.size, 1)
})

test("a 409 is treated as success only when the existing OpenCode message matches exactly", async () => {
  const { messenger, api, sent, root } = await harness()
  await messenger.send("ses_sender", input)
  assert.equal(sent.length, 1)
  assert.equal((await new JournalStore(root).forProject("project-a").read()).receipts.size, 1)

  const duplicate = sent[0]
  const base = syntheticItem(duplicate)
  const mismatches: ExistingMessage[] = [
    { ...base, id: messageIDFor("evt-other") },
    { ...base, type: "user" },
    { ...base, sessionID: "ses_other" },
    { ...base, payload: { ...base.payload, text: "different body" } },
    { ...base, payload: { ...base.payload, metadata: { ...duplicate.metadata, event_id: "evt-other" } } },
    { ...base, payload: { ...base.payload, metadata: { ...duplicate.metadata, from: "ses_other" } } },
    { ...base, payload: { ...base.payload, metadata: { ...duplicate.metadata, to: "ses_other" } } },
  ]
  api.synthetic = async () => { throw Object.assign(new Error("conflict"), { status: 409 }) }
  for (const mismatch of mismatches) {
    api.context = async () => [mismatch]
    const isolatedRoot = await temporaryDirectory()
    const store = new JournalStore(isolatedRoot)
    const isolated = new Messenger(store, api)
    await assert.rejects(isolated.send("ses_sender", input), /the event remains pending/)
    const snapshot = await store.forProject("project-a").read()
    assert.equal(snapshot.events.length, 1)
    assert.equal(snapshot.receipts.size, 0)
  }

  api.synthetic = async () => { throw Object.assign(new Error("conflict"), { status: 409 }) }
  api.context = async () => []
  const isolated = new Messenger(new JournalStore(await temporaryDirectory()), api)
  await assert.rejects(isolated.send("ses_sender", input), /no message .* exists in the target session/)
})

test("a mismatched synthetic response is not recorded as admitted", async () => {
  const { messenger, api } = await harness()
  api.synthetic = async (message) => {
    const item = syntheticItem(message)
    return { ...item, payload: { ...item.payload, metadata: { ...message.metadata, from: "ses_other" } } }
  }
  await assert.rejects(messenger.send("ses_sender", input), /does not match; the event remains pending/)
  const inbox = await messenger.read("ses_target")
  assert.equal(inbox.events.length, 1)
  assert.equal(inbox.events[0].admitted, false)
  assert.equal(inbox.events[0].message_id, null)
})

test("deterministic transport IDs recover when the first receipt was lost", async () => {
  const { messenger, api, root, sent } = await harness()
  await messenger.send("ses_sender", input)
  const source = join(root, "project-a.jsonl")
  const firstLine = (await readFile(source, "utf8")).split("\n")[0]
  const recoveredRoot = join(root, "after-crash")
  await mkdir(recoveredRoot)
  await writeFile(join(recoveredRoot, "project-a.jsonl"), `${firstLine}\n`)
  const recoveredStore = new JournalStore(recoveredRoot)
  const recoveredJournal = recoveredStore.forProject("project-a")
  api.synthetic = async () => { throw Object.assign(new Error("duplicate"), { status: 409 }) }
  const restarted = new Messenger(recoveredStore, api)
  assert.equal((await restarted.send("ses_sender", input)).status, "admitted")
  assert.equal(sent.length, 1)
  assert.equal((await recoveredJournal.read()).receipts.size, 1)
})

test("restart recovery replays pending events once without polling", async () => {
  const { api, root, sent } = await harness()
  const store = new JournalStore(root)
  await store.forProject("project-a").appendEvent({
    id: "evt-pending",
    from: "ses_sender",
    to: "ses_target",
    type: "message",
    body: "recover me",
    reply_to: null,
  })
  const restarted = new Messenger(store, api)
  assert.deepEqual(await restarted.recover("project-a"), { admitted: ["evt-pending"], failed: [] })
  assert.deepEqual(await restarted.recover("project-a"), { admitted: [], failed: [] })
  assert.equal(sent.length, 1)
})

test("recovery reports failed deliveries and keeps events pending", async () => {
  const { api, root } = await harness()
  const store = new JournalStore(root)
  await store.forProject("project-a").appendEvent({
    id: "evt-fail",
    from: "ses_sender",
    to: "ses_target",
    type: "message",
    body: "fail me",
    reply_to: null,
  })
  api.synthetic = async () => { throw new Error("offline") }
  const restarted = new Messenger(store, api)
  assert.deepEqual(await restarted.recover("project-a"), {
    admitted: [],
    failed: [{ event_id: "evt-fail", error: "offline" }],
  })
  assert.equal((await store.forProject("project-a").read()).receipts.size, 0)
})

test("inbox pagination is stable and rejects another session's cursor", async () => {
  const { messenger } = await harness()
  for (const id of ["evt-1", "evt-2", "evt-3"]) await messenger.send("ses_sender", { ...input, event_id: id })
  const first = await messenger.read("ses_target", { limit: 2 })
  assert.deepEqual(first.events.map((event) => event.id), ["evt-1", "evt-2"])
  assert.equal(first.next, "evt-2")
  const second = await messenger.read("ses_target", { after: first.next, limit: 2 })
  assert.deepEqual(second.events.map((event) => event.id), ["evt-3"])
  assert.equal(second.next, null)
  await assert.rejects(messenger.read("ses_sender", { after: "evt-1" }), /not in this session's inbox/)
})
