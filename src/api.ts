export interface SessionInfo {
  id: string
  projectID: string
  title?: string
}

export interface SyntheticInput {
  sessionID: string
  id: string
  text: string
  description: string
  metadata: Record<string, string | null>
  delivery: "queue"
}

export interface ExistingMessage {
  id: string
  time: { created: number }
  type: string
  text?: string
  metadata?: Record<string, unknown>
}

export interface SyntheticMessage {
  id: string
  sessionID: string
  type: string
  payload: {
    text?: string
    description?: string
    metadata?: Record<string, unknown>
  }
}

export interface SessionApi {
  get(input: { sessionID: string }): Promise<SessionInfo>
  context(input: { sessionID: string }): Promise<ExistingMessage[]>
  synthetic(input: SyntheticInput): Promise<SyntheticMessage>
}

export interface ToolContext {
  sessionID: string
}

export interface ToolDefinition {
  name: string
  description: string
  input: Record<string, unknown>
  options: Record<string, unknown>
  execute(input: unknown, context: ToolContext): Promise<{ content: string }>
}

export interface ToolEditor {
  namespace(input: { name: string; description: string }): void
  add(tool: ToolDefinition): void
}

export interface ContextEvent {
  sessionID: string
  system: Array<{ type: "text"; text: string }>
}

export interface PluginContext {
  location: { project: { id: string } }
  tool: {
    transform(register: (editor: ToolEditor) => void): Promise<void>
  }
  session: SessionApi & {
    list(input: { project: string; archived: boolean }): Promise<{ data: SessionInfo[] }>
    hook(name: "context", callback: (event: ContextEvent) => void): Promise<void> | void
  }
}
