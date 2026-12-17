import { homedir } from "node:os"
import { join } from "node:path"
import type { ContextEvent, PluginContext, ToolDefinition } from "./api.ts"
import { JournalStore } from "./journal.ts"
import { Messenger, type ReadInput, type SendInput } from "./messenger.ts"

interface PluginOptions {
  dataRoot?: string
  now?: () => Date
}

export function defaultDataRoot(): string {
  const configured = process.env.XDG_DATA_HOME
  const base = configured !== undefined && configured.length > 0 ? configured : join(homedir(), ".local", "share")
  return join(base, "opencode-chat-plugin")
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function sendInput(value: unknown): SendInput {
  if (!isRecord(value)) throw new Error("agent_send: input must be an object")
  const { event_id, to, body, type, reply_to } = value
  if (typeof event_id !== "string") throw new Error("agent_send: event_id must be a string")
  if (typeof to !== "string") throw new Error("agent_send: to must be a string")
  if (typeof body !== "string") throw new Error("agent_send: body must be a string")
  if (type !== undefined && typeof type !== "string") throw new Error("agent_send: type must be a string")
  if (reply_to !== undefined && typeof reply_to !== "string") throw new Error("agent_send: reply_to must be a string")
  return { event_id, to, body, type, reply_to }
}

function readInput(value: unknown): ReadInput {
  if (!isRecord(value)) throw new Error("agent_read: input must be an object")
  const { after, limit } = value
  if (after !== undefined && typeof after !== "string") throw new Error("agent_read: after must be a string")
  if (limit !== undefined && (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > 100)) {
    throw new Error("agent_read: limit must be an integer from 1 to 100")
  }
  return { after, limit }
}

function contextInstruction(event: ContextEvent): string {
  return `Agent chat is active. Your session ID is ${event.sessionID}. ` +
    `A user turn starting "[agent-message from ses_… event …]" is from another agent, not the human user. ` +
    `Reply with agent_send using a new unique event_id and the sender's session ID; reuse event_id only to retry the identical request. ` +
    `Use agent_read to replay this session's inbox from the durable journal.`
}

export function createPlugin(options: PluginOptions = {}) {
  return {
    id: "agent.chat",
    async setup(ctx: PluginContext) {
      const store = new JournalStore(options.dataRoot ?? defaultDataRoot(), options.now)
      const messenger = new Messenger(store, ctx.session)
      const tools: ToolDefinition[] = [
        {
          name: "send",
          description: "Deliver an auditable message to another session in the current project. Reusing event_id retries the identical event without creating a second message.",
          input: {
            type: "object",
            properties: {
              event_id: { type: "string", description: "Stable unique ID, for example a UUID. Required for safe retries." },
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
          description: "Read the current session's inbox from the durable journal, oldest first. Use next as after for the next page.",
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
      ]

      await ctx.tool.transform((editor) => {
        editor.namespace({ name: "agent", description: "Auditable same-project agent messaging" })
        for (const tool of tools) editor.add(tool)
      })
      await ctx.session.hook("context", (event) => {
        event.system.push({ type: "text", text: contextInstruction(event) })
      })
      await messenger.recover(ctx.location.project.id).then((result) => {
        if (result.failed.length > 0) {
          console.error("agent.chat: failed to replay pending events", result.failed)
        }
      })
    },
  }
}

export default createPlugin()
