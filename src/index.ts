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
  return join(process.env.XDG_DATA_HOME ?? join(homedir(), ".local", "share"), "opencode-chat-plugin")
}

function sendInput(value: unknown): SendInput {
  if (typeof value !== "object" || value === null) throw new Error("agent_send: input must be an object")
  return value as SendInput
}

function readInput(value: unknown): ReadInput {
  if (typeof value !== "object" || value === null) throw new Error("agent_read: input must be an object")
  const input = value as ReadInput
  if (input.limit !== undefined && (!Number.isInteger(input.limit) || input.limit < 1 || input.limit > 100)) {
    throw new Error("agent_read: limit must be an integer from 1 to 100")
  }
  return input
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
      await messenger.recover(ctx.location.project.id)
    },
  }
}

export default createPlugin()
