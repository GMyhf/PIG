import fs from 'node:fs';
import path from 'node:path';
import type { ConnectorModule, ConnectorResult } from '../types.js';

export interface FileLocalConnectorOptions {
  allowedRoots?: string[];
}

function realOrResolved(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

function isInsideRoot(target: string, root: string): boolean {
  const rel = path.relative(root, target);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

export function createFileLocalConnector(opts: FileLocalConnectorOptions = {}): ConnectorModule {
  const baseRoots = (opts.allowedRoots && opts.allowedRoots.length > 0
    ? opts.allowedRoots
    : [process.cwd()]
  ).map((r) => realOrResolved(path.resolve(r)));

  const spec = {
    contractVersion: '1.0' as const,
    connectorId: 'file-local',
    kind: 'file' as const,
    sandboxTier: 'N' as const,
    platforms: ['win32', 'linux', 'darwin'],
    capabilities: ['connector.file-local.read_text', 'connector.file-local.list_dir', 'connector.file-local.write_text'],
    auth: { authType: 'none' as const, credentialSlots: [] },
    operations: [
      {
        opId: 'read_text',
        description: '读取白名单目录内的文本文件',
        riskClass: 'read_only' as const,
        requiredPermissions: ['file:read'],
        idempotent: true,
        networkDependency: 'offline_capable' as const,
        timeoutMsDefault: 10_000,
      },
      {
        opId: 'list_dir',
        description: '列出白名单目录内的目录项',
        riskClass: 'read_only' as const,
        requiredPermissions: ['file:read'],
        idempotent: true,
        networkDependency: 'offline_capable' as const,
        timeoutMsDefault: 10_000,
      },
      {
        opId: 'write_text',
        description: '写入白名单目录内的文本文件',
        riskClass: 'local_write' as const,
        requiredPermissions: ['file:write'],
        idempotent: false,
        networkDependency: 'offline_capable' as const,
        timeoutMsDefault: 10_000,
      },
    ],
    events: [],
    errorTaxonomy: {
      FORBIDDEN: { retryable: false, userActionHint: '调整路径到 allowedRoots 白名单内' },
      FILE_NOT_FOUND: { retryable: false },
      WRITE_ERROR: { retryable: true },
    },
    riskClass: 'read_only' as const,
    networkDependency: 'offline_capable' as const,
  };

  const forbidden = (msg: string): ConnectorResult => ({
    ok: false,
    error: { code: 'FORBIDDEN', retryable: false, messageSafe: msg },
  });

  return {
    spec,
    async execute(ctx, opId, input: any): Promise<ConnectorResult> {
      const rawRoots: string[] = (
        Array.isArray(ctx?.allowedRoots) && ctx.allowedRoots.length > 0
          ? ctx.allowedRoots
          : Array.isArray(input?.allowedRoots) && input.allowedRoots.length > 0
            ? input.allowedRoots
            : baseRoots
      );
      const roots: string[] = rawRoots.map((r: string) => realOrResolved(path.resolve(String(r))));

      const rawPath = input?.path ?? input?.filePath ?? input?.dir ?? (typeof input === 'string' ? input : undefined);
      if (typeof rawPath !== 'string' || !rawPath) {
        return {
          ok: false,
          error: { code: 'INVALID_ARGUMENT', retryable: false, messageSafe: '缺少 path 参数' },
        };
      }

      const resolved = path.resolve(rawPath);
      // Reject obvious traversal outside roots before filesystem access as well.
      const lexicallyAllowed = roots.some((r) => isInsideRoot(resolved, r));
      if (!lexicallyAllowed) {
        return forbidden('路径越界：目标路径不在 allowedRoots 白名单目录内');
      }

      if (opId === 'read_text' || opId === 'list_dir') {
        let real: string;
        try {
          real = fs.realpathSync(resolved);
        } catch {
          return {
            ok: false,
            error: { code: 'FILE_NOT_FOUND', retryable: false, messageSafe: '目标文件或目录不存在' },
          };
        }
        if (!roots.some((r) => isInsideRoot(real, r))) {
          return forbidden('路径越界：真实路径不在 allowedRoots 白名单目录内');
        }
        try {
          if (opId === 'read_text') {
            const stat = fs.statSync(real);
            if (!stat.isFile()) {
              return {
                ok: false,
                error: { code: 'INVALID_ARGUMENT', retryable: false, messageSafe: '目标路径不是文件' },
              };
            }
            const content = fs.readFileSync(real, 'utf8');
            return {
              ok: true,
              output: { path: real, content, text: content, size: Buffer.byteLength(content, 'utf8') },
              meta: { fetchedAt: new Date().toISOString(), untrustedContent: true },
            };
          }
          const items = fs.readdirSync(real, { withFileTypes: true }).map((d) => ({
            name: d.name,
            isDirectory: d.isDirectory(),
            isFile: d.isFile(),
          }));
          return {
            ok: true,
            output: { path: real, entries: items.map((i) => i.name), items },
            meta: { fetchedAt: new Date().toISOString() },
          };
        } catch {
          return {
            ok: false,
            error: { code: 'UPSTREAM_ERROR', retryable: true, messageSafe: '读取本地文件失败' },
          };
        }
      }

      if (opId === 'write_text') {
        const content = typeof input?.content === 'string' ? input.content : input?.text;
        if (typeof content !== 'string') {
          return {
            ok: false,
            error: { code: 'INVALID_ARGUMENT', retryable: false, messageSafe: 'write_text 需要字符串 content' },
          };
        }
        let candidate = resolved;
        try {
          if (fs.existsSync(resolved)) {
            candidate = fs.realpathSync(resolved);
          } else {
            const realParent = fs.realpathSync(path.dirname(resolved));
            candidate = path.join(realParent, path.basename(resolved));
          }
        } catch {
          return {
            ok: false,
            error: { code: 'FILE_NOT_FOUND', retryable: false, messageSafe: '目标父目录不存在' },
          };
        }
        if (!roots.some((r) => isInsideRoot(candidate, r))) {
          return forbidden('路径越界：写入路径不在 allowedRoots 白名单目录内');
        }
        try {
          fs.writeFileSync(candidate, content, 'utf8');
          return {
            ok: true,
            output: { path: candidate, bytesWritten: Buffer.byteLength(content, 'utf8') },
            meta: { fetchedAt: new Date().toISOString() },
          };
        } catch {
          return {
            ok: false,
            error: { code: 'WRITE_ERROR', retryable: true, messageSafe: '写入本地文件失败' },
          };
        }
      }

      return {
        ok: false,
        error: { code: 'OP_NOT_FOUND', retryable: false, messageSafe: `未知文件操作: ${opId}` },
      };
    },
  };
}
