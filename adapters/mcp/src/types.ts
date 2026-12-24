import type { CapabilityDescriptor } from '@pig/contract';

export interface McpToolDefinition {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  annotations?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface McpContentItem {
  type: string;
  text?: string;
  data?: string;
  mimeType?: string;
  [key: string]: unknown;
}

export interface McpCallToolResult {
  content?: McpContentItem[];
  structuredContent?: unknown;
  isError?: boolean;
  [key: string]: unknown;
}

export interface McpInitializeResult {
  protocolVersion?: string;
  capabilities?: Record<string, unknown>;
  serverInfo?: { name?: string; version?: string; [key: string]: unknown };
  [key: string]: unknown;
}

export interface McpToolToCapabilityOptions {
  serverId?: string;
  networkDependency?: 'online_optional' | 'offline_capable' | string;
}

/** Converts a PIG CapabilityDescriptor into an MCP tool definition. */
export type PigCapabilityToMcpToolFn = (descriptor: CapabilityDescriptor) => McpToolDefinition;
export type PigCapabilityToMcpTool = PigCapabilityToMcpToolFn;

export interface McpBridgeCapability {
  capabilityId: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
}

export interface McpGatewayInvoker {
  invoke: (id: string, input?: any, opts?: any) => Promise<any>;
}
