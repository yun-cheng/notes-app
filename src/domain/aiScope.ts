/** What an AI app's connection reaches: the notes open to AI, or the reports people send, never both. */
export type AiScope = 'notes' | 'reports';

/** Where the reports' MCP server is; the notes' is `/api/mcp`. */
export const REPORTS_MCP = '/api/mcp/reports';

/** What an AI app asks for: by the server it named (`resource`), else by the scopes it lists. The notes unless it's plainly the reports. */
export function askedScope({ resource, scope }: { resource?: string | null; scope?: string | null }): AiScope {
  if (resource) return resource.replace(/\/+$/, '').endsWith(REPORTS_MCP) ? 'reports' : 'notes';
  return scope?.trim() === 'reports' ? 'reports' : 'notes';
}
