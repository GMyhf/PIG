import { verify as cryptoVerify, createPublicKey } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { canonicalJsonStringify, sha256Hex } from './utils.js';

export interface VerifyManifestInput {
  manifest: Record<string, unknown>;
  checksums?: Record<string, string> | Map<string, string> | Array<{ path: string; sha256: string }>;
  signatureHex?: string;
  signature?: string | Buffer | Uint8Array;
  publicKeyPem?: string;
  expectedKeyId?: string;
  baseDir?: string;
  files?: Record<string, string | Buffer | Uint8Array>;
}

export interface VerifyManifestResult {
  ok: boolean;
  valid: boolean;
  reasons: string[];
  verifiedFiles: number;
}

export interface CanAutoInstallInput {
  trustTier?: string;
  sandboxTier?: string;
  oldPermissions?: string[];
  grantedPermissions?: string[];
  newPermissions?: string[];
  tofuTrusted?: boolean;
  manifest?: Record<string, unknown>;
}

export interface CanAutoInstallResult {
  ok: boolean;
  reasons: string[];
  addedPermissions: string[];
  permissionsDiff: string[];
}

export interface PackageVerifierOptions {
  officialPublicKeys?: string[] | Record<string, string>;
  tofuStore?: Map<string, string>;
}

function stripSignature(manifest: Record<string, unknown>): Record<string, unknown> {
  const copy: Record<string, unknown> = { ...manifest };
  delete copy.signature;
  delete copy.signatureHex;
  return copy;
}

function decodeSignature(input: VerifyManifestInput): Buffer | null {
  const sig = input.signatureHex ?? input.signature;
  if (!sig) return null;
  if (Buffer.isBuffer(sig) || sig instanceof Uint8Array) return Buffer.from(sig);
  const trimmed = sig.trim();
  if (/^[0-9a-fA-F]+$/.test(trimmed) && trimmed.length % 2 === 0) {
    return Buffer.from(trimmed, 'hex');
  }
  try {
    return Buffer.from(trimmed, 'base64');
  } catch {
    return null;
  }
}

function normalizeChecksums(
  input: VerifyManifestInput,
): Record<string, string> {
  let raw = input.checksums ?? (input.manifest.checksums as any) ?? (input.manifest.files as any);
  if (raw && typeof raw === 'object' && !Array.isArray(raw) && raw.files && typeof raw.files === 'object') {
    raw = raw.files;
  }
  const out: Record<string, string> = {};
  if (!raw) return out;
  if (raw instanceof Map) {
    for (const [k, v] of raw.entries()) out[k] = String(v);
  } else if (Array.isArray(raw)) {
    for (const entry of raw) {
      if (entry && typeof entry.path === 'string' && typeof entry.sha256 === 'string') {
        out[entry.path] = entry.sha256;
      }
    }
  } else if (typeof raw === 'object') {
    for (const [k, v] of Object.entries(raw)) {
      if (typeof v === 'string') out[k] = v;
    }
  }
  return out;
}

function cleanSha(s: string): string {
  return s.replace(/^sha256:/i, '').toLowerCase();
}

export class PackageVerifier {
  readonly officialPublicKeys: Set<string> | null;
  readonly tofuStore: Map<string, string>;

  constructor(opts: PackageVerifierOptions = {}) {
    if (opts.officialPublicKeys) {
      const keys = Array.isArray(opts.officialPublicKeys)
        ? opts.officialPublicKeys
        : Object.values(opts.officialPublicKeys);
      this.officialPublicKeys = new Set(keys.map((k) => sha256Hex(k)));
    } else {
      this.officialPublicKeys = null;
    }
    this.tofuStore = opts.tofuStore ?? new Map<string, string>();
  }

  verifyTofuKey(keyId: string, publicKeyPem: string): { ok: boolean; reason?: string } {
    const fp = sha256Hex(publicKeyPem);
    const existing = this.tofuStore.get(keyId);
    if (!existing) {
      this.tofuStore.set(keyId, fp);
      return { ok: true };
    }
    if (existing !== fp) {
      return { ok: false, reason: 'TOFU key fingerprint mismatch for known keyId (public key changed)' };
    }
    return { ok: true };
  }

  verifyPackageManifest(input: VerifyManifestInput): VerifyManifestResult {
    return verifyManifestImpl(input, this);
  }

  canAutoInstall(
    inputOrManifest: CanAutoInstallInput | Record<string, unknown>,
    maybeOpts?: CanAutoInstallInput,
  ): CanAutoInstallResult {
    return canAutoInstallImpl(inputOrManifest, maybeOpts);
  }

  static verifyPackageManifest(input: VerifyManifestInput): VerifyManifestResult {
    return verifyManifestImpl(input, new PackageVerifier());
  }

  static canAutoInstall(
    inputOrManifest: CanAutoInstallInput | Record<string, unknown>,
    maybeOpts?: CanAutoInstallInput,
  ): CanAutoInstallResult {
    return canAutoInstallImpl(inputOrManifest, maybeOpts);
  }
}

