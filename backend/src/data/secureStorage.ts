import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

export interface SecretStore {
  getSecret(key: string): Promise<string | null>;
  setSecret(key: string, value: string): Promise<void>;
  deleteSecret(key: string): Promise<boolean>;
  hasSecret(key: string): Promise<boolean>;
  listKeys(): Promise<string[]>;
  clear(): Promise<void>;
  getAccountToken(accountId: string): Promise<string | null>;
  setAccountToken(accountId: string, token: string): Promise<void>;
  deleteAccountToken(accountId: string): Promise<boolean>;
}

export function accountTokenKey(accountId: string): string {
  const trimmed = accountId.trim();
  if (!trimmed) {
    throw new Error('accountId must be a non-empty string');
  }
  return `account:${trimmed}:token`;
}

/**
 * In-memory implementation of SecretStore intended for unit tests and ephemeral runs.
 */
export class InMemorySecretStore implements SecretStore {
  private readonly secrets = new Map<string, string>();

  async getSecret(key: string): Promise<string | null> {
    return this.secrets.get(key) ?? null;
  }

  async setSecret(key: string, value: string): Promise<void> {
    if (!key.trim()) {
      throw new Error('Secret key must be a non-empty string');
    }
    this.secrets.set(key, value);
  }

  async deleteSecret(key: string): Promise<boolean> {
    return this.secrets.delete(key);
  }

  async hasSecret(key: string): Promise<boolean> {
    return this.secrets.has(key);
  }

  async listKeys(): Promise<string[]> {
    return Array.from(this.secrets.keys()).sort();
  }

  async clear(): Promise<void> {
    this.secrets.clear();
  }

  async getAccountToken(accountId: string): Promise<string | null> {
    return this.getSecret(accountTokenKey(accountId));
  }

  async setAccountToken(accountId: string, token: string): Promise<void> {
    return this.setSecret(accountTokenKey(accountId), token);
  }

  async deleteAccountToken(accountId: string): Promise<boolean> {
    return this.deleteSecret(accountTokenKey(accountId));
  }
}

interface EncryptedEnvelope {
  v: 1;
  alg: 'aes-256-gcm';
  iv: string;
  tag: string;
  data: string;
}

export interface FileSecureStorageOptions {
  /** Path to encrypted secrets file (e.g. data/secrets.enc). */
  filePath?: string;
  /** Path to local master key file used only when SOTANO_MASTER_KEY is unset. */
  keyFilePath?: string;
  /** Explicit master key override (32-byte Buffer, 64-char hex, base64, or passphrase). */
  masterKey?: string | Buffer;
  /** Environment variable name to read the master key from (default: SOTANO_MASTER_KEY). */
  envVarName?: string;
}

const AES_ALGORITHM = 'aes-256-gcm';
const IV_LENGTH_BYTES = 12;
const KEY_LENGTH_BYTES = 32;
const KEY_DERIVATION_SALT = 'sotano-secure-storage-master-key-v1';

function normalizeMasterKey(input: string | Buffer): Buffer {
  if (Buffer.isBuffer(input)) {
    if (input.length !== KEY_LENGTH_BYTES) {
      throw new Error(`Master key Buffer must be exactly ${KEY_LENGTH_BYTES} bytes`);
    }
    return Buffer.from(input);
  }

  const trimmed = input.trim();
  if (!trimmed) {
    throw new Error('Master key must not be empty');
  }

  // 64 hex chars -> exact 32 bytes
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
    return Buffer.from(trimmed, 'hex');
  }

  // Base64 encoding of 32 bytes
  if (/^[A-Za-z0-9+/=]{43,44}$/.test(trimmed)) {
    const decoded = Buffer.from(trimmed, 'base64');
    if (decoded.length === KEY_LENGTH_BYTES && decoded.toString('base64') === trimmed) {
      return decoded;
    }
  }

  // Arbitrary passphrase -> derive deterministic 32-byte key via scrypt
  return crypto.scryptSync(trimmed, KEY_DERIVATION_SALT, KEY_LENGTH_BYTES);
}

function isNodeErrorWithCode(err: unknown, code: string): boolean {
  return typeof err === 'object' && err !== null && 'code' in err && (err as { code?: unknown }).code === code;
}

/**
 * File-backed SecretStore encrypted at rest with AES-256-GCM.
 * Uses SOTANO_MASTER_KEY from the environment or generates a local .key file excluded by .gitignore.
 */
export class FileSecureStorage implements SecretStore {
  public readonly filePath: string;
  public readonly keyFilePath: string;
  private readonly explicitMasterKey?: string | Buffer;
  private readonly envVarName: string;
  private resolvedKey: Buffer | null = null;
  private writeQueue: Promise<void> = Promise.resolve();

  constructor(options: FileSecureStorageOptions = {}) {
    this.filePath = options.filePath ?? path.resolve(process.cwd(), 'data', 'secrets.enc');
    this.keyFilePath =
      options.keyFilePath ?? path.resolve(path.dirname(this.filePath), 'master.key');
    this.explicitMasterKey = options.masterKey;
    this.envVarName = options.envVarName ?? 'SOTANO_MASTER_KEY';
  }

