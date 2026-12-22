// Genie talks to Twiggy through the very same MCP endpoint external assistants use.
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { config } from '../config.ts';
import { GENIE_INTERNAL_KEY } from '../security.ts';

export interface ToolDef { name: string; description?: string; inputSchema: Record<string, unknown> }
export type ToolOutcome =
  | { ok: true; data: any }
  | { ok: false; error: { code: string; message: string; details?: any } };

export class TwiggyMcpClient {
  private client: Client | null = null;
  private connecting: Promise<Client> | null = null;
  private tools: ToolDef[] | null = null;
  private token: string;
  private url: string;

  constructor(token: string, url = `${config.selfUrl}/mcp`) {
    this.token = token;
    this.url = url;
  }

  private async connect(): Promise<Client> {
    if (this.client) return this.client;
    if (!this.connecting) {
      this.connecting = (async () => {
        const transport = new StreamableHTTPClientTransport(new URL(this.url), {
          requestInit: { headers: { Authorization: `Bearer ${this.token}`, 'X-Genie-Internal': GENIE_INTERNAL_KEY } },
        });
        const c = new Client({ name: 'genie', version: '1.0.0' });
        await c.connect(transport);
        this.client = c;
        return c;
      })().catch((e) => { this.connecting = null; throw e; });
    }
    return this.connecting;
  }

  async listTools(): Promise<ToolDef[]> {
    if (this.tools) return this.tools;
    const c = await this.connect();
    const res = await c.listTools();
    this.tools = res.tools.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema as Record<string, unknown> }));
    return this.tools;
  }

  async call(name: string, args: Record<string, unknown> = {}): Promise<ToolOutcome> {
    const c = await this.connect();
    const res = await c.callTool({ name, arguments: args });
    const text = Array.isArray(res.content) && res.content[0] && (res.content[0] as any).type === 'text'
      ? (res.content[0] as any).text as string : '';
    if (res.isError) {
      try {
        const parsed = JSON.parse(text);
        return { ok: false, error: parsed.error ?? { code: 'TOOL_ERROR', message: text } };
      } catch {
        return { ok: false, error: { code: 'TOOL_ERROR', message: text || 'Tool failed' } };
      }
    }
    return { ok: true, data: res.structuredContent ?? (text ? JSON.parse(text) : {}) };
  }

  async close(): Promise<void> {
    await this.client?.close().catch(() => {});
    this.client = null;
    this.connecting = null;
  }
}
