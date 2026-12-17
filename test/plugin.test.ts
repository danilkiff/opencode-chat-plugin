import assert from "node:assert/strict"
import { writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import { test } from "bun:test"
import type { ContextEvent, PluginContext, SyntheticInput, ToolDefinition } from "../src/api.ts"
import { createPlugin, defaultDataRoot } from "../src/index.ts"
import { temporaryDirectory } from "./fixture.ts"

test("plugin exposes exactly agent_send and agent_read plus the protocol context hook", async () => {
  const tools: ToolDefinition[] = []
  const sent: SyntheticInput[] = []
  let contextHook: ((event: ContextEvent) => void) | undefined
  const ctx = {
    location: { project: { id: "project-a" } },
    tool: {
      async transform(register: (editor: { namespace(input: unknown): void; add(tool: ToolDefinition): void }) => void) {
        register({ namespace() {}, add(tool) { tools.push(tool) } })
      },
    },
    session: {
      async get({ sessionID }: { sessionID: string }) {
        return { id: sessionID, projectID: "project-a", title: sessionID }
      },
      async context() { return [] },
      async synthetic(input: SyntheticInput) {
        sent.push(input)
        return {
          id: input.id,
          sessionID: input.sessionID,
          type: "synthetic",
          payload: { text: input.text, description: input.description, metadata: input.metadata },
        }
      },
      async hook(_name: "context", callback: (event: ContextEvent) => void) { contextHook = callback },
    },
  } satisfies PluginContext
  await createPlugin({ dataRoot: await temporaryDirectory() }).setup(ctx)

  assert.deepEqual(tools.map((tool) => [tool.options.namespace, tool.name]), [["agent", "send"], ["agent", "read"]])
  assert.deepEqual(tools.map((tool) => tool.options.permission), ["agent_send", "agent_read"])
  assert.deepEqual(tools[0].input.required, ["event_id", "to", "body"])
  assert.equal(tools[0].input.additionalProperties, false)
  assert.equal(tools[1].input.additionalProperties, false)
  for (const tool of tools) {
    const properties = tool.input.properties as Record<string, unknown>
    assert.equal(properties.project, undefined)
    assert.equal(properties.sessionID, undefined)
  }

  const send = await tools[0].execute({ event_id: "evt-plugin", to: "ses_target", body: "hello" }, { sessionID: "ses_sender" })
  assert.equal((JSON.parse(send.content) as { status: string }).status, "admitted")
  const read = await tools[1].execute({}, { sessionID: "ses_target" })
  assert.equal((JSON.parse(read.content) as { events: Array<{ id: string }> }).events[0].id, "evt-plugin")
  assert.equal(sent.length, 1)
  await assert.rejects(tools[1].execute({ limit: 0 }, { sessionID: "ses_target" }), /limit must be an integer/)
  await assert.rejects(tools[1].execute({ after: 123 }, { sessionID: "ses_target" }), /after must be a string/)
  await assert.rejects(tools[0].execute([], { sessionID: "ses_sender" }), /input must be an object/)
  await assert.rejects(tools[0].execute({ event_id: "evt-bad", to: 42, body: "hello" }, { sessionID: "ses_sender" }), /to must be a string/)

  const event: ContextEvent = { sessionID: "ses_target", system: [] }
  contextHook?.(event)
  assert.match(event.system[0].text, /Your session ID is ses_target/)
  assert.match(event.system[0].text, /agent_send/)
  assert.match(event.system[0].text, /agent_read/)
})

test("defaultDataRoot respects XDG_DATA_HOME and treats an empty value as unset", () => {
  const original = process.env.XDG_DATA_HOME
  try {
    process.env.XDG_DATA_HOME = "/tmp/xdg-data"
    assert.equal(defaultDataRoot(), join("/tmp/xdg-data", "opencode-chat-plugin"))
    process.env.XDG_DATA_HOME = ""
    assert.equal(defaultDataRoot(), join(homedir(), ".local", "share", "opencode-chat-plugin"))
  } finally {
    if (original === undefined) delete process.env.XDG_DATA_HOME
    else process.env.XDG_DATA_HOME = original
  }
})

test("setup reports pending events that fail to replay", async () => {
  const root = await temporaryDirectory()
  const pending = {
    record: "event",
    id: "evt-pending",
    from: "ses_sender",
    to: "ses_target",
    type: "message",
    body: "hello",
    reply_to: null,
    created_at: "2026-01-02T03:04:05.000Z",
  }
  await writeFile(join(root, "project-a.jsonl"), `${JSON.stringify(pending)}\n`)
  const original = console.error
  const errors: unknown[][] = []
  console.error = (...args: unknown[]) => { errors.push(args) }
  try {
    const ctx: PluginContext = {
      location: { project: { id: "project-a" } },
      tool: {
        async transform(register) {
          register({ namespace() {}, add() {} })
        },
      },
      session: {
        get: ({ sessionID }) => Promise.resolve({ id: sessionID, projectID: "project-a" }),
        context: () => Promise.resolve([]),
        synthetic: () => Promise.reject(new Error("offline")),
        hook: () => undefined,
      },
    }
    await createPlugin({ dataRoot: root }).setup(ctx)
  } finally {
    console.error = original
  }
  assert.deepEqual(errors, [["agent.chat: failed to replay pending events", [{ event_id: "evt-pending", error: "offline" }]]])
})
