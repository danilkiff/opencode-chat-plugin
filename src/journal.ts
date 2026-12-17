import { createHash } from "node:crypto"
import { mkdir, open, readFile, truncate } from "node:fs/promises"
import { dirname, join } from "node:path"

export interface EventInput {
  id: string
  from: string
  to: string
  type: string
  body: string
  reply_to: string | null
}

export interface MessageEvent extends EventInput {
  record: "event"
  created_at: string
}

export interface DeliveryReceipt {
  record: "receipt"
  event_id: string
  message_id: string
  delivered_at: string
}

export interface JournalSnapshot {
  events: MessageEvent[]
  receipts: Map<string, DeliveryReceipt>
}

type Clock = () => Date

const queues = new Map<string, Promise<void>>()

function error(message: string): Error {
  return new Error(`agent chat journal: ${message}`)
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function validID(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value)
}

function validSessionID(value: unknown): value is string {
  // Session IDs are embedded in message text; reject control characters.
  // eslint-disable-next-line no-control-regex
  return typeof value === "string" && value.length > 0 && value.length <= 256 && !/[\u0000-\u001f]/.test(value)
}

function validType(value: unknown): value is string {
  return typeof value === "string" && /^[a-z][a-z0-9_.-]{0,63}$/.test(value)
}

function validDate(value: unknown): value is string {
  return typeof value === "string" && Number.isFinite(Date.parse(value))
}

export function validateEventInput(input: EventInput): void {
  if (!validID(input.id)) throw error("event_id must be 1-128 characters: letters, digits, '.', '_', ':', or '-'")
  if (!validSessionID(input.from) || !validSessionID(input.to)) throw error("from and to must be valid session IDs")
  if (!validType(input.type)) throw error("type must be a lowercase identifier of at most 64 characters")
  if (typeof input.body !== "string" || input.body.length === 0) throw error("body must not be empty")
  if (input.reply_to !== null && !validID(input.reply_to)) throw error("reply_to must be null or a valid event_id")
}

export function messageIDFor(eventID: string): string {
  return `msg_${createHash("sha256").update(eventID).digest("hex").slice(0, 32)}`
}

function sameEvent(left: EventInput, right: EventInput): boolean {
  return left.id === right.id && left.from === right.from && left.to === right.to &&
    left.type === right.type && left.body === right.body && left.reply_to === right.reply_to
}

function parseRecord(value: unknown, path: string, line: number): MessageEvent | DeliveryReceipt {
  if (!isObject(value)) throw error(`${path}:${line} is not an object`)
  if (value.record === "event") {
    const event = {
      record: "event",
      id: value.id,
      from: value.from,
      to: value.to,
      type: value.type,
      body: value.body,
      reply_to: value.reply_to,
      created_at: value.created_at,
    } as unknown as MessageEvent
    validateEventInput(event)
    if (!validDate(event.created_at)) throw error(`${path}:${line} has an invalid created_at`)
    return event
  }
  if (value.record === "receipt") {
    if (!validID(value.event_id) || typeof value.message_id !== "string" || !/^msg_[a-f0-9]{32}$/.test(value.message_id)) {
      throw error(`${path}:${line} has an invalid receipt`)
    }
    if (!validDate(value.delivered_at)) throw error(`${path}:${line} has an invalid delivered_at`)
    return {
      record: "receipt",
      event_id: value.event_id,
      message_id: value.message_id,
      delivered_at: value.delivered_at,
    }
  }
  throw error(`${path}:${line} has an unknown record type`)
}

interface LoadedSnapshot {
  snapshot: JournalSnapshot
  incompleteTail: boolean
  completeBytes: number
}

