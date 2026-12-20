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
import type { ExistingMessage, SessionInfo, SyntheticMessage } from "../src/api.ts"
const root = resolve(fileURLToPath(new URL("..", import.meta.url)))
const password = "opencode-chat-integration"
const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup()
  }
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
  return process.env.OPENCODE_BIN
    ?? join(root, "node_modules", "@opencode", `cli-${platform}-${process.arch}`, "bin", executable)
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
  if (!response.ok) {
    throw Object.assign(new Error(`${method} ${path}: HTTP ${response.status}: ${text}`), { status: response.status })
  }
  if (!text) {
    return undefined as T
  }
  const envelope = JSON.parse(text) as { data: T }
  return envelope.data
}

async function waitFor<T>(
  operation: () => Promise<T | undefined>,
  child: { exitCode: number | null },
  logs: () => string,
): Promise<T> {
  const deadline = Date.now() + 30_000
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`OpenCode exited early:\n${logs()}`)
    }
    const result = await operation().catch(() => undefined)
    if (result !== undefined) {
      return result
    }
    await delay(100)
  }
  throw new Error(`Timed out waiting for OpenCode:\n${logs()}`)
}

function modelStub() {
  const received: string[] = []
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const { messages } = await req.json() as { messages: Array<{ role: string, content?: string }> }
      const last = messages.at(-1)
      const text = last?.content ?? ""
      received.push(text)
      const sections = [
        "## Objective",
        "## Requirements",
        "## Decisions",
        "## Work State",
        "### Completed",
        "### Active",
        "### Blocked",
        "## Next Move",
        "## Relevant Files",
        "## Important Context",
      ]
      const summary = messages.some(m => m.content?.includes("<template>"))
        ? sections.join("\n- (none)\n") + "\n- (none)"
        : "done"
      const sender = /\[agent-message from (ses_\w+) event ping\]/.exec(text)?.[1]
      let code: string | undefined
      if (text === "start chat") {
        code = `const peers = JSON.parse(await tools.agent.list({}))
          const peer = peers.find(p => p.title === "integration target")
          return await tools.agent.send({to: peer.id, event_id: "ping", body: "hello"})`
      } else if (text === "create chat") {
        code = `const peer = JSON.parse(await tools.opencode.session.create({ title: "created peer" }))
          return await tools.agent.send({to: peer.sessionID, event_id: "ping", body: "hello"})`
      } else if (sender && last?.role === "user") {
        code = `return await tools.agent.send({to: "${sender}", event_id: "pong", reply_to: "ping", body: "hi"})`
      } else if (last?.role === "user" && text.includes("event pong]")) {
        code = "return await tools.agent.read({})"
      }
      const delta = code
        ? {
            role: "assistant",
            tool_calls: [{
              index: 0,
              id: `call_${received.length}`,
              type: "function",
              function: {
                name: "execute",
                arguments: JSON.stringify({ code }),
              },
            }],
          }
        : { role: "assistant", content: summary }
      const chunk = (delta: object, finish_reason: string | null) => `data: ${JSON.stringify({
        id: "chatcmpl-test",
        object: "chat.completion.chunk",
        created: 123,
        model: "chat",
        choices: [{ index: 0, delta, finish_reason }],
      })}\n\n`
      return new Response(chunk(delta, null) + chunk({}, code ? "tool_calls" : "stop") + "data: [DONE]\n\n", {
        headers: { "content-type": "text/event-stream" },
      })
    },
  })
  cleanups.push(async () => {
    await server.stop(true)
  })
  return { received, url: server.url.origin + "/v1" }
}

