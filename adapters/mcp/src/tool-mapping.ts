import { PigException } from '@pig/contract';
import type { CapabilityDescriptor } from '@pig/contract';
import type { McpToolDefinition, McpToolToCapabilityOptions } from './types.js';

export type PigCapabilityToMcpTool = (descriptor: CapabilityDescriptor) => McpToolDefinition;

const DEFAULT_INPUT_SCHEMA: Record<string, unknown> = { type: 'object', properties: {} };

/**
 * Maps an MCP `tools/list` entry into a PIG CapabilityDescriptor.
 * - capabilityId = `mcp.<serverId>.<tool.name>`
 * - networkDependency defaults to 'online_optional' unless tool hints mark it offline-capable
 * - untrustedContent risk hint is attached so Policy can taint external tool outputs
 */
export function mcpToolToCapabilityDescriptor(
  tool: McpToolDefinition,
  opts?: McpToolToCapabilityOptions,
): CapabilityDescriptor {
  if (!tool || typeof tool.name !== 'string' || tool.name.trim() === '') {
    throw new PigException('PIG_INVALID_ARGUMENT', 'MCP tool definition must have a non-empty name', {
      retryable: false,
    });
  }
  const serverId = (opts?.serverId ?? 'default').trim() || 'default';
  const annotations = (tool.annotations ?? {}) as Record<string, unknown>;

  let networkDependency = opts?.networkDependency;
  if (!networkDependency) {
    if (
      tool['networkDependency'] === 'offline_capable' ||
      annotations['offlineCapable'] === true ||
      annotations['localOnly'] === true ||
      tool['localOnly'] === true
    ) {
      networkDependency = 'offline_capable';
    } else {
      networkDependency = 'online_optional';
    }
  }

  const readOnly = annotations['readOnlyHint'] === true;
  const destructive = annotations['destructiveHint'] === true;
  const inputSchema =
    tool.inputSchema && typeof tool.inputSchema === 'object' && !Array.isArray(tool.inputSchema)
      ? (tool.inputSchema as Record<string, unknown>)
      : { ...DEFAULT_INPUT_SCHEMA };

  return {
    capabilityId: `mcp.${serverId}.${tool.name}`,
    version: typeof tool['version'] === 'string' ? (tool['version'] as string) : '1.0.0',
    description: typeof tool.description === 'string' ? tool.description : '',
    inputSchema,
    networkDependency,
    supportsOffline: networkDependency === 'offline_capable',
    tags: ['mcp', 'external', `mcp-server:${serverId}`],
    riskClass: readOnly && !destructive ? 'read_only' : 'external_side_effect',
    untrustedContent: true,
    owner: { kind: 'mcp_server', id: serverId },
    resourceHints: {
      untrustedContent: true,
      untrustedSource: `mcp:${serverId}:${tool.name}`,
      policyTaint: 'untrusted_external_content',
      mcpServerId: serverId,
      mcpToolName: tool.name,
      riskNotice: 'External MCP tool output is untrusted content and must be tainted in Policy',
    },
  };
}

/**
 * Reversible, MCP-safe tool name encoding for PIG capabilityIds.
 * Only [A-Za-z0-9-] pass through unescaped; everything else (including '.', '_') becomes `_u<hex>_`.
 */
export function encodeCapabilityIdToToolName(capabilityId: string): string {
  const encoded = capabilityId.replace(/[^A-Za-z0-9-]/g, (ch) => {
    const hex = ch.codePointAt(0)!.toString(16).padStart(4, '0');
    return `_u${hex}_`;
  });
  if (encoded.length <= 128) return encoded;
  // Extremely long capabilityIds: keep deterministic prefix + fnv1a hash; bridge keeps lookup map too.
  let h = 0x811c9dc5;
  for (let i = 0; i < capabilityId.length; i++) {
    h ^= capabilityId.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return `${encoded.slice(0, 110)}_${(h >>> 0).toString(16)}`;
}

export function decodeToolNameToCapabilityId(toolName: string): string {
  return toolName.replace(/_u([0-9a-fA-F]{4,6})_/g, (_, hex: string) => String.fromCodePoint(parseInt(hex, 16)));
}

/** Convert a PIG CapabilityDescriptor into an MCP tool definition. */
export const PigCapabilityToMcpTool: PigCapabilityToMcpTool = (descriptor: CapabilityDescriptor): McpToolDefinition => {
  if (!descriptor || typeof descriptor.capabilityId !== 'string' || !descriptor.capabilityId) {
    throw new PigException('PIG_INVALID_ARGUMENT', 'CapabilityDescriptor requires capabilityId', { retryable: false });
  }
  const desc = descriptor as CapabilityDescriptor & { description?: unknown };
  const inputSchema =
    descriptor.inputSchema && typeof descriptor.inputSchema === 'object' && !Array.isArray(descriptor.inputSchema)
      ? descriptor.inputSchema
      : { ...DEFAULT_INPUT_SCHEMA };
  return {
    name: encodeCapabilityIdToToolName(descriptor.capabilityId),
    description: typeof desc.description === 'string' && desc.description ? desc.description : descriptor.capabilityId,
    inputSchema,
    annotations: {
      title: descriptor.capabilityId,
      readOnlyHint: descriptor.riskClass === 'read_only',
    },
  };
};
