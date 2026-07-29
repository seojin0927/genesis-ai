/**
 * MCP / external tool config loader (B3) — hardened against SSRF.
 * Loads JSON tool definitions from localStorage and registers them.
 * Endpoints must be https:// or http://127.0.0.1 / localhost only.
 */

import { ToolRegistry, ToolDefinition } from "./agent/toolRegistry";
import { summarizeErrorBody } from "../utils/errorText";

export interface McpToolConfig {
  name: string;
  description: string;
  arguments?: Array<{ name: string; description: string; required?: boolean }>;
  /** http POST endpoint that receives { arguments } and returns text */
  endpoint?: string;
}

export interface McpServerConfig {
  name: string;
  tools?: McpToolConfig[];
}

const BLOCKED_HOSTS = new Set([
  "169.254.169.254",
  "metadata.google.internal",
  "metadata",
]);

function assertSafeEndpoint(endpoint: string): void {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    throw new Error(`Invalid MCP endpoint URL: ${endpoint}`);
  }
  const host = url.hostname.toLowerCase();
  if (BLOCKED_HOSTS.has(host)) {
    throw new Error(`Blocked MCP host: ${host}`);
  }
  const isLocal =
    host === "127.0.0.1" || host === "localhost" || host === "::1";
  if (url.protocol === "https:") {
    return;
  }
  if (url.protocol === "http:" && isLocal) {
    return;
  }
  throw new Error(
    `MCP endpoint must be https:// or http://localhost (got ${url.protocol}//${host})`
  );
}

export class McpConfigService {
  private static loaded = false;
  private static lastError: string | null = null;
  private static endpoints = new Map<string, string>();

  static getLastError(): string | null {
    return this.lastError;
  }

  static isLoaded(): boolean {
    return this.loaded;
  }

  /**
   * Load from localStorage key `genesis-mcp-config` (JSON string of McpServerConfig[]).
   */
  static loadFromLocalStorage(): number {
    this.lastError = null;
    try {
      const raw = localStorage.getItem("genesis-mcp-config");
      if (!raw) {
        this.loaded = false;
        return 0;
      }
      const servers = JSON.parse(raw) as McpServerConfig[];
      return this.registerServers(servers);
    } catch (err: any) {
      this.lastError = err?.message || String(err);
      return 0;
    }
  }

  static registerServers(servers: McpServerConfig[]): number {
    let count = 0;
    for (const server of servers || []) {
      for (const t of server.tools || []) {
        if (!t.name) continue;
        const def: ToolDefinition = {
          name: t.name.startsWith("mcp_") ? t.name : `mcp_${t.name}`,
          description: `[MCP:${server.name}] ${t.description || t.name}`,
          arguments: (t.arguments || []).map((a) => ({
            name: a.name,
            type: "string" as const,
            description: a.description || a.name,
            required: a.required !== false,
          })),
        };
        if (t.endpoint) {
          try {
            assertSafeEndpoint(t.endpoint);
            McpConfigService.endpoints.set(def.name, t.endpoint);
          } catch (err: any) {
            this.lastError = err?.message || String(err);
            console.warn("[McpConfigService] skipped unsafe endpoint:", err);
            continue;
          }
        }
        ToolRegistry.register(def);
        count++;
      }
    }
    this.loaded = count > 0;
    return count;
  }

  static getEndpoint(toolName: string): string | undefined {
    return this.endpoints.get(toolName);
  }

  static async executeHttpTool(
    toolName: string,
    args: Record<string, string>
  ): Promise<string> {
    const endpoint = this.endpoints.get(toolName);
    if (!endpoint) {
      throw new Error(`MCP tool ${toolName} has no HTTP endpoint configured`);
    }
    assertSafeEndpoint(endpoint);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15000);
    try {
      const res = await fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ arguments: args }),
        signal: controller.signal,
      });
      if (!res.ok) {
        throw new Error(`MCP HTTP ${res.status}: ${summarizeErrorBody(await res.text())}`);
      }
      const text = await res.text();
      if (text.length > 200_000) {
        return text.slice(0, 200_000) + "\n…[truncated]";
      }
      return text;
    } finally {
      clearTimeout(timer);
    }
  }
}
