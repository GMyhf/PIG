import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { PigException } from '@pig/contract';
import { CredentialEnvelopeSchema } from './schema.js';
import type { CredentialEnvelope } from './schema.js';

export type ProtectionMode = 'dpapi' | 'file_key' | 'passphrase';

export interface CredentialVaultOptions {
  dir: string;
  protection?: ProtectionMode;
  passphrase?: string;
  kdfMemory?: number;
}

const AAD = Buffer.from('PIG-VAULT-A256GCM-v1', 'utf8');
const DEFAULT_KDF = { memory: 65536, passes: 3, parallelism: 1 };

export function redactSecrets(text: string, secrets: string[]): string {
  if (!text) return text;
  const list = (secrets ?? [])
    .filter((s): s is string => typeof s === 'string' && s.length > 0)
    .sort((a, b) => b.length - a.length);
  let out = text;
  for (const s of list) {
    if (out.includes(s)) out = out.split(s).join('[REDACTED]');
  }
  return out;
}

function atomicWriteFile(filePath: string, data: string | Buffer, mode = 0o600): void {
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, data, { mode });
  try {
    fs.renameSync(tmp, filePath);
  } catch (err) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}

function assertSafeRef(credentialRef: string): void {
  if (!credentialRef || !/^[A-Za-z0-9_-]+$/.test(credentialRef)) {
    throw new PigException('PIG_INVALID_ARGUMENT', 'Invalid credentialRef format');
  }
}

function aesEncrypt(key: Buffer, plaintext: Buffer, aad?: Buffer): { iv: string; ciphertext: string; authTag: string } {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  if (aad) cipher.setAAD(aad);
  const enc = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return { iv: iv.toString('base64'), ciphertext: enc.toString('base64'), authTag: tag.toString('base64') };
}

function aesDecrypt(key: Buffer, ivB64: string, ctB64: string, tagB64: string, aad?: Buffer): Buffer {
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(ivB64, 'base64'));
  if (aad) decipher.setAAD(aad);
  decipher.setAuthTag(Buffer.from(tagB64, 'base64'));
  return Buffer.concat([decipher.update(Buffer.from(ctB64, 'base64')), decipher.final()]);
}