  private async getMasterKey(): Promise<Buffer> {
    if (this.resolvedKey) {
      return this.resolvedKey;
    }

    if (this.explicitMasterKey !== undefined) {
      this.resolvedKey = normalizeMasterKey(this.explicitMasterKey);
      return this.resolvedKey;
    }

    const envValue = process.env[this.envVarName];
    if (envValue && envValue.trim().length > 0) {
      this.resolvedKey = normalizeMasterKey(envValue);
      return this.resolvedKey;
    }

    // Fallback: load or generate a local 32-byte hex key file (excluded by .gitignore)
    try {
      const existing = await fs.readFile(this.keyFilePath, 'utf8');
      this.resolvedKey = normalizeMasterKey(existing);
      return this.resolvedKey;
    } catch (err) {
      if (!isNodeErrorWithCode(err, 'ENOENT')) {
        throw err;
      }
    }

    const generated = crypto.randomBytes(KEY_LENGTH_BYTES);
    await fs.mkdir(path.dirname(this.keyFilePath), { recursive: true });
    await fs.writeFile(this.keyFilePath, generated.toString('hex'), {
      encoding: 'utf8',
      mode: 0o600,
    });
    this.resolvedKey = generated;
    return this.resolvedKey;
  }

  private async readAllSecrets(): Promise<Record<string, string>> {
    let rawContent: string;
    try {
      rawContent = await fs.readFile(this.filePath, 'utf8');
    } catch (err) {
      if (isNodeErrorWithCode(err, 'ENOENT')) {
        return {};
      }
      throw err;
    }

    const envelope = JSON.parse(rawContent) as Partial<EncryptedEnvelope>;
    if (
      envelope.v !== 1 ||
      envelope.alg !== AES_ALGORITHM ||
      typeof envelope.iv !== 'string' ||
      typeof envelope.tag !== 'string' ||
      typeof envelope.data !== 'string'
    ) {
      throw new Error('Invalid encrypted secret store envelope');
    }

    const key = await this.getMasterKey();
    const iv = Buffer.from(envelope.iv, 'base64');
    const authTag = Buffer.from(envelope.tag, 'base64');
    const ciphertext = Buffer.from(envelope.data, 'base64');

    const decipher = crypto.createDecipheriv(AES_ALGORITHM, key, iv);
    decipher.setAuthTag(authTag);

    const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString(
      'utf8',
    );

    const parsed = JSON.parse(plaintext) as unknown;
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new Error('Decrypted secret store payload is malformed');
    }

    const result: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === 'string') {
        result[k] = v;
      }
    }
    return result;
  }

  private async writeAllSecrets(secrets: Record<string, string>): Promise<void> {
    const key = await this.getMasterKey();
    const iv = crypto.randomBytes(IV_LENGTH_BYTES);
    const cipher = crypto.createCipheriv(AES_ALGORITHM, key, iv);

    const plaintext = Buffer.from(JSON.stringify(secrets), 'utf8');
    const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const authTag = cipher.getAuthTag();

    const envelope: EncryptedEnvelope = {
      v: 1,
      alg: AES_ALGORITHM,
      iv: iv.toString('base64'),
      tag: authTag.toString('base64'),
      data: encrypted.toString('base64'),
    };

    const dir = path.dirname(this.filePath);
    await fs.mkdir(dir, { recursive: true });

    const tempPath = `${this.filePath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    await fs.writeFile(tempPath, JSON.stringify(envelope, null, 2), {
      encoding: 'utf8',
      mode: 0o600,
    });
    await fs.rename(tempPath, this.filePath);
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.writeQueue.then(operation, operation);
    this.writeQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async getSecret(key: string): Promise<string | null> {
    return this.enqueue(async () => {
      const secrets = await this.readAllSecrets();
      return Object.prototype.hasOwnProperty.call(secrets, key) ? (secrets[key] ?? null) : null;
    });
  }

  async setSecret(key: string, value: string): Promise<void> {
    if (!key.trim()) {
      throw new Error('Secret key must be a non-empty string');
    }
    return this.enqueue(async () => {
      const secrets = await this.readAllSecrets();
      secrets[key] = value;
      await this.writeAllSecrets(secrets);
    });
  }

  async deleteSecret(key: string): Promise<boolean> {
    return this.enqueue(async () => {
      const secrets = await this.readAllSecrets();
      if (!Object.prototype.hasOwnProperty.call(secrets, key)) {
        return false;
      }
      delete secrets[key];
      await this.writeAllSecrets(secrets);
      return true;
    });
  }

  async hasSecret(key: string): Promise<boolean> {
    return this.enqueue(async () => {
      const secrets = await this.readAllSecrets();
      return Object.prototype.hasOwnProperty.call(secrets, key);
    });
  }

  async listKeys(): Promise<string[]> {
    return this.enqueue(async () => {
      const secrets = await this.readAllSecrets();
      return Object.keys(secrets).sort();
    });
  }

  async clear(): Promise<void> {
    return this.enqueue(async () => {
      await this.writeAllSecrets({});
    });
  }

  async getAccountToken(accountId: string): Promise<string | null> {
    return this.getSecret(accountTokenKey(accountId));
  }

  async setAccountToken(accountId: string, token: string): Promise<void> {
    return this.setSecret(accountTokenKey(accountId), token);
  }

  async deleteAccountToken(accountId: string): Promise<boolean> {
    return this.deleteSecret(accountTokenKey(accountId));
  }
}
