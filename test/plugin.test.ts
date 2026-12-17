import assert from "node:assert/strict"
import { test } from "bun:test"
import type { ContextEvent, PluginContext, SyntheticInput, ToolDefinition } from "../src/api.ts"
import { createPlugin } from "../src/index.ts"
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
      async synthetic(input: SyntheticInput) { sent.push(input) },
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
  assert.equal(JSON.parse(send.content).status, "delivered")
  const read = await tools[1].execute({}, { sessionID: "ses_target" })
  assert.equal(JSON.parse(read.content).events[0].id, "evt-plugin")
  assert.equal(sent.length, 1)
  await assert.rejects(tools[1].execute({ limit: 0 }, { sessionID: "ses_target" }), /limit must be an integer/)

  const event: ContextEvent = { sessionID: "ses_target", system: [] }
  contextHook?.(event)
  assert.match(event.system[0].text, /Your session ID is ses_target/)
  assert.match(event.system[0].text, /agent_send/)
  assert.match(event.system[0].text, /agent_read/)
})