async function startServer(modelURL: string, reuse?: string) {
  const temporary = reuse ?? await realpath(await mkdtemp(join(tmpdir(), "opencode-chat-integration-")))
  const project = join(temporary, "project")
  const data = join(temporary, "xdg-data")
  await mkdir(project, { recursive: true })
  await writeFile(join(project, "opencode.json"), JSON.stringify({
    plugins: [root],
    model: "stub/chat",
    permissions: [{ action: "agent_*", resource: "*", effect: "allow" }],
    providers: { stub: {
      name: "Stub",
      env: ["STUB_API_KEY"],
      package: "@opencode/ai/providers/openai-compatible",
      settings: { baseURL: modelURL },
      models: { chat: { name: "Chat" } },
    } },
  }))
  const port = await freePort()
  const base = `http://127.0.0.1:${port}`
  const child = spawn(binary(), ["serve", "--hostname", "127.0.0.1", "--port", String(port)], {
    cwd: project,
    env: {
      PATH: process.env.PATH,
      HOME: temporary,
      STUB_API_KEY: "test",
      OPENCODE_PASSWORD: password,
      XDG_DATA_HOME: data,
      XDG_CONFIG_HOME: join(temporary, "xdg-config"),
      XDG_CACHE_HOME: join(temporary, "xdg-cache"),
      XDG_STATE_HOME: join(temporary, "xdg-state"),
    },
    stdio: ["ignore", "pipe", "pipe"],
  })
  let output = ""
  child.stdout.on("data", (chunk: Buffer) => {
    output += chunk.toString()
  })
  child.stderr.on("data", (chunk: Buffer) => {
    output += chunk.toString()
  })
  cleanups.push(async () => {
    if (child.exitCode === null && child.signalCode === null) {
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
    const plugins = await request<Array<{ id: string, state?: { status?: string } }>>(base, "GET", "/api/plugin")
    return plugins.some(plugin => plugin.id === "agent.chat" && plugin.state?.status !== "failed") ? true : undefined
  }, child, () => output)

  const sender = await request<SessionInfo>(base, "POST", "/api/session", { title: "integration sender" })
  const target = await request<SessionInfo>(base, "POST", "/api/session", { title: "integration target" })
  assert.equal(sender.projectID, target.projectID)

  return { base, sender, target, temporary, child, logs: () => output }
}

test("two agent turns discover a peer, exchange messages and read the reply", { timeout: 60_000 }, async () => {
  const model = modelStub()
  const { base, sender, target, child, logs } = await startServer(model.url)
  await request(base, "POST", `/api/session/${sender.id}/prompt`, { text: "start chat" })
  await waitFor(
    async () => model.received.find(text => text.includes("\"reply_to\":\"ping\"")),
    child,
    () => logs() + JSON.stringify(model.received),
  )
  assert.ok(model.received.some(text => text.includes(`[agent-message from ${sender.id} event ping]\nhello`)))
  assert.ok(model.received.some(text => text.includes(`[agent-message from ${target.id} event pong]\nhi`)))
})

test("an agent creates a peer session and exchanges messages", { timeout: 60_000 }, async () => {
  const model = modelStub()
  const { base, sender, child, logs } = await startServer(model.url)
  await request(base, "POST", `/api/session/${sender.id}/prompt`, { text: "create chat" })
  await waitFor(
    async () => model.received.find(text => text.includes("event pong]")),
    child,
    () => logs() + JSON.stringify(model.received),
  )
  const sessions = await request<Array<SessionInfo & { parentID?: string | null }>>(base, "GET", "/api/session")
  const created = sessions.find(session => session.title === "created peer")
  assert.ok(created)
  assert.equal(created.parentID ?? null, null)
  assert.ok(model.received.some(text => text.includes(`[agent-message from ${sender.id} event ping]\nhello`)))
  assert.ok(model.received.some(text => text.includes(`[agent-message from ${created.id} event pong]\nhi`)))
})

test("OpenCode preserves synthetic IDs and metadata across restart and compaction", { timeout: 90_000 }, async () => {
  const model = modelStub()
  const first = await startServer(model.url)
  const path = `/api/session/${first.target.id}`
  const item = {
    id: "msg_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    text: "hello",
    metadata: { event_id: "test", from: first.sender.id },
    delivery: "queue",
  }
  const queue = (base: string) => request<SyntheticMessage>(base, "POST", path + "/synthetic", item)
  const context = (base: string) => request<ExistingMessage[]>(base, "GET", path + "/context")
  const admitted = await queue(first.base)
  assert.deepEqual(admitted.payload.metadata, item.metadata)
  await waitFor(async () => (await context(first.base)).find(m => m.type === "idle"), first.child, first.logs)
  first.child.kill("SIGTERM")
  await once(first.child, "exit")

  const { base, child, logs } = await startServer(model.url, first.temporary)
  assert.deepEqual((await context(base)).find(m => m.id === item.id)?.metadata, item.metadata)
  await request(base, "POST", path + "/compact", {})
  await waitFor(async () => (await context(base)).find(m =>
    m.type === "compaction" && "status" in m && m.status === "completed"), child, logs)
  assert.ok(!(await context(base)).some(m => m.id === item.id))

  const retried = await queue(base)
  assert.equal(retried.id, item.id)
  assert.deepEqual(retried.payload, admitted.payload)
  const conflict = await request<SyntheticMessage>(base, "POST", path + "/synthetic", { ...item, text: "changed" })
  assert.equal(conflict.payload.text, item.text)
  const history = await request<ExistingMessage[]>(base, "GET", path + "/message")
  assert.deepEqual(history.filter(m => m.id === item.id).map(m => m.metadata), [item.metadata])
})