async function loadSnapshot(path: string): Promise<LoadedSnapshot> {
  let source: string
  try {
    source = await readFile(path, "utf8")
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ENOENT") {
      return { snapshot: { events: [], receipts: new Map() }, incompleteTail: false, completeBytes: 0 }
    }
    throw cause
  }

  // A trailing fragment without a newline is a torn append; ignore it.
  const terminated = source.length === 0 || source.endsWith("\n")
  const completeSource = terminated ? source : source.slice(0, source.lastIndexOf("\n") + 1)

  const events: MessageEvent[] = []
  const byID = new Map<string, MessageEvent>()
  const receipts = new Map<string, DeliveryReceipt>()
  const lines = completeSource.split("\n")
  for (let index = 0; index < lines.length; index++) {
    if (lines[index].length === 0) continue
    let value: unknown
    try {
      value = JSON.parse(lines[index])
    } catch {
      throw error(`${path}:${index + 1} is not valid JSON`)
    }
    const record = parseRecord(value, path, index + 1)
    if (record.record === "event") {
      if (byID.has(record.id)) throw error(`${path}:${index + 1} duplicates event ${record.id}`)
      events.push(record)
      byID.set(record.id, record)
    } else {
      const event = byID.get(record.event_id)
      if (!event) throw error(`${path}:${index + 1} has a receipt for unknown event ${record.event_id}`)
      if (record.message_id !== messageIDFor(event.id)) throw error(`${path}:${index + 1} has the wrong message_id`)
      if (receipts.has(record.event_id)) throw error(`${path}:${index + 1} duplicates receipt ${record.event_id}`)
      receipts.set(record.event_id, record)
    }
  }
  return {
    snapshot: { events, receipts },
    incompleteTail: !terminated,
    completeBytes: Buffer.byteLength(completeSource, "utf8"),
  }
}

async function snapshotForAppend(path: string): Promise<JournalSnapshot> {
  const loaded = await loadSnapshot(path)
  if (loaded.incompleteTail) await truncate(path, loaded.completeBytes)
  return loaded.snapshot
}

async function appendRecord(path: string, record: MessageEvent | DeliveryReceipt): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  const handle = await open(path, "a", 0o600)
  try {
    await handle.chmod(0o600)
    await handle.writeFile(`${JSON.stringify(record)}\n`, "utf8")
    await handle.sync()
  } finally {
    await handle.close()
  }
}

async function serialize<T>(path: string, operation: () => Promise<T>): Promise<T> {
  const previous = queues.get(path) ?? Promise.resolve()
  const running = previous.catch(() => undefined).then(operation)
  const settled = running.then(() => undefined, () => undefined)
  queues.set(path, settled)
  try {
    return await running
  } finally {
    if (queues.get(path) === settled) queues.delete(path)
  }
}

export class Journal {
  readonly path: string
  private readonly now: Clock

  constructor(path: string, now: Clock = () => new Date()) {
    this.path = path
    this.now = now
  }

  read(): Promise<JournalSnapshot> {
    return serialize(this.path, async () => (await loadSnapshot(this.path)).snapshot)
  }

  async appendEvent(input: EventInput): Promise<{ event: MessageEvent; created: boolean }> {
    validateEventInput(input)
    return serialize(this.path, async () => {
      const snapshot = await snapshotForAppend(this.path)
      const existing = snapshot.events.find((event) => event.id === input.id)
      if (existing) {
        if (!sameEvent(existing, input)) throw error(`event ${input.id} already exists with different content`)
        return { event: existing, created: false }
      }
      const event: MessageEvent = { record: "event", ...input, created_at: this.now().toISOString() }
      await appendRecord(this.path, event)
      return { event, created: true }
    })
  }

  async appendReceipt(eventID: string): Promise<DeliveryReceipt> {
    return serialize(this.path, async () => {
      const snapshot = await snapshotForAppend(this.path)
      const existing = snapshot.receipts.get(eventID)
      if (existing) return existing
      if (!snapshot.events.some((event) => event.id === eventID)) throw error(`unknown event ${eventID}`)
      const receipt: DeliveryReceipt = {
        record: "receipt",
        event_id: eventID,
        message_id: messageIDFor(eventID),
        delivered_at: this.now().toISOString(),
      }
      await appendRecord(this.path, receipt)
      return receipt
    })
  }
}

export class JournalStore {
  private readonly journals = new Map<string, Journal>()
  readonly root: string
  private readonly now: Clock

  constructor(root: string, now: Clock = () => new Date()) {
    this.root = root
    this.now = now
  }

  forProject(projectID: string): Journal {
    const key = encodeURIComponent(projectID)
    let journal = this.journals.get(key)
    if (!journal) {
      journal = new Journal(join(this.root, `${key}.jsonl`), this.now)
      this.journals.set(key, journal)
    }
    return journal
  }
}
