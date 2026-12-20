import { createHash } from "node:crypto"
import type { SessionApi } from "./api.ts"

export interface SendInput {
  event_id: string
  to: string
  body: string
  type?: string
  reply_to?: string
}

export interface ReadInput {
  after?: string
  limit?: number
}

const eventID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/
const eventType = /^[a-z][a-z0-9_.-]{0,63}$/

export function messageIDFor(id: string, projectID: string): string {
  const key = JSON.stringify([projectID, id])
  return `msg_${createHash("sha256").update(key).digest("hex").slice(0, 32)}`
}

function header(from: string, id: string) {
  return `[agent-message from ${from} event ${id}]\n`
}

export class Messenger {
  constructor(private readonly sessions: SessionApi) {}

  async send(callerID: string, input: SendInput) {
    const { event_id, to, body, type = "message", reply_to = null } = input

    if (!eventID.test(event_id)) {
      throw new Error("agent_send: invalid event_id")
    }
    if (reply_to !== null && !eventID.test(reply_to)) {
      throw new Error("agent_send: invalid reply_to")
    }
    if (!eventType.test(type)) {
      throw new Error("agent_send: invalid type")
    }
    if (!body) {
      throw new Error("agent_send: body must not be empty")
    }

    const [sender, target] = await Promise.all([
      this.sessions.get({ sessionID: callerID }),
      this.sessions.get({ sessionID: to }),
    ])

    if (sender.id === target.id) {
      throw new Error("agent_send: sending to the current session is not allowed")
    }
    if (sender.projectID !== target.projectID) {
      throw new Error("agent_send: cross-project delivery is disabled")
    }

    const id = messageIDFor(event_id, sender.projectID)
    const text = header(sender.id, event_id) + body
    const metadata = { from: sender.id, to: target.id, event_id, type, reply_to }
    const title = sender.title?.trim() ?? ""
    const result = await this.sessions.synthetic({
      sessionID: target.id,
      id,
      text,
      description: `Message from ${title ? title : sender.id}`,
      metadata,
      delivery: "queue",
    })

    // OpenCode returns the original payload on ID reuse, even if the new body differs.
    if (result.id !== id || result.type !== "synthetic" || result.sessionID !== target.id
      || result.payload.text !== text
      || Object.entries(metadata).some(([key, value]) => result.payload.metadata?.[key] !== value)) {
      throw new Error(`agent_send: conflicting message for event ${event_id}`)
    }

    return { event_id, message_id: id, status: "admitted" }
  }

  async read(sessionID: string, { after, limit = 50 }: ReadInput = {}) {
    const messages = await this.sessions.context({ sessionID })
    const inbox = messages.flatMap((message) => {
      if (message.type !== "synthetic" || !message.metadata) {
        return []
      }

      const { event_id: id, from, to, type, reply_to } = message.metadata

      if (to !== sessionID || typeof from !== "string" || typeof id !== "string"
        || typeof type !== "string" || !(reply_to === null || typeof reply_to === "string")) {
        return []
      }

      const prefix = header(from, id)

      if (!message.text?.startsWith(prefix)) {
        return []
      }

      return [{
        id,
        from,
        to,
        type,
        reply_to,
        body: message.text.slice(prefix.length),
        message_id: message.id,
        admitted: true,
        created_at: new Date(message.time.created).toISOString(),
      }]
    })

    const start = after === undefined ? 0 : inbox.findIndex(event => event.id === after) + 1

    if (after !== undefined && start === 0) {
      throw new Error("agent_read: cursor outside active context")
    }

    const events = inbox.slice(start, start + limit)

    return { events, next: start + limit < inbox.length ? events[events.length - 1].id : null }
  }
}
