import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { afterEach, test } from "bun:test"
import { setTimeout as delay } from "node:timers/promises"
import { fileURLToPath } from "node:url"
import type { ExistingMessage, SessionApi, SessionInfo } from "../src/api.ts"
import { JournalStore, messageIDFor } from "../src/journal.ts"
import { Messenger } from "../src/messenger.ts"

const root = resolve(fileURLToPath(new URL("..", import.meta.url)))
const password = "opencode-chat-integration"
const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function freePort(): Promise<number> {
  const server = createServer()
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  const address = server.address()
  assert(address && typeof address === "object")
  const port = address.port
  server.close()
  await once(server, "close")
  return port
}

function binary(): string {
  const platform = process.platform === "win32" ? "windows" : process.platform
  const executable = process.platform === "win32" ? "opencode.exe" : "opencode"
  return process.env.OPENCODE_BIN ?? join(root, "node_modules", "@opencode", `cli-${platform}-${process.arch}`, "bin", executable)
}

async function request<T>(base: string, method: string, path: string, body?: unknown): Promise<T> {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: {
      authorization: `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await response.text()
  if (!response.ok) throw Object.assign(new Error(`${method} ${path}: HTTP ${response.status}: ${text}`), { status: response.status })
  if (!text) return undefined as T
  const envelope = JSON.parse(text) as { data: T }
  return envelope.data
}

async function waitFor<T>(operation: () => Promise<T | undefined>, child: { exitCode: number | null }, logs: () => string): Promise<T> {
  const deadline = Date.now() + 30_000
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`OpenCode exited early:\n${logs()}`)
    const result = await operation().catch(() => undefined)
    if (result !== undefined) return result
    await delay(100)
  }
  throw new Error(`Timed out waiting for OpenCode:\n${logs()}`)
}

test("transport integration: delivery, retry and replay between two real OpenCode sessions", { timeout: 90_000 }, async () => {
  const temporary = await realpath(await mkdtemp(join(tmpdir(), "opencode-chat-integration-")))
  const project = join(temporary, "project")
  const data = join(temporary, "xdg-data")
  await mkdir(project, { recursive: true })
  await writeFile(join(project, "opencode.json"), JSON.stringify({ plugins: [root] }))
  const port = await freePort()
  const base = `http://127.0.0.1:${port}`
  const child = spawn(binary(), ["serve", "--hostname", "127.0.0.1", "--port", String(port)], {
    cwd: project,
    env: {
      ...process.env,
      OPENCODE_PASSWORD: password,
      XDG_DATA_HOME: data,
      XDG_CONFIG_HOME: join(temporary, "xdg-config"),
      XDG_CACHE_HOME: join(temporary, "xdg-cache"),
      XDG_STATE_HOME: join(temporary, "xdg-state"),
    },
    stdio: ["ignore", "pipe", "pipe"],
  })
  let output = ""
  child.stdout.on("data", (chunk: Buffer) => { output += chunk.toString() })
  child.stderr.on("data", (chunk: Buffer) => { output += chunk.toString() })
  cleanups.push(async () => {
    if (child.exitCode === null) {
      child.kill("SIGTERM")
      await once(child, "exit")
    }
    await rm(temporary, { recursive: true, force: true })
  })

  await waitFor(async () => {
    await request<unknown[]>(base, "GET", "/api/session")
    return true
  }, child, () => output)
  await waitFor(async () => {
    const plugins = await request<Array<{ id: string; state?: { status?: string } }>>(base, "GET", "/api/plugin")
    return plugins.some((plugin) => plugin.id === "agent.chat" && plugin.state?.status !== "failed") ? true : undefined
  }, child, () => output)

  const sender = await request<SessionInfo>(base, "POST", "/api/session", { title: "integration sender" })
  const target = await request<SessionInfo>(base, "POST", "/api/session", { title: "integration target" })
  assert.equal(sender.projectID, target.projectID)

  const sessionMessages = async (sessionID: string): Promise<ExistingMessage[]> => {
    const path = `/api/session/${encodeURIComponent(sessionID)}`
    const [visible, pending] = await Promise.all([
      request<ExistingMessage[]>(base, "GET", `${path}/message?limit=100`),
      request<ExistingMessage[]>(base, "GET", `${path}/inbox`),
    ])
    return [...visible, ...pending]
  }
  const transport: SessionApi = {
    get: ({ sessionID }) => request<SessionInfo>(base, "GET", `/api/session/${encodeURIComponent(sessionID)}`),
    context: ({ sessionID }) => sessionMessages(sessionID),
    synthetic: (input) => request<ExistingMessage>(base, "POST", `/api/session/${encodeURIComponent(input.sessionID)}/synthetic`, input),
  }
  const messages = async (eventID: string): Promise<ExistingMessage[]> => {
    const id = messageIDFor(eventID)
    const found = (await sessionMessages(target.id)).filter((message) => message.id === id)
    return [...new Map(found.map((message) => [message.id, message])).values()]
  }

  const store = new JournalStore(join(data, "opencode-chat-plugin"))
  const messenger = new Messenger(store, transport)
  const event = { event_id: "evt-real-1", to: target.id, body: "hello from a real sender" }
  await messenger.send(sender.id, event)
  await waitFor(async () => (await messages(event.event_id)).length === 1 ? true : undefined, child, () => output)
  const admitted = await messages(event.event_id)
  assert.equal(admitted[0].type, "synthetic")
  assert.equal(admitted[0].text ?? admitted[0].payload?.text, `[agent-message from ${sender.id} event evt-real-1]\nhello from a real sender`)

  assert.equal((await messenger.send(sender.id, event)).status, "already_admitted")
  assert.equal((await messages(event.event_id)).length, 1)

  const lostReceiptStore = new JournalStore(join(temporary, "lost-receipt"))
  await lostReceiptStore.forProject(sender.projectID).appendEvent({
    id: event.event_id,
    from: sender.id,
    to: target.id,
    type: "message",
    body: event.body,
    reply_to: null,
  })
  await new Messenger(lostReceiptStore, transport).send(sender.id, event)
  assert.equal((await messages(event.event_id)).length, 1)

  const replayStore = new JournalStore(join(temporary, "replay"))
  await replayStore.forProject(sender.projectID).appendEvent({
    id: "evt-real-replay",
    from: sender.id,
    to: target.id,
    type: "message",
    body: "replayed after restart",
    reply_to: null,
  })
  assert.deepEqual(await new Messenger(replayStore, transport).recover(sender.projectID), { admitted: ["evt-real-replay"], failed: [] })
  await waitFor(async () => (await messages("evt-real-replay")).length === 1 ? true : undefined, child, () => output)
  assert.equal((await messages("evt-real-replay")).length, 1)
})
