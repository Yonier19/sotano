import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FileSecureStorage, InMemorySecretStore, accountTokenKey } from './secureStorage.js';

describe('InMemorySecretStore', () => {
  it('stores, retrieves, lists, deletes, and clears secrets and account tokens', async () => {
    const store = new InMemorySecretStore();

    expect(await store.getSecret('api-key')).toBeNull();
    expect(await store.hasSecret('api-key')).toBe(false);

    await store.setSecret('api-key', 'secret-value-1');
    await store.setAccountToken('acc-1', 'mock-token-alpha');
    await store.setAccountToken('acc-2', 'mock-token-beta');

    expect(await store.getSecret('api-key')).toBe('secret-value-1');
    expect(await store.hasSecret('api-key')).toBe(true);
    expect(await store.getAccountToken('acc-1')).toBe('mock-token-alpha');
    expect(await store.getSecret(accountTokenKey('acc-2'))).toBe('mock-token-beta');

    expect(await store.listKeys()).toEqual([
      'account:acc-1:token',
      'account:acc-2:token',
      'api-key',
    ]);

    expect(await store.deleteAccountToken('acc-1')).toBe(true);
    expect(await store.deleteAccountToken('acc-1')).toBe(false);
    expect(await store.getAccountToken('acc-1')).toBeNull();

    await store.clear();
    expect(await store.listKeys()).toEqual([]);
  });
});

describe('FileSecureStorage (AES-256-GCM)', () => {
  let tempDir: string;
  let originalEnvKey: string | undefined;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sotano-secure-test-'));
    originalEnvKey = process.env.SOTANO_MASTER_KEY;
    delete process.env.SOTANO_MASTER_KEY;
  });

  afterEach(async () => {
    if (originalEnvKey === undefined) {
      delete process.env.SOTANO_MASTER_KEY;
    } else {
      process.env.SOTANO_MASTER_KEY = originalEnvKey;
    }
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it('encrypts secrets at rest using SOTANO_MASTER_KEY and persists across instances', async () => {
    const hexKey = crypto.randomBytes(32).toString('hex');
    process.env.SOTANO_MASTER_KEY = hexKey;

    const secretsPath = path.join(tempDir, 'secrets.enc');
    const storage1 = new FileSecureStorage({ filePath: secretsPath });

    const sampleToken = 'test-account-token-never-plaintext-998877';
    await storage1.setAccountToken('acc-01', sampleToken);
    await storage1.setSecret('webhook:secret', 'whsec-test-only');

    // Verify raw file on disk is AES-256-GCM envelope and contains NO plaintext secret
    const rawDiskContent = await fs.readFile(secretsPath, 'utf8');
    expect(rawDiskContent).not.toContain(sampleToken);
    expect(rawDiskContent).not.toContain('whsec-test-only');

    const envelope = JSON.parse(rawDiskContent) as {
      v: number;
      alg: string;
      iv: string;
      tag: string;
      data: string;
    };
    expect(envelope.v).toBe(1);
    expect(envelope.alg).toBe('aes-256-gcm');
    expect(Buffer.from(envelope.iv, 'base64')).toHaveLength(12);
    expect(Buffer.from(envelope.tag, 'base64')).toHaveLength(16);

    // Reload from disk in a brand new instance using the same SOTANO_MASTER_KEY
    const storage2 = new FileSecureStorage({ filePath: secretsPath });
    expect(await storage2.getAccountToken('acc-01')).toBe(sampleToken);
    expect(await storage2.getSecret('webhook:secret')).toBe('whsec-test-only');
    expect(await storage2.listKeys()).toEqual(['account:acc-01:token', 'webhook:secret']);

    // Delete and verify persistence
    expect(await storage2.deleteAccountToken('acc-01')).toBe(true);
    expect(await storage2.getAccountToken('acc-01')).toBeNull();

    await storage2.clear();
    expect(await storage2.listKeys()).toEqual([]);
  });

  it('auto-generates a local .key file when SOTANO_MASTER_KEY is not set', async () => {
    const secretsPath = path.join(tempDir, 'data', 'secrets.enc');
    const keyPath = path.join(tempDir, 'data', 'master.key');

    const storage1 = new FileSecureStorage({ filePath: secretsPath, keyFilePath: keyPath });
    await storage1.setAccountToken('acc-local', 'local-key-protected-token');

    const generatedKey = (await fs.readFile(keyPath, 'utf8')).trim();
    expect(generatedKey).toMatch(/^[0-9a-f]{64}$/);

    const storage2 = new FileSecureStorage({ filePath: secretsPath, keyFilePath: keyPath });
    expect(await storage2.getAccountToken('acc-local')).toBe('local-key-protected-token');
  });

  it('uses a fresh random IV on every write and rejects tampered ciphertext or wrong key', async () => {
    const keyA = crypto.randomBytes(32).toString('hex');
    const keyB = crypto.randomBytes(32).toString('hex');
    const secretsPath = path.join(tempDir, 'secrets.enc');

    const storageA = new FileSecureStorage({ filePath: secretsPath, masterKey: keyA });
    await storageA.setSecret('k', 'same-value');
    const firstEnvelope = JSON.parse(await fs.readFile(secretsPath, 'utf8')) as {
      iv: string;
      data: string;
      tag: string;
    };

    await storageA.setSecret('k', 'same-value');
    const secondEnvelope = JSON.parse(await fs.readFile(secretsPath, 'utf8')) as {
      iv: string;
      data: string;
      tag: string;
    };

    // Fresh IV produces different ciphertext even for identical plaintext
    expect(secondEnvelope.iv).not.toBe(firstEnvelope.iv);
    expect(secondEnvelope.data).not.toBe(firstEnvelope.data);

    // Wrong master key must fail authentication
    const storageWrongKey = new FileSecureStorage({ filePath: secretsPath, masterKey: keyB });
    await expect(storageWrongKey.getSecret('k')).rejects.toThrow();

    // Tampered ciphertext must fail AES-GCM auth tag verification
    const tamperedData = Buffer.from(secondEnvelope.data, 'base64');
    tamperedData[0] = (tamperedData[0] ?? 0) ^ 0xff;
    const tamperedEnvelope = {
      ...secondEnvelope,
      data: tamperedData.toString('base64'),
    };
    await fs.writeFile(secretsPath, JSON.stringify(tamperedEnvelope), 'utf8');

    await expect(storageA.getSecret('k')).rejects.toThrow();
  });
});
