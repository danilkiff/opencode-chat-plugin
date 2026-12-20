import plugin from "../src/index.ts"
import assert from "node:assert/strict"
import { test } from "bun:test"
import type { ContextEvent, PluginContext, SyntheticInput, ToolDefinition } from "../src/api.ts"

test("plugin exposes messaging and discovery plus the protocol context hook", async () => {
  const tools: ToolDefinition[] = []
  const sent: SyntheticInput[] = []
  let contextHook: ((event: ContextEvent) => void) | undefined
  const ctx = {
    location: { project: { id: "project-a" } },
    tool: {
      async transform(
        register: (editor: { namespace(input: unknown): void, add(tool: ToolDefinition): void }) => void,
      ) {
        register({ namespace() {}, add(tool) {
          tools.push(tool)
        } })
      },
    },
    session: {
      async list(input) {
        assert.deepEqual(input, { project: "project-a", archived: false })
        return { data: [
          { id: "ses_sender", projectID: "project-a" },
          { id: "ses_target", projectID: "project-a", title: "Reviewer" },
          { id: "ses_other", projectID: "project-b" },
        ] }
      },
      async get({ sessionID }: { sessionID: string }) {
        return { id: sessionID, projectID: "project-a", title: sessionID }
      },
      async context() {
        return sent.map(message => ({ ...message, type: "synthetic", time: { created: 123 } }))
      },
      async synthetic(input: SyntheticInput) {
        sent.push(input)
        return {
          id: input.id,
          sessionID: input.sessionID,
          type: "synthetic",
          payload: { text: input.text, description: input.description, metadata: input.metadata },
        }
      },
      async hook(_name: "context", callback: (event: ContextEvent) => void) {
        contextHook = callback
      },
    },
  } satisfies PluginContext
  await plugin.setup(ctx)

  assert.deepEqual(
    tools.map(tool => [tool.options.namespace, tool.name]),
    [["agent", "send"], ["agent", "read"], ["agent", "list"]],
  )
  assert.deepEqual(tools.map(tool => tool.options.permission), ["agent_send", "agent_read", "agent_list"])
  assert.deepEqual(tools[0].input.required, ["event_id", "to", "body"])
  assert.equal(tools[0].input.additionalProperties, false)
  assert.equal(tools[1].input.additionalProperties, false)
  for (const tool of tools) {
    const properties = tool.input.properties as Record<string, unknown>
    assert.equal(properties.project, undefined)
    assert.equal(properties.sessionID, undefined)
  }

  const peers = await tools[2].execute({}, { sessionID: "ses_sender" })
  assert.deepEqual(JSON.parse(peers.content), [{ id: "ses_target", title: "Reviewer" }])
  const send = await tools[0].execute(
    { event_id: "evt-plugin", to: "ses_target", body: "hello" },
    { sessionID: "ses_sender" },
  )
  assert.equal((JSON.parse(send.content) as { status: string }).status, "admitted")
  const read = await tools[1].execute({}, { sessionID: "ses_target" })
  assert.equal((JSON.parse(read.content) as { events: Array<{ id: string }> }).events[0].id, "evt-plugin")
  assert.equal(sent.length, 1)
  await assert.rejects(tools[1].execute({ limit: 0 }, { sessionID: "ses_target" }), /limit must be an integer/)
  await assert.rejects(tools[1].execute({ after: 123 }, { sessionID: "ses_target" }), /after must be a string/)
  await assert.rejects(tools[1].execute([], { sessionID: "ses_target" }), /input must be an object/)
  await assert.rejects(tools[0].execute([], { sessionID: "ses_sender" }), /input must be an object/)
  await assert.rejects(
    tools[0].execute({ to: "ses_target", body: "hello" }, { sessionID: "ses_sender" }),
    /event_id must be a string/,
  )
  await assert.rejects(
    tools[0].execute({ event_id: "evt-bad", to: 42, body: "hello" }, { sessionID: "ses_sender" }),
    /to must be a string/,
  )
  await assert.rejects(
    tools[0].execute({ event_id: "evt-bad", to: "ses_target", body: 1 }, { sessionID: "ses_sender" }),
    /body must be a string/,
  )
  await assert.rejects(
    tools[0].execute(
      { event_id: "evt-bad", to: "ses_target", body: "hello", type: 1 },
      { sessionID: "ses_sender" },
    ),
    /type must be a string/,
  )
  await assert.rejects(
    tools[0].execute(
      { event_id: "evt-bad", to: "ses_target", body: "hello", reply_to: 1 },
      { sessionID: "ses_sender" },
    ),
    /reply_to must be a string/,
  )

  const event: ContextEvent = { sessionID: "ses_target", system: [] }
  contextHook?.(event)
  assert.match(event.system[0].text, /tools\.agent\.list/)
  assert.match(event.system[0].text, /Your session ID is ses_target/)
  assert.match(event.system[0].text, /tools\.agent\.send/)
  assert.match(event.system[0].text, /tools\.agent\.read/)
  assert.match(event.system[0].text, /Do not reply to acknowledgements/)
})
