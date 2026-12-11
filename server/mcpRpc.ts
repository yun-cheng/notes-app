/** JSON-RPC for an MCP server over Streamable HTTP, answering each POST with plain JSON (no streams). */

export type Json = Record<string, unknown>;

export const PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];

/** What went wrong, in words the AI app reads and can act on. */
export class ToolError extends Error {}

export type Content = { type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string };

export interface McpServer<T extends { name: string; title: string; description: string; inputSchema: Json }> {
  name: string;
  instructions: string;
  tools: readonly T[];
  /** What a tool does, as hints to the AI app. */
  hints: (tool: T) => Json;
  call: (tool: T, args: Json) => Promise<Content[]>;
}

const rpcError = (id: unknown, code: number, message: string) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message } });

/** The answer to one message, or null for a notification, which has none. */
export async function answerMcp<T extends { name: string; title: string; description: string; inputSchema: Json }>(server: McpServer<T>, message: unknown): Promise<Json | null> {
  if (Array.isArray(message)) return rpcError(null, -32600, 'Batches are not supported');
  const msg = message && typeof message === 'object' ? (message as { jsonrpc?: unknown; id?: unknown; method?: unknown; params?: unknown }) : undefined;
  if (!msg || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
    return msg && 'result' in msg ? null : rpcError(msg?.id, -32600, 'Invalid request');
  }
  if (msg.id === undefined) return null; // A notification, such as notifications/initialized.
  if (msg.params !== undefined && (typeof msg.params !== 'object' || msg.params === null || Array.isArray(msg.params))) {
    return rpcError(msg.id, -32602, 'Invalid params');
  }
  const params = (msg.params ?? {}) as Json;
  const reply = (result: Json) => ({ jsonrpc: '2.0', id: msg.id, result });

  switch (msg.method) {
    case 'initialize': {
      const asked = typeof params.protocolVersion === 'string' ? params.protocolVersion : '';
      return reply({
        protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0],
        capabilities: { tools: { listChanged: false } },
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
      const tool = server.tools.find((t) => t.name === params.name);
      if (!tool) return rpcError(msg.id, -32602, `Unknown tool: ${String(params.name)}`);
      const args = (params.arguments ?? {}) as Json;
      if (typeof args !== 'object' || Array.isArray(args)) return rpcError(msg.id, -32602, 'Arguments must be an object');
      try {
        return reply({ content: await server.call(tool, args) });
      } catch (err) {
        if (err instanceof ToolError) return reply({ content: [{ type: 'text', text: err.message }], isError: true });
        throw err;
      }
    }
    default:
      return rpcError(msg.id, -32601, `Method not found: ${msg.method}`);
  }
}
