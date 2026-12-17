import type { SessionApi, SessionInfo } from "./api.ts"
import { Journal, JournalStore, messageIDFor, type MessageEvent } from "./journal.ts"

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

export interface DeliveryResult {
  event_id: string
  message_id: string
  status: "delivered" | "already_delivered"
}

export interface ReadResult {
  events: Array<MessageEvent & { delivered: boolean; message_id: string | null }>
  next: string | null
}

function assertSameProject(sender: SessionInfo, target: SessionInfo): void {
  if (sender.projectID !== target.projectID) {
    throw new Error(`agent_send: cross-project delivery is disabled (${sender.projectID} -> ${target.projectID})`)
  }
}

function isConflict(cause: unknown): boolean {
  if (typeof cause !== "object" || cause === null) return false
  const error = cause as { status?: unknown; statusCode?: unknown; name?: unknown; code?: unknown }
  return error.status === 409 || error.statusCode === 409 || error.name === "ConflictError" || error.code === "ConflictError"
}

function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause)
}

export class Messenger {
  private readonly deliveries = new Map<string, Promise<DeliveryResult>>()
  private readonly store: JournalStore
  private readonly sessions: SessionApi

  constructor(store: JournalStore, sessions: SessionApi) {
    this.store = store
    this.sessions = sessions
  }

  async send(callerID: string, input: SendInput): Promise<DeliveryResult> {
    const [sender, target] = await Promise.all([
      this.sessions.get({ sessionID: callerID }),
      this.sessions.get({ sessionID: input.to }),
    ])
    if (sender.id === target.id) throw new Error("agent_send: sending to the current session is not allowed")
    assertSameProject(sender, target)

    const journal = this.store.forProject(sender.projectID)
    if (input.reply_to !== undefined) {
      const snapshot = await journal.read()
      if (!snapshot.events.some((event) => event.id === input.reply_to)) {
        throw new Error(`agent_send: unknown reply_to event ${input.reply_to}`)
      }
    }

    const { event } = await journal.appendEvent({
      id: input.event_id,
      from: sender.id,
      to: target.id,
      type: input.type ?? "message",
      body: input.body,
      reply_to: input.reply_to ?? null,
    })
    return this.deliver(sender.projectID, event)
  }

  async read(callerID: string, input: ReadInput = {}): Promise<ReadResult> {
    const caller = await this.sessions.get({ sessionID: callerID })
    const snapshot = await this.store.forProject(caller.projectID).read()
    const inbox = snapshot.events.filter((event) => event.to === caller.id)
    let start = 0
    if (input.after !== undefined) {
      const cursor = inbox.findIndex((event) => event.id === input.after)
      if (cursor < 0) throw new Error(`agent_read: cursor ${input.after} is not in this session's inbox`)
      start = cursor + 1
    }
    const limit = input.limit ?? 50
    const page = inbox.slice(start, start + limit)
    return {
      events: page.map((event) => {
        const receipt = snapshot.receipts.get(event.id)
        return { ...event, delivered: receipt !== undefined, message_id: receipt?.message_id ?? null }
      }),
      next: start + limit < inbox.length && page.length > 0 ? page[page.length - 1].id : null,
    }
  }

  async recover(projectID: string): Promise<{ delivered: string[]; failed: Array<{ event_id: string; error: string }> }> {
    const snapshot = await this.store.forProject(projectID).read()
    const result = { delivered: [] as string[], failed: [] as Array<{ event_id: string; error: string }> }
    for (const event of snapshot.events) {
      if (snapshot.receipts.has(event.id)) continue
      try {
        await this.deliver(projectID, event)
        result.delivered.push(event.id)
      } catch (cause) {
        result.failed.push({ event_id: event.id, error: errorMessage(cause) })
      }
    }
    return result
  }

  private deliver(projectID: string, event: MessageEvent): Promise<DeliveryResult> {
    const key = `${projectID}:${event.id}`
    const existing = this.deliveries.get(key)
    if (existing) return existing

    const running = this.performDelivery(projectID, event).finally(() => {
      this.deliveries.delete(key)
    })
    this.deliveries.set(key, running)
    return running
  }

  private async performDelivery(projectID: string, event: MessageEvent): Promise<DeliveryResult> {
    const [sender, target] = await Promise.all([
      this.sessions.get({ sessionID: event.from }),
      this.sessions.get({ sessionID: event.to }),
    ])
    assertSameProject(sender, target)
    if (sender.projectID !== projectID) throw new Error(`agent chat: event ${event.id} belongs to another project`)
    if (sender.id === target.id) throw new Error(`agent chat: event ${event.id} targets its sender`)

    const journal = this.store.forProject(projectID)
    const existing = (await journal.read()).receipts.get(event.id)
    if (existing) return { event_id: event.id, message_id: existing.message_id, status: "already_delivered" }

    const messageID = messageIDFor(event.id)
    try {
      await this.sessions.synthetic({
        sessionID: event.to,
        id: messageID,
        text: `[agent-message from ${event.from} event ${event.id}]\n${event.body}`,
        description: `Message from ${sender.title?.trim() || sender.id}`,
        metadata: {
          from: event.from,
          event_id: event.id,
          type: event.type,
          reply_to: event.reply_to,
        },
        delivery: "queue",
      })
    } catch (cause) {
      if (!isConflict(cause)) throw cause
    }
    const receipt = await journal.appendReceipt(event.id)
    return { event_id: event.id, message_id: receipt.message_id, status: "delivered" }
  }
}
