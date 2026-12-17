import type { ExistingMessage, SessionApi, SessionInfo } from "./api.ts"
import { JournalStore, messageIDFor, type MessageEvent } from "./journal.ts"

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
  status: "admitted" | "already_admitted"
}

export interface ReadResult {
  events: Array<MessageEvent & { admitted: boolean; message_id: string | null }>
  next: string | null
}

export interface RecoverResult {
  admitted: string[]
  failed: Array<{ event_id: string; error: string }>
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

function messageText(event: MessageEvent): string {
  return `[agent-message from ${event.from} event ${event.id}]\n${event.body}`
}

function metadataOf(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function matchesExisting(message: ExistingMessage | undefined, event: MessageEvent): boolean {
  if (message === undefined) return false
  if (message.id !== messageIDFor(event.id) || message.type !== "synthetic") return false
  if (message.sessionID !== undefined && message.sessionID !== event.to) return false
  if ((message.text ?? message.payload?.text) !== messageText(event)) return false
  const metadata = metadataOf(message.metadata) ?? metadataOf(message.payload?.metadata)
  if (metadata === undefined) return false
  return metadata.event_id === event.id &&
    metadata.from === event.from &&
    metadata.to === event.to &&
    metadata.type === event.type &&
    metadata.reply_to === event.reply_to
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
        return { ...event, admitted: receipt !== undefined, message_id: receipt?.message_id ?? null }
      }),
      next: start + limit < inbox.length && page.length > 0 ? page[page.length - 1].id : null,
    }
  }

  async recover(projectID: string): Promise<RecoverResult> {
    const snapshot = await this.store.forProject(projectID).read()
    const result: RecoverResult = { admitted: [], failed: [] }
    for (const event of snapshot.events) {
      if (snapshot.receipts.has(event.id)) continue
      try {
        await this.deliver(projectID, event)
        result.admitted.push(event.id)
      } catch (cause) {
        result.failed.push({ event_id: event.id, error: errorMessage(cause) })
      }
    }
    return result
  }

  private deliver(projectID: string, event: MessageEvent): Promise<DeliveryResult> {
    const key = JSON.stringify([projectID, event.id])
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
    const existingReceipt = (await journal.read()).receipts.get(event.id)
    if (existingReceipt) {
      return { event_id: event.id, message_id: existingReceipt.message_id, status: "already_admitted" }
    }

    const messageID = messageIDFor(event.id)
    let existing: ExistingMessage | undefined
    try {
      existing = await this.sessions.synthetic({
        sessionID: event.to,
        id: messageID,
        text: messageText(event),
        // Whitespace-only titles fall back to the session ID.
        // eslint-disable-next-line @typescript-eslint/prefer-nullish-coalescing
        description: `Message from ${sender.title?.trim() || sender.id}`,
        metadata: {
          from: event.from,
          to: event.to,
          event_id: event.id,
          type: event.type,
          reply_to: event.reply_to,
        },
        delivery: "queue",
      })
    } catch (cause) {
      if (!isConflict(cause)) throw cause
      const messages = await this.sessions.context({ sessionID: event.to })
      existing = messages.find((message) => message.id === messageID)
      if (existing === undefined) {
        throw new Error(
          `agent chat: event ${event.id} conflicts in OpenCode and no message ${messageID} exists in the target session; the event remains pending`,
          { cause },
        )
      }
    }
    if (!matchesExisting(existing, event)) {
      throw new Error(
        `agent chat: event ${event.id} conflicts with an existing OpenCode message that does not match; the event remains pending`,
      )
    }
    const receipt = await journal.appendReceipt(event.id)
    return { event_id: event.id, message_id: receipt.message_id, status: "admitted" }
  }
}
