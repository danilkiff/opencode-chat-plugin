import assert from "node:assert/strict"
import { test } from "bun:test"
import type { ExistingMessage, SessionApi, SessionInfo, SyntheticInput } from "../src/api.ts"
import { Messenger, messageIDFor, type SendInput } from "../src/messenger.ts"

const sessions = new Map<string, SessionInfo>([
  ["ses_sender", { id: "ses_sender", projectID: "project-a", title: " Sender " }],
  ["ses_target", { id: "ses_target", projectID: "project-a" }],
  ["ses_other", { id: "ses_other", projectID: "project-b" }],
])

function harness() {
  const sent: SyntheticInput[] = []
  const messages: ExistingMessage[] = []
  const api: SessionApi = {
    async get({ sessionID }) {
      const session = sessions.get(sessionID)
      if (!session) {
        throw new Error(`unknown session ${sessionID}`)
      }
      return session
    },
    async context() {
      return messages
    },
    async synthetic(input) {
      sent.push(input)
      messages.push({ ...input, type: "synthetic", time: { created: 123 } })
      return { id: input.id, sessionID: input.sessionID, type: "synthetic", payload: input }
    },
  }
  return { sent, api, messages, messenger: new Messenger(api) }
}

const input: SendInput = { event_id: "evt-1", to: "ses_target", body: "hello" }

test("send queues a scoped message and read exposes only the recipient inbox", async () => {
  const { messenger, sent } = harness()
  assert.deepEqual(await messenger.send("ses_sender", input), {
    event_id: "evt-1",
    message_id: messageIDFor("evt-1", "project-a"),
    status: "admitted",
  })
  assert.deepEqual(sent, [{
    sessionID: "ses_target",
    id: messageIDFor("evt-1", "project-a"),
    text: "[agent-message from ses_sender event evt-1]\nhello",
    description: "Message from Sender",
    metadata: { from: "ses_sender", to: "ses_target", event_id: "evt-1", type: "message", reply_to: null },
    delivery: "queue",
  }])
  assert.equal((await messenger.read("ses_sender")).events.length, 0)
  const inbox = await messenger.read("ses_target")
  assert.equal(inbox.events[0].admitted, true)
  assert.equal(inbox.events[0].message_id, messageIDFor("evt-1", "project-a"))

  await messenger.send("ses_target", { event_id: "evt-reply", to: "ses_sender", body: "reply", reply_to: "evt-1" })
  const reply = (await messenger.read("ses_sender")).events[0]
  assert.equal(reply.reply_to, "evt-1")
})

test("identical event IDs in distinct projects use different transport IDs", () => {
  assert.notEqual(messageIDFor("evt-1", "project-a"), messageIDFor("evt-1", "project-b"))
})

test("retries use a stable ID and reject conflicting payloads", async () => {
  const { api, messenger, sent } = harness()
  const first = await messenger.send("ses_sender", input)
  api.synthetic = async (retry) => {
    assert.equal(retry.id, first.message_id)
    return { id: retry.id, sessionID: retry.sessionID, type: "synthetic", payload: sent[0] }
  }
  assert.deepEqual(await messenger.send("ses_sender", input), first)
  for (const change of [{ body: "changed" }, { type: "task" }, { reply_to: "other" }]) {
    await assert.rejects(messenger.send("ses_sender", { ...input, ...change }), /conflicting message/)
  }
})

test("transport errors propagate without local replay", async () => {
  const { messenger, api } = harness()
  api.synthetic = async () => {
    throw new Error("offline")
  }
  await assert.rejects(messenger.send("ses_sender", input), /offline/)
  assert.deepEqual(await messenger.read(input.to), { events: [], next: null })
})

test("invalid identifiers, empty messages, self and cross-project sends never reach the queue", async () => {
  const { messenger, sent } = harness()
  for (const invalid of [{ event_id: "bad id" }, { type: "Bad" }, { reply_to: " " }, { body: "" }]) {
    await assert.rejects(messenger.send("ses_sender", { ...input, ...invalid }), /agent_send/)
  }
  await assert.rejects(messenger.send("ses_sender", { ...input, to: "ses_sender" }), /current session/)
  await assert.rejects(messenger.send("ses_sender", { ...input, to: "ses_other" }), /cross-project/)
  assert.equal(sent.length, 0)
})

test("read skips unrelated context and rejects cursors lost to compaction", async () => {
  const { messenger, messages } = harness()
  await messenger.send("ses_sender", input)
  const [item] = messages
  messages.push({ ...item, type: "user" }, { ...item, metadata: {} }, { ...item, text: "other" })
  assert.equal((await messenger.read(input.to)).events.length, 1)
  messages.length = 0
  await assert.rejects(messenger.read(input.to, { after: input.event_id }), /outside active context/)
})

test("inbox pagination is stable and rejects another session's cursor", async () => {
  const { messenger } = harness()
  for (const id of ["evt-1", "evt-2", "evt-3"]) {
    await messenger.send("ses_sender", { ...input, event_id: id })
  }
  const first = await messenger.read("ses_target", { limit: 2 })
  assert.deepEqual(first.events.map(event => event.id), ["evt-1", "evt-2"])
  assert.equal(first.next, "evt-2")
  const second = await messenger.read("ses_target", { after: first.next, limit: 2 })
  assert.deepEqual(second.events.map(event => event.id), ["evt-3"])
  assert.equal(second.next, null)
  await assert.rejects(messenger.read("ses_sender", { after: "evt-1" }), /outside active context/)
})
