/** JSON-RPC for an MCP server over Streamable HTTP, answering each POST with plain JSON (no streams). */

export type Json = Record<string, unknown>;

export const PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];

/** What went wrong, in words the AI app reads and can act on. */
export class ToolError extends Error {}

/** Raised when a requested MCP resource URI does not exist or is closed to the caller. */
export class ResourceNotFoundError extends Error {}

export type Content = { type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string };

export interface PromptArgument {
  name: string;
  description?: string;
  required?: boolean;
}

export interface PromptDef {
  name: string;
  title?: string;
  description: string;
  arguments?: readonly PromptArgument[];
}

export interface PromptMessage {
  role: 'user' | 'assistant';
  content: Content;
}

export interface PromptResult {
  description?: string;
  messages: PromptMessage[];
}

export interface ResourceDef {
  uri: string;
  name: string;
  title?: string;
  description?: string;
  mimeType?: string;
}

export interface ResourceTemplateDef {
  uriTemplate: string;
  name: string;
  title?: string;
  description?: string;
  mimeType?: string;
}

export interface ResourceContent {
  uri: string;
  mimeType?: string;
  text: string;
}

export interface McpServer<T extends { name: string; title: string; description: string; inputSchema: Json }> {
  name: string;
  instructions: string;
  tools: readonly T[];
  /** What a tool does, as hints to the AI app. */
  hints: (tool: T) => Json;
  call: (tool: T, args: Json) => Promise<Content[]>;
  prompts?: readonly PromptDef[];
  getPrompt?: (name: string, args: Record<string, string>) => Promise<PromptResult>;
  listResources?: () => Promise<ResourceDef[]>;
  resourceTemplates?: readonly ResourceTemplateDef[];
  readResource?: (uri: string) => Promise<ResourceContent[]>;
}

const rpcError = (id: unknown, code: number, message: string) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message } });

const isValidRpcId = (id: unknown): id is string | number | null =>
  id === null || typeof id === 'string' || (typeof id === 'number' && Number.isFinite(id));

