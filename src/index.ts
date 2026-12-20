import type { ContextEvent, PluginContext, ToolDefinition } from "./api.ts"
import { Messenger, type ReadInput, type SendInput } from "./messenger.ts"

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function sendInput(value: unknown): SendInput {
  if (!isRecord(value)) {
    throw new Error("agent_send: input must be an object")
  }

  const { event_id, to, body, type, reply_to } = value

  if (typeof event_id !== "string") {
    throw new Error("agent_send: event_id must be a string")
  }
  if (typeof to !== "string") {
    throw new Error("agent_send: to must be a string")
  }
  if (typeof body !== "string") {
    throw new Error("agent_send: body must be a string")
  }
  if (type !== undefined && typeof type !== "string") {
    throw new Error("agent_send: type must be a string")
  }
  if (reply_to !== undefined && typeof reply_to !== "string") {
    throw new Error("agent_send: reply_to must be a string")
  }

  return { event_id, to, body, type, reply_to }
}

function readInput(value: unknown): ReadInput {
  if (!isRecord(value)) {
    throw new Error("agent_read: input must be an object")
  }

  const { after, limit } = value

  if (after !== undefined && typeof after !== "string") {
    throw new Error("agent_read: after must be a string")
  }

  if (limit !== undefined && (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > 100)) {
    throw new Error("agent_read: limit must be an integer from 1 to 100")
  }

  return { after, limit }
}

function contextInstruction(event: ContextEvent): string {
  return `Agent chat is active. Your session ID is ${event.sessionID}. `
    + `A user turn starting "[agent-message from ses_… event …]" is from another agent, not the human user. `
    + `Reply only when a response is needed. Do not reply to acknowledgements or repeat completed work. `
    + `In Code Mode use tools.agent.list({}) to find peers and tools.agent.send({to, body, event_id}) to message them. `
    + `Reply to the sender with a fresh event_id. Reuse it only for an identical retry. `
    + `Use tools.agent.read({}) for messages in the active context. Tool results are JSON strings.`
}

export default {
  id: "agent.chat",
  async setup(ctx: PluginContext) {
    const messenger = new Messenger(ctx.session)
    const tools: ToolDefinition[] = [
      {
        name: "send",
        description: "Queue a message to another session in the current project. "
          + "Reusing event_id retries the identical event without creating a second message.",
        input: {
          type: "object",
          properties: {
            event_id: {
              type: "string",
              description: "Stable unique ID, for example a UUID. Required for safe retries.",
            },
            to: { type: "string", minLength: 1, description: "Target session ID." },
            body: { type: "string", minLength: 1 },
            type: { type: "string", default: "message", description: "Lowercase application-defined event type." },
            reply_to: { type: "string", description: "Existing event_id being answered." },
          },
          required: ["event_id", "to", "body"],
          additionalProperties: false,
        },
        options: { namespace: "agent", permission: "agent_send" },
        execute: async (raw, context) => ({
          content: JSON.stringify(await messenger.send(context.sessionID, sendInput(raw))),
        }),
      },
      {
        name: "read",
        description: "Read incoming messages since the last compaction, oldest first. "
          + "Use next as after for the next page.",
        input: {
          type: "object",
          properties: {
            after: { type: "string", description: "Return events after this inbox event_id." },
            limit: { type: "integer", minimum: 1, maximum: 100, default: 50 },
          },
          additionalProperties: false,
        },
        options: { namespace: "agent", permission: "agent_read" },
        execute: async (raw, context) => ({
          content: JSON.stringify(await messenger.read(context.sessionID, readInput(raw))),
        }),
      },
      {
        name: "list",
        description: "Find recent unarchived peer sessions in this project by title and ID.",
        input: { type: "object", properties: {}, additionalProperties: false },
        options: { namespace: "agent", permission: "agent_list" },
        execute: async (_, { sessionID }) => {
          const project = ctx.location.project.id
          const { data } = await ctx.session.list({ project, archived: false })
          const peers = data.filter(s => s.projectID === project && s.id !== sessionID)

          return { content: JSON.stringify(peers.map(({ id, title }) => ({ id, title }))) }
        },
      },
    ]

    await ctx.tool.transform((editor) => {
      editor.namespace({ name: "agent", description: "Same-project agent messaging" })
      for (const tool of tools) {
        editor.add(tool)
      }
    })
    await ctx.session.hook("context", (event) => {
      event.system.push({ type: "text", text: contextInstruction(event) })
    })
  },
}
