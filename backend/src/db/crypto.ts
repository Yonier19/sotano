import crypto from 'node:crypto';

const AES_ALGORITHM = 'aes-256-gcm';
const IV_LENGTH_BYTES = 12;
const KEY_LENGTH_BYTES = 32;
const KEY_DERIVATION_SALT = 'farmea-mongodb-token-encryption-v1';
const PAYLOAD_PREFIX = 'enc:v1:';

const derivedKeyCache = new Map<string, Buffer>();

/**
 * Resolves a 32-byte AES-256 key from `process.env.ENCRYPTION_KEY`
 * (falling back to `process.env.SOTANO_MASTER_KEY` for backwards compatibility).
 */
export function resolveEncryptionKey(keyOverride?: string): Buffer {
  const raw =
    (keyOverride ?? process.env.ENCRYPTION_KEY ?? process.env.SOTANO_MASTER_KEY ?? '').trim();

  if (!raw) {
    throw new Error(
      'ENCRYPTION_KEY no está configurada. Define ENCRYPTION_KEY en el entorno para cifrar tokens en MongoDB.',
    );
  }

  const cached = derivedKeyCache.get(raw);
  if (cached) return cached;

  let key: Buffer;
  if (/^[0-9a-fA-F]{64}$/.test(raw)) {
    key = Buffer.from(raw, 'hex');
  } else if (/^[A-Za-z0-9+/=]{43,44}$/.test(raw)) {
    const decoded = Buffer.from(raw, 'base64');
    key =
      decoded.length === KEY_LENGTH_BYTES
        ? decoded
        : crypto.scryptSync(raw, KEY_DERIVATION_SALT, KEY_LENGTH_BYTES);
  } else {
    key = crypto.scryptSync(raw, KEY_DERIVATION_SALT, KEY_LENGTH_BYTES);
  }

  derivedKeyCache.set(raw, key);
  return key;
}

/**
 * Encrypts a Discord token with AES-256-GCM using `ENCRYPTION_KEY`.
 * Format: `enc:v1:<ivHex>:<authTagHex>:<ciphertextHex>`
 */
export function encryptToken(plainToken: string, keyOverride?: string): string {
  const trimmed = plainToken.trim();
  if (!trimmed) return '';
  const key = resolveEncryptionKey(keyOverride);
  const iv = crypto.randomBytes(IV_LENGTH_BYTES);
  const cipher = crypto.createCipheriv(AES_ALGORITHM, key, iv);
  const encrypted = Buffer.concat([cipher.update(trimmed, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return `${PAYLOAD_PREFIX}${iv.toString('hex')}:${authTag.toString('hex')}:${encrypted.toString('hex')}`;
}

/**
 * Decrypts a Discord token previously encrypted by `encryptToken`.
 */
export function decryptToken(encryptedPayload: string, keyOverride?: string): string {
  const trimmed = encryptedPayload.trim();
  if (!trimmed) return '';
  if (!trimmed.startsWith(PAYLOAD_PREFIX)) {
    throw new Error('Formato de token cifrado inválido (se esperaba prefijo enc:v1:)');
  }

  const parts = trimmed.slice(PAYLOAD_PREFIX.length).split(':');
  if (parts.length !== 3) {
    throw new Error('Payload de token cifrado incompleto o corrupto');
  }

  const [ivHex, tagHex, dataHex] = parts;
  if (!ivHex || !tagHex || !dataHex) {
    throw new Error('Payload de token cifrado vacío');
  }

  const key = resolveEncryptionKey(keyOverride);
  const decipher = crypto.createDecipheriv(AES_ALGORITHM, key, Buffer.from(ivHex, 'hex'));
  decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
  const decrypted = Buffer.concat([
    decipher.update(Buffer.from(dataHex, 'hex')),
    decipher.final(),
  ]);
  return decrypted.toString('utf8');
}

export function isEncryptedTokenPayload(value: string | null | undefined): boolean {
  return typeof value === 'string' && value.startsWith(PAYLOAD_PREFIX);
}
