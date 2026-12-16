/** The few MCP methods a tools-only stdio server needs (JSON-RPC 2.0, one message per line). */

export type ToolDefinition = {
  name: string;
  description: string;
  inputSchema: object;
  call(args: Record<string, unknown>): Promise<string>;
};

export type ServerInfo = { name: string; version: string; instructions: string };

type Request = { jsonrpc: '2.0'; id?: number | string; method: string; params?: Record<string, unknown> };
type Response = { jsonrpc: '2.0'; id: number | string; result?: unknown; error?: { code: number; message: string } };

const DEFAULT_PROTOCOL_VERSION = '2025-06-18';

async function callTool(tools: ToolDefinition[], params: Record<string, unknown> = {}): Promise<unknown> {
  const tool = tools.find(({ name }) => name === params.name);
  if (!tool) {
    return { content: [{ type: 'text', text: `Unknown tool ${String(params.name)}` }], isError: true };
  }
  try {
    const text = await tool.call((params.arguments ?? {}) as Record<string, unknown>);
    return { content: [{ type: 'text', text }] };
  } catch (error) {
    return { content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }], isError: true };
  }
}

async function resultOf(request: Request, info: ServerInfo, tools: ToolDefinition[]): Promise<unknown> {
  switch (request.method) {
    case 'initialize':
      return {
        protocolVersion: request.params?.protocolVersion ?? DEFAULT_PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: { name: info.name, version: info.version },
        instructions: info.instructions,
      };
    case 'ping':
      return {};
    case 'tools/list':
      return { tools: tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) };
    case 'tools/call':
      return callTool(tools, request.params);
    default:
      return undefined;
  }
}

/** Answers one message; notifications (no id) get no answer. */
export async function handleMessage(line: string, info: ServerInfo, tools: ToolDefinition[]): Promise<Response | null> {
  const request = JSON.parse(line) as Request;
  if (request.id === undefined) {
    return null;
  }
  const result = await resultOf(request, info, tools);
  return result === undefined
    ? { jsonrpc: '2.0', id: request.id, error: { code: -32601, message: `Method not found: ${request.method}` } }
    : { jsonrpc: '2.0', id: request.id, result };
}