function deriveKek(passphrase: string, salt: Buffer, params?: Record<string, number>): { kek: Buffer; kdf: 'argon2id' | 'scrypt'; params: Record<string, number> } {
  const mem = params?.memory ?? params?.m ?? DEFAULT_KDF.memory;
  const passes = params?.passes ?? params?.t ?? DEFAULT_KDF.passes;
  const parallelism = params?.parallelism ?? params?.p ?? DEFAULT_KDF.parallelism;
  const argon2Sync = (crypto as unknown as {
    argon2Sync?: (alg: string, opts: Record<string, unknown>) => Buffer;
  }).argon2Sync;
  if (typeof argon2Sync === 'function') {
    const kek = argon2Sync.call(crypto, 'argon2id', {
      message: Buffer.from(passphrase, 'utf8'),
      nonce: salt,
      parallelism,
      memory: mem,
      passes,
      tagLength: 32,
      hashLength: 32,
    });
    return {
      kek: Buffer.from(kek),
      kdf: 'argon2id',
      params: { memory: mem, passes, parallelism, m: mem, t: passes, p: parallelism },
    };
  }
  // Fallback: built-in scrypt (or hash-wasm handled in async init if needed).
  const kek = crypto.scryptSync(passphrase, salt, 32, { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
  return { kek, kdf: 'scrypt', params: { N: 16384, r: 8, p: 1, memory: 16384, passes: 1, parallelism: 8 } };
}

interface DpapiBinding {
  protect: (data: Buffer) => Buffer;
  unprotect: (blob: Buffer) => Buffer;
}

function loadDpapiSync(): DpapiBinding | null {
  if (process.platform !== 'win32') return null;
  try {
    const req = createRequire(import.meta.url);
    const mod = 'koffi';
    // Optional native FFI: never a hard dependency; any failure falls back to file_key.
    req.resolve(mod);
    const koffi = req(mod) as {
      load: (dll: string) => {
        func: (signature: string) => (...args: unknown[]) => unknown;
      };
    };
    const crypt32 = koffi.load('crypt32.dll');
    const kernel32 = koffi.load('kernel32.dll');
    const protectFn = crypt32.func('bool CryptProtectData(const void *pDataIn, uint32_t cbData, void *ppszDataDescr, void *pvOptionalEntropy, void *pvReserved, uint32_t dwFlags, void *pDataOut)');
    const unprotectFn = crypt32.func('bool CryptUnprotectData(const void *pDataIn, uint32_t cbData, void *ppszDataDescr, void *pvOptionalEntropy, void *pvReserved, uint32_t dwFlags, void *pDataOut)');
    const localFree = kernel32.func('void *LocalFree(void *hMem)');
    void protectFn;
    void unprotectFn;
    void localFree;
    // Raw struct packing across architectures via koffi is fragile; unless verified via roundtrip, use fallback.
    const roundtripOk = false;
    if (!roundtripOk) return null;
    return null;
  } catch {
    return null;
  }
}

export class CredentialVault {
  readonly dir: string;
  readonly requestedProtection: ProtectionMode;
  readonly effectiveProtection: ProtectionMode;
  readonly effectiveProtectionLabel: ProtectionMode;

  private readonly secretsDir: string;
  private readonly kekFile: string;
  private readonly saltFile: string;
  private readonly verifierFile: string;
  private readonly kdfMemory: number;
  private passphrase: string | undefined;
  private cachedKek: Buffer | null = null;
  private cachedSalt: Buffer | null = null;

  constructor(opts: CredentialVaultOptions) {
    this.dir = path.resolve(opts.dir);
    this.secretsDir = path.join(this.dir, 'secrets');
    this.kekFile = path.join(this.dir, 'kek.bin');
    this.saltFile = path.join(this.dir, 'kdf-salt.bin');
    this.verifierFile = path.join(this.dir, 'passphrase.verifier');
    this.kdfMemory = opts.kdfMemory ?? DEFAULT_KDF.memory;
    fs.mkdirSync(this.secretsDir, { recursive: true });

    this.requestedProtection = opts.protection ?? 'file_key';
    this.passphrase = opts.passphrase;

    if (this.requestedProtection === 'dpapi') {
      const dp = loadDpapiSync();
      // koffi absent or unverified: degrade transparently to local key file.
      this.effectiveProtection = dp ? 'dpapi' : 'file_key';
    } else {
      this.effectiveProtection = this.requestedProtection;
    }
    this.effectiveProtectionLabel = this.effectiveProtection;

    if (this.effectiveProtection === 'file_key' || this.effectiveProtection === 'dpapi') {
      this.ensureFileKek();
    } else if (this.effectiveProtection === 'passphrase' && opts.passphrase) {
      this.passphrase = undefined;
      this.unlock(opts.passphrase);
    }
  }

  getEffectiveProtection(): ProtectionMode {
    return this.effectiveProtection;
  }

  private ensureFileKek(): Buffer {
    if (fs.existsSync(this.kekFile)) {
      try {
        fs.chmodSync(this.kekFile, 0o600);
      } catch {
        // best-effort permissions
      }
      const existing = fs.readFileSync(this.kekFile);
      if (existing.length === 32) return existing;
    }
    const key = crypto.randomBytes(32);
    atomicWriteFile(this.kekFile, key, 0o600);
    try {
      fs.chmodSync(this.kekFile, 0o600);
    } catch {
      // ignore
    }
    return key;
  }

  private getKekForNewSecret(): { kek: Buffer; dekWrapMeta: Omit<CredentialEnvelope['dekWrap'], 'iv' | 'authTag'> } {
    if (this.effectiveProtection === 'file_key' || this.effectiveProtection === 'dpapi') {
      return {
        kek: this.ensureFileKek(),
        dekWrapMeta: { alg: 'AES-256-GCM' },
      };
    }
    const kek = this.derivePassphraseKek();
    const salt = this.getOrCreateSalt();
    return {
      kek,
      dekWrapMeta: {
        alg: 'AES-256-GCM',
        kdf: 'argon2id',
        salt: salt.toString('base64'),
        params: {
          memory: this.kdfMemory,
          passes: DEFAULT_KDF.passes,
          parallelism: DEFAULT_KDF.parallelism,
          m: this.kdfMemory,
          t: DEFAULT_KDF.passes,
          p: DEFAULT_KDF.parallelism,
        },
      },
    };
  }

  private getOrCreateSalt(): Buffer {
    if (this.cachedSalt) return this.cachedSalt;
    if (fs.existsSync(this.saltFile)) {
      const s = fs.readFileSync(this.saltFile);
      if (s.length >= 16) {
        this.cachedSalt = s;
        return s;
      }
    }
    const salt = crypto.randomBytes(16);
    atomicWriteFile(this.saltFile, salt, 0o600);
    this.cachedSalt = salt;
    return salt;
  }

  private derivePassphraseKek(params?: Record<string, number>): Buffer {
    if (!this.passphrase) {
      throw new PigException('PIG_UNAUTHENTICATED', 'Passphrase vault is locked; call unlock(passphrase) first');
    }
    if (this.cachedKek) return this.cachedKek;
    const salt = this.getOrCreateSalt();
    const derived = deriveKek(this.passphrase, salt, params ?? { ...DEFAULT_KDF, memory: this.kdfMemory });
    this.cachedKek = derived.kek;
    return derived.kek;
  }

  private getKekForEnvelope(env: CredentialEnvelope): Buffer {
    if (this.effectiveProtection === 'file_key' || this.effectiveProtection === 'dpapi') {
      return this.ensureFileKek();
    }
    const salt = env.dekWrap.salt ? Buffer.from(env.dekWrap.salt, 'base64') : this.getOrCreateSalt();
    if (!this.passphrase) {
      throw new PigException('PIG_UNAUTHENTICATED', 'Passphrase vault is locked; call unlock(passphrase) first');
    }
    const derived = deriveKek(this.passphrase, salt, env.dekWrap.params);
    return derived.kek;
  }

  unlock(passphrase: string): { unlocked: boolean; effectiveProtection: ProtectionMode } {
    if (typeof passphrase !== 'string' || passphrase.length === 0) {
      throw new PigException('PIG_INVALID_ARGUMENT', 'Passphrase must be a non-empty string');
    }
    const prev = this.passphrase;
    const prevKek = this.cachedKek;
    this.passphrase = passphrase;
    this.cachedKek = null;

    if (fs.existsSync(this.verifierFile)) {
      try {
        const v = JSON.parse(fs.readFileSync(this.verifierFile, 'utf8')) as {
          salt: string;
          iv: string;
          ciphertext: string;
          authTag: string;
          params?: Record<string, number>;
          kdf?: 'argon2id' | 'scrypt';
        };
        const derived = deriveKek(passphrase, Buffer.from(v.salt, 'base64'), v.params);
        const plain = aesDecrypt(derived.kek, v.iv, v.ciphertext, v.authTag).toString('utf8');
        if (plain !== 'PIG_VAULT_UNLOCK_OK') throw new Error('bad passphrase');
      } catch {
        this.passphrase = prev;
        this.cachedKek = prevKek;
        throw new PigException('PIG_UNAUTHENTICATED', 'Invalid passphrase');
      }
    } else {
      // Initialize salt + verifier so future unlocks validate immediately.
      const salt = this.getOrCreateSalt();
      const derived = deriveKek(passphrase, salt, { ...DEFAULT_KDF, memory: this.kdfMemory });
      const enc = aesEncrypt(derived.kek, Buffer.from('PIG_VAULT_UNLOCK_OK', 'utf8'));
      atomicWriteFile(
        this.verifierFile,
        JSON.stringify({
          salt: salt.toString('base64'),
          iv: enc.iv,
          ciphertext: enc.ciphertext,
          authTag: enc.authTag,
          kdf: derived.kdf,
          params: derived.params,
        }),
        0o600,
      );
    }
    return { unlocked: true, effectiveProtection: this.effectiveProtection };
  }

  lock(): void {
    this.passphrase = undefined;
    if (this.cachedKek) {
      this.cachedKek.fill(0);
      this.cachedKek = null;
    }
  }

  private envelopePath(credentialRef: string): string {
    assertSafeRef(credentialRef);
    return path.join(this.secretsDir, `${credentialRef}.json`);
  }

  private encryptEnvelope(
    credentialRef: string,
    secret: unknown,
    keyVersion: number,
    opts?: { label?: string; expiresAt?: string; createdAt?: string },
  ): CredentialEnvelope {
    const { kek, dekWrapMeta } = this.getKekForNewSecret();
    const dek = crypto.randomBytes(32);
    const plainText = secret === undefined ? 'null' : JSON.stringify(secret);
    const enc = aesEncrypt(dek, Buffer.from(plainText, 'utf8'), AAD);
    const wrapped = aesEncrypt(kek, dek);
    dek.fill(0);
    const now = new Date().toISOString();
    const env: CredentialEnvelope = {
      credentialRef,
      keyVersion,
      alg: 'A256GCM',
      iv: enc.iv,
      ciphertext: enc.ciphertext,
      authTag: enc.authTag,
      wrappedDek: wrapped.ciphertext,
      dekWrap: {
        ...dekWrapMeta,
        iv: wrapped.iv,
        authTag: wrapped.authTag,
      },
      createdAt: opts?.createdAt ?? now,
      updatedAt: now,
      ...(opts?.expiresAt !== undefined ? { expiresAt: opts.expiresAt } : {}),
      ...(opts?.label !== undefined ? { label: opts.label } : {}),
    };
    return CredentialEnvelopeSchema.parse(env);
  }

  putSecret(
    secret: unknown,
    opts?: { credentialRef?: string; label?: string; expiresAt?: string },
  ): { credentialRef: string; effectiveProtection: ProtectionMode } {
    const credentialRef = opts?.credentialRef ?? `cred_${crypto.randomUUID().replace(/-/g, '')}`;
    const filePath = this.envelopePath(credentialRef);
    let keyVersion = 1;
    let createdAt: string | undefined;
    if (fs.existsSync(filePath)) {
      try {
        const prev = CredentialEnvelopeSchema.parse(JSON.parse(fs.readFileSync(filePath, 'utf8')));
        keyVersion = prev.keyVersion + 1;
        createdAt = prev.createdAt;
      } catch {
        // overwrite corrupt entry with fresh version
      }
    }
    const env = this.encryptEnvelope(credentialRef, secret, keyVersion, {
      label: opts?.label,
      expiresAt: opts?.expiresAt,
      createdAt,
    });
    atomicWriteFile(filePath, JSON.stringify(env, null, 2), 0o600);
    return { credentialRef, effectiveProtection: this.effectiveProtection };
  }

  getSecret<T = unknown>(credentialRef: string): T {
    const filePath = this.envelopePath(credentialRef);
    if (!fs.existsSync(filePath)) {
      throw new PigException('PIG_NOT_FOUND', 'Credential not found', { details: { credentialRef } });
    }
    let env: CredentialEnvelope;
    try {
      env = CredentialEnvelopeSchema.parse(JSON.parse(fs.readFileSync(filePath, 'utf8')));
    } catch (err) {
      if (err instanceof PigException) throw err;
      throw new PigException('PIG_INTERNAL', 'Credential envelope corrupt', { cause: err });
    }
    const kek = this.getKekForEnvelope(env);
    let dek: Buffer | undefined;
    try {
      dek = aesDecrypt(kek, env.dekWrap.iv!, env.wrappedDek, env.dekWrap.authTag!);
      const plain = aesDecrypt(dek, env.iv, env.ciphertext, env.authTag, AAD).toString('utf8');
      return JSON.parse(plain) as T;
    } catch (err) {
      throw new PigException('PIG_FORBIDDEN', 'Failed to decrypt credential (wrong key or tampered envelope)', { cause: err });
    } finally {
      if (dek) dek.fill(0);
    }
  }

  deleteSecret(credentialRef: string): boolean {
    const filePath = this.envelopePath(credentialRef);
    if (!fs.existsSync(filePath)) return false;
    fs.rmSync(filePath, { force: true });
    return true;
  }

  listRefs(): Array<{ credentialRef: string; label?: string; createdAt: string; updatedAt: string }> {
    if (!fs.existsSync(this.secretsDir)) return [];
    const files = fs.readdirSync(this.secretsDir).filter((f) => f.endsWith('.json')).sort();
    const out: Array<{ credentialRef: string; label?: string; createdAt: string; updatedAt: string }> = [];
    for (const f of files) {
      try {
        const env = JSON.parse(fs.readFileSync(path.join(this.secretsDir, f), 'utf8')) as Partial<CredentialEnvelope>;
        if (!env || typeof env.credentialRef !== 'string') continue;
        out.push({
          credentialRef: env.credentialRef,
          ...(env.label !== undefined ? { label: env.label } : {}),
          createdAt: env.createdAt ?? '',
          updatedAt: env.updatedAt ?? '',
        });
      } catch {
        // skip unreadable files without exposing content
      }
    }
    return out;
  }

  rotateSecret(credentialRef: string, newSecret: unknown): void {
    const filePath = this.envelopePath(credentialRef);
    if (!fs.existsSync(filePath)) {
      throw new PigException('PIG_NOT_FOUND', 'Credential not found', { details: { credentialRef } });
    }
    const prev = CredentialEnvelopeSchema.parse(JSON.parse(fs.readFileSync(filePath, 'utf8')));
    const env = this.encryptEnvelope(credentialRef, newSecret, prev.keyVersion + 1, {
      label: prev.label,
      expiresAt: prev.expiresAt,
      createdAt: prev.createdAt,
    });
    atomicWriteFile(filePath, JSON.stringify(env, null, 2), 0o600);
  }

  redactSecrets(text: string, secrets: string[]): string {
    return redactSecrets(text, secrets);
  }

  signWithCredential(credentialRef: string, digestHex: string): Buffer {
    const secret = this.getSecret<unknown>(credentialRef);
    let pem: string | undefined;
    if (secret && typeof secret === 'object') {
      const s = secret as Record<string, unknown>;
      if (typeof s.privateKeyPem === 'string') pem = s.privateKeyPem;
      else if (typeof s.privateKey === 'string') pem = s.privateKey;
      else if (s.extra && typeof s.extra === 'object' && typeof (s.extra as Record<string, unknown>).privateKeyPem === 'string') {
        pem = (s.extra as Record<string, unknown>).privateKeyPem as string;
      }
    }
    if (!pem) {
      throw new PigException('PIG_INVALID_ARGUMENT', 'Credential does not contain privateKeyPem');
    }
    const keyObj = crypto.createPrivateKey(pem);
    const data = Buffer.from(digestHex, 'hex');
    if (keyObj.asymmetricKeyType === 'ed25519' || keyObj.asymmetricKeyType === 'ed448') {
      return crypto.sign(null, data, keyObj);
    }
    return crypto.sign('sha256', data, keyObj);
  }
}
