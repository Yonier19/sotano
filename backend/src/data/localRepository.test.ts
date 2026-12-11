import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { LocalRepository } from './localRepository.js';
import { MAX_ACCOUNTS, type AccountProfile } from './models.js';
import { InMemorySecretStore } from './secureStorage.js';

function makeAccount(id: string): AccountProfile {
  return {
    id,
    alias: `Cuenta ${id}`,
    channelId: `chan-${id}`,
    enabled: true,
    isDonor: false,
    pausedByCaptcha: false,
    commandOverrides: {
      hunt: {
        enabled: true,
        intervalSec: 45,
        channelId: `override-${id}`,
      },
    },
    customCommands: [],
  };
}

describe('LocalRepository', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sotano-repo-test-'));
  });

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it('persists config atomically without logs or tokens and delegates secrets to SecretStore', async () => {
    const configPath = path.join(tempDir, 'state.json');
    const secretStore = new InMemorySecretStore();
    const repo = new LocalRepository({ configFilePath: configPath, secretStore });

    await repo.init();
    await repo.upsertAccount(makeAccount('acc-1'));
    await repo.setAccountToken('acc-1', 'secret-token-should-never-hit-json');

    const rawJson = await fs.readFile(configPath, 'utf8');
    expect(rawJson).not.toContain('secret-token-should-never-hit-json');
    expect(rawJson).not.toContain('"logs"');

    expect(await repo.getAccountToken('acc-1')).toBe('secret-token-should-never-hit-json');
    expect(await repo.getTokenStatusMap()).toEqual({ 'acc-1': true });

    // Backup export contains config and never contains tokens
    const backup = repo.exportBackup();
    expect(backup.includesSecrets).toBe(false);
    expect(JSON.stringify(backup)).not.toContain('secret-token-should-never-hit-json');

    // Importing a backup with extra token/logs fields strips them cleanly
    const dirtyBackup = {
      ...backup,
      state: {
        ...backup.state,
        logs: [{ message: 'should-be-stripped' }],
        accounts: [
          {
            ...makeAccount('acc-imported'),
            token: 'stray-token-must-be-stripped',
          },
        ],
      },
    };

    const imported = await repo.importBackup(dirtyBackup);
    expect(imported.accounts).toHaveLength(1);
    expect(imported.accounts[0]?.id).toBe('acc-imported');

    const diskAfterImport = await fs.readFile(configPath, 'utf8');
    expect(diskAfterImport).not.toContain('stray-token-must-be-stripped');
    expect(diskAfterImport).not.toContain('should-be-stripped');
  });

  it('enforces the 10-account maximum limit', async () => {
    const configPath = path.join(tempDir, 'state.json');
    const repo = new LocalRepository({
      configFilePath: configPath,
      secretStore: new InMemorySecretStore(),
    });
    await repo.init();

    const accounts = Array.from({ length: MAX_ACCOUNTS + 1 }, (_, i) => makeAccount(`acc-${i + 1}`));
    await expect(
      repo.saveState({
        ...repo.currentState,
        accounts,
      }),
    ).rejects.toThrow(/10/);
  });
});