function verifyManifestImpl(input: VerifyManifestInput, self: PackageVerifier): VerifyManifestResult {
  const reasons: string[] = [];
  let verifiedFiles = 0;
  let signatureOk = false;

  if (!input.manifest || typeof input.manifest !== 'object') {
    reasons.push('manifest 缺失或不是对象');
    return { ok: false, valid: false, reasons, verifiedFiles };
  }
  if (!input.publicKeyPem || typeof input.publicKeyPem !== 'string') {
    reasons.push('缺少 publicKeyPem');
  } else {
    if (input.expectedKeyId && (input.manifest.keyId || input.manifest.signingKeyId)) {
      const mk = (input.manifest.keyId ?? input.manifest.signingKeyId) as string;
      if (mk !== input.expectedKeyId) {
        reasons.push(`keyId 不匹配: 期望 ${input.expectedKeyId}，实际 ${mk}`);
      }
    }
    if (self.officialPublicKeys && !self.officialPublicKeys.has(sha256Hex(input.publicKeyPem))) {
      reasons.push('公钥不在 Official 钉扎公钥白名单中');
    }
    const sigBuf = decodeSignature(input);
    if (!sigBuf || sigBuf.length === 0) {
      reasons.push('缺少有效签名 signatureHex/signature');
    } else {
      try {
        const keyObj = createPublicKey(input.publicKeyPem);
        const payload = Buffer.from(canonicalJsonStringify(stripSignature(input.manifest)), 'utf8');
        signatureOk = cryptoVerify(null, payload, keyObj, sigBuf);
        if (!signatureOk) reasons.push('Ed25519 Manifest 签名验证失败');
      } catch {
        signatureOk = false;
        reasons.push('Ed25519 公钥或签名格式无效');
      }
    }
  }

  const checksums = normalizeChecksums(input);
  for (const [fileRel, expectedRaw] of Object.entries(checksums)) {
    const expected = cleanSha(expectedRaw);
    if (!/^[0-9a-f]{64}$/.test(expected)) {
      reasons.push(`文件 ${fileRel} 的 SHA-256 格式无效`);
      continue;
    }
    let content: Buffer | undefined;
    if (input.files && Object.prototype.hasOwnProperty.call(input.files, fileRel)) {
      content = Buffer.isBuffer(input.files[fileRel]) ? (input.files[fileRel] as Buffer) : Buffer.from(input.files[fileRel] as any);
    } else if (input.baseDir) {
      const full = path.resolve(input.baseDir, fileRel);
      if (fs.existsSync(full) && fs.statSync(full).isFile()) {
        content = fs.readFileSync(full);
      } else {
        reasons.push(`清单文件不存在: ${fileRel}`);
        continue;
      }
    }
    if (content) {
      const actual = sha256Hex(content);
      if (actual !== expected) {
        reasons.push(`文件哈希不匹配: ${fileRel}`);
      } else {
        verifiedFiles++;
      }
    }
  }

  const ok = reasons.length === 0 && signatureOk;
  return { ok, valid: ok, reasons, verifiedFiles };
}

function canAutoInstallImpl(
  inputOrManifest: CanAutoInstallInput | Record<string, unknown>,
  maybeOpts?: CanAutoInstallInput,
): CanAutoInstallResult {
  let trustTier: string | undefined;
  let sandboxTier: string | undefined;
  let granted: string[];
  let next: string[];
  let tofuTrusted: boolean | undefined;

  if (maybeOpts) {
    const manifest = (inputOrManifest ?? {}) as Record<string, any>;
    trustTier = maybeOpts.trustTier ?? (manifest.trustTier as string | undefined);
    sandboxTier = maybeOpts.sandboxTier ?? (manifest.sandboxTier as string | undefined);
    granted = maybeOpts.grantedPermissions ?? maybeOpts.oldPermissions ?? [];
    next = maybeOpts.newPermissions ?? [];
    tofuTrusted = maybeOpts.tofuTrusted;
  } else {
    const o = (inputOrManifest ?? {}) as CanAutoInstallInput;
    const m = (o.manifest ?? {}) as Record<string, unknown>;
    trustTier = o.trustTier ?? (m.trustTier as string | undefined);
    sandboxTier = o.sandboxTier ?? (m.sandboxTier as string | undefined);
    granted = o.grantedPermissions ?? o.oldPermissions ?? [];
    next = o.newPermissions ?? [];
    tofuTrusted = o.tofuTrusted;
  }

  const reasons: string[] = [];
  const tierNorm = String(trustTier ?? '').toLowerCase().replace(/[\s_-]/g, '');

  if (tierNorm === 'aigenerated' || tierNorm === 'localaigenerated') {
    reasons.push('AI Generated 来源一律不允许自动安装，必须人工审核确认');
  } else if (trustTier === 'Official' || trustTier === 'official') {
    // Official pinned source is trusted.
  } else if (trustTier === 'Community' || trustTier === 'community') {
    if (tofuTrusted === false) {
      reasons.push('Community 来源尚未完成 TOFU 信任确认');
    }
  } else {
    reasons.push(`不可信的来源级别: ${String(trustTier ?? 'unknown')}`);
  }

  if (String(sandboxTier ?? '').toUpperCase() === 'P') {
    reasons.push('sandboxTier 为 P 的插件存在原生/子进程风险，一律需人工审批');
  }

  const grantedSet = new Set(Array.isArray(granted) ? granted : []);
  const added = Array.from(new Set((Array.isArray(next) ? next : []).filter((p) => !grantedSet.has(p))));
  if (added.length > 0) {
    reasons.push(`权限差集非空（新增权限需人工审批）: ${added.join(', ')}`);
  }

  return { ok: reasons.length === 0, reasons, addedPermissions: added, permissionsDiff: added };
}