/** The answer to one message, or null for a notification, which has none. */
export async function answerMcp<T extends { name: string; title: string; description: string; inputSchema: Json }>(server: McpServer<T>, message: unknown): Promise<Json | null> {
  if (Array.isArray(message)) return rpcError(null, -32600, 'Batches are not supported');
  const msg = message && typeof message === 'object' ? (message as { jsonrpc?: unknown; id?: unknown; method?: unknown; params?: unknown }) : undefined;
  if (!msg || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
    return msg && 'result' in msg ? null : rpcError(isValidRpcId(msg?.id) ? msg?.id : null, -32600, 'Invalid request');
  }
  if (msg.id === undefined) return null; // A notification, such as notifications/initialized.
  if (!isValidRpcId(msg.id)) return rpcError(null, -32600, 'Invalid request id');
  if (msg.params !== undefined && (typeof msg.params !== 'object' || msg.params === null || Array.isArray(msg.params))) {
    return rpcError(msg.id, -32602, 'Invalid params');
  }
  const params = (msg.params ?? {}) as Json;
  const reply = (result: Json) => ({ jsonrpc: '2.0', id: msg.id, result });

  switch (msg.method) {
    case 'initialize': {
      const asked = typeof params.protocolVersion === 'string' ? params.protocolVersion : '';
      const capabilities: Json = { tools: { listChanged: false } };
      if (server.prompts && server.getPrompt) capabilities.prompts = { listChanged: false };
      if ((server.listResources || server.resourceTemplates) && server.readResource) {
        capabilities.resources = { subscribe: false, listChanged: false };
      }
      return reply({
        protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0],
        capabilities,
        serverInfo: { name: server.name, version: '0.1.0' },
        instructions: server.instructions,
      });
    }
    case 'ping':
      return reply({});
    case 'tools/list':
      return reply({
        tools: server.tools.map((t) => ({ name: t.name, title: t.title, description: t.description, inputSchema: t.inputSchema, annotations: server.hints(t) })),
      });
    case 'tools/call': {
      if (typeof params.name !== 'string') return rpcError(msg.id, -32602, '"name" must be a string');
      const tool = server.tools.find((t) => t.name === params.name);
      if (!tool) return rpcError(msg.id, -32602, `Unknown tool: ${params.name.slice(0, 100)}`);
      const rawArgs = params.arguments === undefined ? {} : params.arguments;
      if (typeof rawArgs !== 'object' || rawArgs === null || Array.isArray(rawArgs)) return rpcError(msg.id, -32602, 'Arguments must be an object');
      try {
        return reply({ content: await server.call(tool, rawArgs as Json) });
      } catch (err) {
        if (err instanceof ToolError) return reply({ content: [{ type: 'text', text: err.message }], isError: true });
        console.error(`MCP tool "${tool.name}" failed:`, err);
        return rpcError(msg.id, -32603, 'Internal error');
      }
    }
    case 'prompts/list': {
      if (!server.prompts || !server.getPrompt) return rpcError(msg.id, -32601, `Method not found: ${msg.method}`);
      return reply({ prompts: server.prompts });
    }
    case 'prompts/get': {
      if (!server.prompts || !server.getPrompt) return rpcError(msg.id, -32601, `Method not found: ${msg.method}`);
      if (typeof params.name !== 'string') return rpcError(msg.id, -32602, '"name" must be a string');
      const prompt = server.prompts.find((p) => p.name === params.name);
      if (!prompt) return rpcError(msg.id, -32602, `Unknown prompt: ${params.name.slice(0, 100)}`);
      const rawArgs = params.arguments === undefined ? {} : params.arguments;
      if (typeof rawArgs !== 'object' || rawArgs === null || Array.isArray(rawArgs)) {
        return rpcError(msg.id, -32602, 'Arguments must be an object');
      }
      const args: Record<string, string> = {};
      for (const [k, v] of Object.entries(rawArgs as Json)) {
        if (v === undefined || v === null) continue;
        if (typeof v !== 'string') return rpcError(msg.id, -32602, `Argument "${k}" must be a string`);
        args[k] = v;
      }
      for (const def of prompt.arguments ?? []) {
        if (def.required && !args[def.name]?.trim()) {
          return rpcError(msg.id, -32602, `Missing required argument: ${def.name}`);
        }
      }
      try {
        const res = await server.getPrompt(prompt.name, args);
        return reply({ ...(res.description ? { description: res.description } : {}), messages: res.messages });
      } catch (err) {
        if (err instanceof ToolError) return rpcError(msg.id, -32602, err.message);
        console.error(`MCP prompt "${prompt.name}" failed:`, err);
        return rpcError(msg.id, -32603, 'Internal error');
      }
    }
    case 'resources/list': {
      if (!server.listResources) return rpcError(msg.id, -32601, `Method not found: ${msg.method}`);
      try {
        return reply({ resources: await server.listResources() });
      } catch (err) {
        console.error('MCP resources/list failed:', err);
        return rpcError(msg.id, -32603, 'Internal error');
      }
    }
    case 'resources/templates/list': {
      if (!server.resourceTemplates) return rpcError(msg.id, -32601, `Method not found: ${msg.method}`);
      return reply({ resourceTemplates: server.resourceTemplates });
    }
    case 'resources/read': {
      if (!server.readResource) return rpcError(msg.id, -32601, `Method not found: ${msg.method}`);
      if (typeof params.uri !== 'string' || !params.uri.trim()) {
        return rpcError(msg.id, -32602, '"uri" must be a non-empty string');
      }
      try {
        return reply({ contents: await server.readResource(params.uri) });
      } catch (err) {
        if (err instanceof ResourceNotFoundError) return rpcError(msg.id, -32002, err.message);
        if (err instanceof ToolError) return rpcError(msg.id, -32602, err.message);
        console.error('MCP resources/read failed:', err);
        return rpcError(msg.id, -32603, 'Internal error');
      }
    }
    default:
      return rpcError(msg.id, -32601, `Method not found: ${msg.method}`);
  }
}
