import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import mongoose from 'mongoose';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MinigameDictionaryStore,
  normalizeMinigameKey,
} from '../commands/minigames/minigame-answers.js';
import { createDefaultCommandRegistry } from '../core/commandRegistry.js';
import { LiveLogStore } from '../data/liveLogStore.js';
import { LocalRepository } from '../data/localRepository.js';
import { PresetStore } from '../data/presetStore.js';
import { ScheduleStateStore } from '../data/scheduleStateStore.js';
import { InMemorySecretStore } from '../data/secureStorage.js';
import { UserAuthStore, isBcryptHash, verifyPassword } from '../data/userAuthStore.js';
import { DiagnosticEngine } from '../diagnostic/diagnosticEngine.js';
import {
  AccountProfileModel,
  MinigameEntryModel,
  PresetModel,
  UserModel,
  type IAccountProfile,
  type IMinigameEntry,
  type IPreset,
  type IUser,
} from '../models/index.js';
import { EngineManager } from '../network/engineManager.js';
import { createServer } from '../server.js';
import { decryptToken, encryptToken, isEncryptedTokenPayload } from './crypto.js';
import { connectDatabase, redactMongoUri } from './database.js';
import {
  MongoPersistenceService,
  type MongoPersistenceModels,
} from './mongoPersistenceService.js';

/**
 * Lightweight in-memory MongoDB collection simulator implementing the exact
 * Mongoose model operations used by `MongoPersistenceService`, allowing fast,
 * deterministic tests of full Atlas hydration, encryption, and Render restarts.
 */
function createInMemoryMongoModels() {
  const users: Array<IUser & { _id: mongoose.Types.ObjectId }> = [];
  const accounts: Array<IAccountProfile & { _id: mongoose.Types.ObjectId }> = [];
  const presets: Array<IPreset & { _id: mongoose.Types.ObjectId }> = [];
  const minigames: Array<IMinigameEntry & { _id: mongoose.Types.ObjectId }> = [];

  const matchesFilter = (doc: Record<string, unknown>, filter: Record<string, unknown>): boolean => {
    for (const [k, v] of Object.entries(filter)) {
      if (typeof v === 'object' && v !== null && '$nin' in v) {
        const excluded = (v as { $nin: unknown[] }).$nin;
        if (excluded.includes(doc[k])) return false;
      } else if (doc[k] !== v) {
        return false;
      }
    }
    return true;
  };

  const models: MongoPersistenceModels = {
    User: {
      find: async (filter = {}) =>
        users.filter((u) => matchesFilter(u as unknown as Record<string, unknown>, filter)),
      findOne: async (filter) =>
        users.find((u) => matchesFilter(u as unknown as Record<string, unknown>, filter)) ?? null,
      findOneAndUpdate: async (filter, update) => {
        const $set = (update.$set ?? {}) as Partial<IUser>;
        const $setOnInsert = (update.$setOnInsert ?? {}) as Partial<IUser>;
        let existing = users.find((u) =>
          matchesFilter(u as unknown as Record<string, unknown>, filter),
        );
        if (!existing) {
          existing = {
            _id: new mongoose.Types.ObjectId(),
            ...($setOnInsert as IUser),
            ...($set as IUser),
          };
          users.push(existing);
        } else {
          Object.assign(existing, $set);
        }
        return existing;
      },
      updateOne: async (filter, update) => {
        const $set = (update.$set ?? {}) as Partial<IUser>;
        const found = users.find((u) =>
          matchesFilter(u as unknown as Record<string, unknown>, filter),
        );
        if (found) Object.assign(found, $set);
        return { matchedCount: found ? 1 : 0 };
      },
    },
    AccountProfile: {
      find: async (filter = {}) =>
        accounts.filter((a) => matchesFilter(a as unknown as Record<string, unknown>, filter)),
      findOneAndUpdate: async (filter, update) => {
        const $set = (update.$set ?? {}) as Partial<IAccountProfile>;
        let existing = accounts.find((a) =>
          matchesFilter(a as unknown as Record<string, unknown>, filter),
        );
        if (!existing) {
          existing = {
            _id: new mongoose.Types.ObjectId(),
            ...($set as IAccountProfile),
          };
          accounts.push(existing);
        } else {
          Object.assign(existing, $set);
        }
        return existing;
      },
      updateOne: async (filter, update) => {
        const accountId = filter.accountId as string | undefined;
        const commandId = filter['commands.commandId'] as string | undefined;
        const found = accounts.find((a) => a.accountId === accountId);
        if (!found) return { matchedCount: 0 };

        if (commandId && update.$set) {
          const cmd = found.commands.find((c) => c.commandId === commandId);
          if (!cmd) return { matchedCount: 0 };
          const $set = update.$set as Record<string, unknown>;
          for (const [k, v] of Object.entries($set)) {
            const prop = k.replace(/^commands\.\$\./, '');
            (cmd as unknown as Record<string, unknown>)[prop] = v;
          }
          return { matchedCount: 1 };
        }

        if (update.$push && (update.$push as { commands?: unknown }).commands) {
          found.commands.push(
            (update.$push as { commands: IAccountProfile['commands'][number] }).commands,
          );
          return { matchedCount: 1 };
        }

        return { matchedCount: 1 };
      },
      deleteMany: async (filter) => {
        for (let i = accounts.length - 1; i >= 0; i -= 1) {
          if (matchesFilter(accounts[i] as unknown as Record<string, unknown>, filter)) {
            accounts.splice(i, 1);
          }
        }
        return { deletedCount: 1 };
      },
    },
    Preset: {
      find: async (filter = {}) =>
        presets.filter((p) => matchesFilter(p as unknown as Record<string, unknown>, filter)),
      findOneAndUpdate: async (filter, update) => {
        const $set = (update.$set ?? {}) as Partial<IPreset>;
        const $setOnInsert = (update.$setOnInsert ?? {}) as Partial<IPreset>;
        let existing = presets.find((p) =>
          matchesFilter(p as unknown as Record<string, unknown>, filter),
        );
        if (!existing) {
          existing = {
            _id: new mongoose.Types.ObjectId(),
            ...($setOnInsert as IPreset),
            ...($set as IPreset),
          };
          presets.push(existing);
        } else {
          Object.assign(existing, $set);
        }
        return existing;
      },
    },
    MinigameEntry: {
      find: async (filter = {}) =>
        minigames.filter((m) => matchesFilter(m as unknown as Record<string, unknown>, filter)),
      findOneAndUpdate: async (filter, update) => {
        const $set = (update.$set ?? {}) as Partial<IMinigameEntry>;
        let existing = minigames.find((m) =>
          matchesFilter(m as unknown as Record<string, unknown>, filter),
        );
        if (!existing) {
          existing = {
            _id: new mongoose.Types.ObjectId(),
            ...($set as IMinigameEntry),
          };
          minigames.push(existing);
        } else {
          Object.assign(existing, $set);
        }
        return existing;
      },
      seedIfMissing: async (batch) => {
        for (const item of batch) {
          const exists = minigames.some(
            (m) =>
              m.category === item.category &&
              m.normalizedQuestion === item.normalizedQuestion,
          );
          if (!exists) {
            minigames.push({
              _id: new mongoose.Types.ObjectId(),
              ...item,
            });
          }
        }
      },
      deleteOne: async (filter) => {
        const idx = minigames.findIndex((m) =>
          matchesFilter(m as unknown as Record<string, unknown>, filter),
        );
        if (idx >= 0) minigames.splice(idx, 1);
        return { deletedCount: idx >= 0 ? 1 : 0 };
      },
    },
  };

  return { models, collections: { users, accounts, presets, minigames } };
}

describe('MongoDB Atlas + Mongoose Persistence Layer for Farmea', () => {
  const TEST_ENCRYPTION_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'farmea-mongo-test-'));
  });

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  it('1) encrypts and decrypts Discord tokens with AES-256-GCM using ENCRYPTION_KEY', () => {
    const plain = 'MTE1OTg3NjU0MzIx.GhIjKl.SuperSecretDiscordTokenValue';
    const enc1 = encryptToken(plain, TEST_ENCRYPTION_KEY);
    const enc2 = encryptToken(plain, TEST_ENCRYPTION_KEY);

    expect(isEncryptedTokenPayload(enc1)).toBe(true);
    expect(enc1).not.toContain(plain);
    expect(enc1).not.toBe(enc2); // Random IV per encryption
    expect(decryptToken(enc1, TEST_ENCRYPTION_KEY)).toBe(plain);
    expect(decryptToken(enc2, TEST_ENCRYPTION_KEY)).toBe(plain);

    // Wrong key must fail authentication tag verification
    expect(() => decryptToken(enc1, 'wrong-key-passphrase')).toThrow();
  });

  it('2) validates database.ts connection fail-fast diagnostics and URI password redaction', async () => {
    expect(
      redactMongoUri('mongodb+srv://farmea_user:SuperSecret123@cluster0.mongodb.net/farmea'),
    ).toBe('mongodb+srv://farmea_user:***@cluster0.mongodb.net/farmea');

    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      // Required connection without URI fails fast
      await expect(connectDatabase({ uri: '', required: true })).rejects.toThrow(
        /MONGODB_URI/i,
      );

      // Failed Atlas connection throws clear error instead of hanging silently
      const fakeMongoose = {
        connection: { readyState: 0, on: vi.fn(), name: '' },
        connect: vi.fn().mockRejectedValue(new Error('Atlas IP not whitelisted')),
      } as unknown as typeof mongoose;

      await expect(
        connectDatabase({
          uri: 'mongodb+srv://user:secret@cluster0.example.mongodb.net/farmea',
          serverSelectionTimeoutMS: 500,
          mongooseInstance: fakeMongoose,
        }),
      ).rejects.toThrow(/MongoDB connection failed: Atlas IP not whitelisted/);

      // Successful connection resolves cleanly
      const connectedMock = {
        connection: { readyState: 1, name: 'farmea_prod', on: vi.fn() },
      };
      const okMongoose = {
        connection: { readyState: 0, on: vi.fn(), name: '' },
        connect: vi.fn().mockResolvedValue(connectedMock),
      } as unknown as typeof mongoose;

      const res = await connectDatabase({
        uri: 'mongodb+srv://user:secret@cluster0.example.mongodb.net/farmea',
        mongooseInstance: okMongoose,
      });
      expect(res).toBe(connectedMock);
    } finally {
      errorSpy.mockRestore();
      logSpy.mockRestore();
    }
  });

  it('3) validates Mongoose schemas for User, AccountProfile, Preset, and MinigameEntry', async () => {
    const userDoc = new UserModel({
      userId: 'usr-1',
      username: 'FarmeaAdmin',
      usernameLower: 'farmeaadmin',
      passwordHash: 'salt:hash',
      role: 'admin',
    });
    await expect(userDoc.validate()).resolves.toBeUndefined();

    const invalidUser = new UserModel({
      userId: 'usr-bad',
      username: 'BadRole',
      usernameLower: 'badrole',
      passwordHash: 'salt:hash',
      role: 'superboss' as never,
    });
    await expect(invalidUser.validate()).rejects.toThrow();

    const accountDoc = new AccountProfileModel({
      userId: userDoc._id,
      ownerUserId: 'usr-1',
      accountId: 'acc-1',
      name: 'Cuenta Principal',
      encryptedToken: encryptToken('secret-token', TEST_ENCRYPTION_KEY),
      channelId: '123456789012345678',
      isActive: true,
      nekotinaEnabled: true,
      sotanoEnabled: false,
      commands: [
        {
          commandId: 'mine',
          name: 'Minar',
          commandText: '!mine',
          intervalSec: 300,
          botTarget: 'Nekotina',
          enabled: true,
          lastExecutedAt: Date.now() - 10_000,
          nextRunAt: Date.now() + 290_000,
        },
      ],
    });
    await expect(accountDoc.validate()).resolves.toBeUndefined();

    const presetDoc = new PresetModel({
      code: 'SOT-9X2P',
      name: 'Farm Rapido',
      createdBy: userDoc._id,
      config: { commands: [] },
    });
    await expect(presetDoc.validate()).resolves.toBeUndefined();

    const minigameDoc = new MinigameEntryModel({
      category: 'trivia',
      normalizedQuestion: 'capital de japon',
      question: '¿Cuál es la capital de Japón?',
      answer: 'Tokio',
    });
    await expect(minigameDoc.validate()).resolves.toBeUndefined();

    const invalidMinigame = new MinigameEntryModel({
      category: 'invalid_cat' as never,
      normalizedQuestion: 'test',
      question: 'test',
      answer: 'test',
    });
    await expect(invalidMinigame.validate()).rejects.toThrow();
  });

  it('4) persists Users, encrypted AccountProfiles, master switches, Presets (no tokens/channels), Minigames, and exact schedules in real time, then hydrates & auto-starts after a cold Render restart', async () => {
    const { models, collections } = createInMemoryMongoModels();
    const mongoPersistence = new MongoPersistenceService({
      enabled: true,
      encryptionKey: TEST_ENCRYPTION_KEY,
      models,
    });

    // --- Boot #1: User configures account, toggles master switch, shares preset, learns minigame, executes command ---
    const dir1 = path.join(tempDir, 'boot-1');
    const repo1 = new LocalRepository({
      configFilePath: path.join(dir1, 'state.json'),
      secretStore: new InMemorySecretStore(),
    });
    await repo1.init();
    const registry1 = createDefaultCommandRegistry();
    await repo1.mergeDefaultCommands(registry1.createDefaultCommands());

    const liveLogs1 = new LiveLogStore();
    const schedule1 = new ScheduleStateStore();
    const minigameStore1 = new MinigameDictionaryStore({
      filePath: path.join(dir1, 'minigames-db.json'),
      initialDictionary: { trivia: {}, emoji: {}, pelicula: {}, anime: {} },
    });

    const engine1 = new EngineManager({
      repository: repo1,
      liveLogStore: liveLogs1,
      scheduleStateStore: schedule1,
      commandRegistry: registry1,
      diagnosticEngine: new DiagnosticEngine(),
      minigameDictionaryStore: minigameStore1,
    });

    const app1 = await createServer({
      repository: repo1,
      liveLogStore: liveLogs1,
      scheduleStateStore: schedule1,
      commandRegistry: registry1,
      engineManager: engine1,
      minigameDictionaryStore: minigameStore1,
      mongoPersistence,
    });

    const DISCORD_TOKEN = 'MTIzNDU2Nzg5MDEyMzQ1Njc4OQ.AbCdEf.VerySecretToken';
    const PRIVATE_GOLEM_CHANNEL = '999000111222333444';
    const now = Date.now();
    const persistedLastExecuted = now - 5_000;
    const persistedNextRun = now + 295_000; // 295s remaining on a 300s interval

    let sharedCode = '';

    try {
      // Enable dryRun for safe execution
      const regRes = await app1.inject({
        method: 'POST',
        url: '/api/auth/register',
        payload: { username: 'atlas_owner', password: 'strongpassword123' },
      });
      expect(regRes.statusCode).toBe(201);
      const { token: jwt } = regRes.json();
      const auth = { authorization: `Bearer ${jwt}` };

      await app1.inject({
        method: 'POST',
        url: '/api/service/dry-run',
        headers: auth,
        payload: { dryRun: true },
      });

      // Add active Discord account with token & channel
      const accRes = await app1.inject({
        method: 'POST',
        url: '/api/accounts',
        headers: auth,
        payload: {
          id: 'acc-atlas-1',
          alias: 'Cuenta Atlas 24/7',
          channelId: '555444333222111000',
          enabled: true,
          token: DISCORD_TOKEN,
        },
      });
      expect(accRes.statusCode).toBe(201);

      // Save private golem channel to confirm Presets strip private channels
      await app1.inject({
        method: 'PUT',
        url: '/api/golem',
        headers: auth,
        payload: {
          enabled: true,
          channelId: PRIVATE_GOLEM_CHANNEL,
          accountIds: ['acc-atlas-1'],
        },
      });

      // Toggle Sótano master switch OFF while keeping Nekotina ON
      const toggleRes = await app1.inject({
        method: 'POST',
        url: '/api/commands/toggle-bot',
        headers: auth,
        payload: { botTarget: 'Sotano', enabled: false },
      });
      expect(toggleRes.statusCode).toBe(200);

      // Share a Base62 preset
      const presetRes = await app1.inject({
        method: 'POST',
        url: '/api/presets/share',
        headers: auth,
        payload: { name: 'Atlas Farm Setup' },
      });
      expect(presetRes.statusCode).toBe(201);
      sharedCode = presetRes.json().code;

      // Learn a minigame answer in real time
      const learnRes = await app1.inject({
        method: 'POST',
        url: '/api/minigames/trivia',
        headers: auth,
        payload: {
          question: '¿Qué planeta es conocido como el planeta rojo?',
          answer: 'Marte',
        },
      });
      expect(learnRes.statusCode).toBe(201);

      // Record a command execution schedule (simulating real command run) -> must sync to MongoDB immediately
      schedule1.recordExecutionOutcome({
        accountId: 'acc-atlas-1',
        commandId: 'mine',
        executedAt: persistedLastExecuted,
        nextRunAt: persistedNextRun,
        success: true,
        status: 'ok',
        reason: 'Ejecutado tras 300s | Próximo en 300s',
      });

      await mongoPersistence.flush();

      // Verify MongoDB collections state directly
      expect(collections.users).toHaveLength(1);
      expect(collections.users[0]!.username).toBe('atlas_owner');
      expect(collections.users[0]!.role).toBe('admin');

      expect(collections.accounts).toHaveLength(1);
      const savedAccount = collections.accounts[0]!;
      expect(savedAccount.accountId).toBe('acc-atlas-1');
      expect(savedAccount.isActive).toBe(true);
      expect(savedAccount.sotanoEnabled).toBe(false);
      expect(savedAccount.nekotinaEnabled).toBe(true);
      expect(isEncryptedTokenPayload(savedAccount.encryptedToken)).toBe(true);
      expect(savedAccount.encryptedToken).not.toContain(DISCORD_TOKEN);
      expect(decryptToken(savedAccount.encryptedToken, TEST_ENCRYPTION_KEY)).toBe(DISCORD_TOKEN);

      const savedMineCmd = savedAccount.commands.find((c) => c.commandId === 'mine');
      expect(savedMineCmd?.lastExecutedAt).toBe(persistedLastExecuted);
      expect(savedMineCmd?.nextRunAt).toBe(persistedNextRun);
      expect(savedMineCmd?.successCount).toBe(1);

      expect(collections.presets).toHaveLength(1);
      const serializedPreset = JSON.stringify(collections.presets[0]);
      expect(collections.presets[0]!.code).toBe(sharedCode);
      expect(serializedPreset).not.toContain(DISCORD_TOKEN);
      expect(serializedPreset).not.toContain(PRIVATE_GOLEM_CHANNEL);
      expect(serializedPreset).not.toContain('acc-atlas-1');

      expect(collections.minigames.some((m) => m.answer === 'Marte')).toBe(true);
      const marteDoc = collections.minigames.find((m) => m.answer === 'Marte');
      expect(marteDoc?.normalizedQuestion).toBe('que planeta es conocido como el planeta rojo');
    } finally {
      await app1.close();
    }

    // --- Boot #2: Simulate Render ephemeral restart (100% fresh empty local disk/memory, hydrate ONLY from MongoDB) ---
    const dir2 = path.join(tempDir, 'boot-2-cold-render');
    const repo2 = new LocalRepository({
      configFilePath: path.join(dir2, 'state.json'),
      secretStore: new InMemorySecretStore(),
    });
    await repo2.init();
    const registry2 = createDefaultCommandRegistry();
    await repo2.mergeDefaultCommands(registry2.createDefaultCommands());

    const userAuth2 = new UserAuthStore({
      filePath: path.join(dir2, 'users.json'),
      secretStore: repo2.getSecretStore(),
    });
    await userAuth2.init();

    const presetStore2 = new PresetStore({
      filePath: path.join(dir2, 'presets.json'),
    });
    await presetStore2.init();

    const minigameStore2 = new MinigameDictionaryStore({
      filePath: path.join(dir2, 'minigames-db.json'),
      initialDictionary: { trivia: {}, emoji: {}, pelicula: {}, anime: {} },
    });

    const schedule2 = new ScheduleStateStore();
    const liveLogs2 = new LiveLogStore();

    const mongoPersistenceBoot2 = new MongoPersistenceService({
      enabled: true,
      encryptionKey: TEST_ENCRYPTION_KEY,
      models,
    });

    const hydrated = await mongoPersistenceBoot2.hydrateAll({
      repository: repo2,
      userAuthStore: userAuth2,
      presetStore: presetStore2,
      minigameDictionaryStore: minigameStore2,
      scheduleStateStore: schedule2,
      commandRegistry: registry2,
    });

    expect(hydrated.enabled).toBe(true);
    expect(hydrated.usersLoaded).toBe(1);
    expect(hydrated.activeAccountsLoaded).toBe(1);
    expect(hydrated.presetsLoaded).toBe(1);
    expect(hydrated.minigamesLoaded).toBeGreaterThanOrEqual(1);
    expect(hydrated.schedulesRestored).toBeGreaterThanOrEqual(1);

    // Verify everything survived the Render restart cleanly
    expect(userAuth2.hasUsers()).toBe(true);
    expect(presetStore2.getPreset(sharedCode)?.name).toBe('Atlas Farm Setup');
    expect(minigameStore2.getCategory('trivia')['¿Qué planeta es conocido como el planeta rojo?']).toBe(
      'Marte',
    );
    expect(await repo2.getAccountToken('acc-atlas-1')).toBe(DISCORD_TOKEN);
    expect(schedule2.getLastExecuted('acc-atlas-1', 'mine')).toBe(persistedLastExecuted);
    expect(schedule2.getNextRun('acc-atlas-1', 'mine')).toBe(persistedNextRun);

    // Auto-start active accounts on boot and verify exact schedule is respected (no premature duplicate send!)
    const engine2 = new EngineManager({
      repository: repo2,
      liveLogStore: liveLogs2,
      scheduleStateStore: schedule2,
      commandRegistry: registry2,
      diagnosticEngine: new DiagnosticEngine(),
      minigameDictionaryStore: minigameStore2,
    });

    try {
      const bootAutoStart = await engine2.autoStartIfPersistedActive();
      expect(bootAutoStart.started).toBe(true);
      expect(bootAutoStart.activeAccounts).toBe(1);
      expect(engine2.isRunning()).toBe(true);

      // Next run for `mine` must remain >= persistedNextRun (not reset to 2s stagger!)
      const resumedNextRun = schedule2.getNextRun('acc-atlas-1', 'mine');
      expect(resumedNextRun).not.toBeNull();
      expect(resumedNextRun!).toBeGreaterThanOrEqual(persistedNextRun);
    } finally {
      await engine2.stopService();
    }
  }, 30_000);

  it('5) enforces bcrypt auth, direct MongoDB login/password change with empty RAM, HTTP 409 on duplicate username/email, PATCH persistence, bulk MinigameEntry Atlas CRUD, and prevents createServer() from wiping hydrated Render state', async () => {
    const { models, collections } = createInMemoryMongoModels();
    const mongoPersistence = new MongoPersistenceService({
      enabled: true,
      encryptionKey: TEST_ENCRYPTION_KEY,
      models,
    });

    // --- Boot #1 (Mongo-only mode: disableDiskPersistence = true, zero local JSON files!) ---
    const dir1 = path.join(tempDir, 'mongo-only-1');
    const repo1 = new LocalRepository({
      configFilePath: path.join(dir1, 'state.json'),
      secretStore: new InMemorySecretStore(),
      disableDiskPersistence: true,
    });
    await repo1.init();
    const registry1 = createDefaultCommandRegistry();
    await repo1.mergeDefaultCommands(registry1.createDefaultCommands());

    const userAuth1 = new UserAuthStore({
      filePath: path.join(dir1, 'users.json'),
      secretStore: repo1.getSecretStore(),
      jwtSecret: 'test-atlas-jwt-secret',
      disableDiskPersistence: true,
    });
    const preset1 = new PresetStore({
      filePath: path.join(dir1, 'presets.json'),
      disableDiskPersistence: true,
    });
    const mgStore1 = new MinigameDictionaryStore({
      filePath: path.join(dir1, 'minigames.json'),
      initialDictionary: { trivia: {}, emoji: {}, pelicula: {}, anime: {} },
      disableDiskPersistence: true,
    });

    const app1 = await createServer({
      repository: repo1,
      liveLogStore: new LiveLogStore(),
      scheduleStateStore: new ScheduleStateStore(),
      commandRegistry: registry1,
      userAuthStore: userAuth1,
      presetStore: preset1,
      minigameDictionaryStore: mgStore1,
      mongoPersistence,
      serveFrontendStatic: false,
    });

    try {
      // 1) Register user with email -> persisted directly in MongoDB with bcrypt hash
      const regRes = await app1.inject({
        method: 'POST',
        url: '/api/auth/register',
        payload: {
          username: 'AtlasAdmin',
          email: 'atlas@farmea.dev',
          password: 'InitialPassword123',
        },
      });
      expect(regRes.statusCode).toBe(201);
      const { token: jwt1 } = regRes.json() as { token: string };
      const auth1 = { authorization: `Bearer ${jwt1}` };

      expect(collections.users).toHaveLength(1);
      expect(isBcryptHash(collections.users[0]!.passwordHash)).toBe(true);
      expect(verifyPassword('InitialPassword123', collections.users[0]!.passwordHash)).toBe(true);

      // 2) Duplicate username & duplicate email return HTTP 409
      const dupUser = await app1.inject({
        method: 'POST',
        url: '/api/auth/register',
        payload: {
          username: 'atlasadmin',
          email: 'other@farmea.dev',
          password: 'Password1234',
        },
      });
      expect(dupUser.statusCode).toBe(409);

      const dupEmail = await app1.inject({
        method: 'POST',
        url: '/api/auth/register',
        payload: {
          username: 'SecondUser',
          email: 'ATLAS@farmea.dev',
          password: 'Password1234',
        },
      });
      expect(dupEmail.statusCode).toBe(409);

      // 3) Change password via PUT /api/auth/password -> persisted in MongoDB with new bcrypt hash
      const pwRes = await app1.inject({
        method: 'PUT',
        url: '/api/auth/password',
        headers: auth1,
        payload: {
          currentPassword: 'InitialPassword123',
          newPassword: 'UpdatedPassword999',
        },
      });
      expect(pwRes.statusCode).toBe(200);
      expect(isBcryptHash(collections.users[0]!.passwordHash)).toBe(true);
      expect(verifyPassword('UpdatedPassword999', collections.users[0]!.passwordHash)).toBe(true);

      // 4) Create account + PATCH channelId & settings -> persisted in MongoDB
      const accCreate = await app1.inject({
        method: 'POST',
        url: '/api/accounts',
        headers: auth1,
        payload: {
          id: 'acc-patch-1',
          alias: 'Cuenta Manual',
          channelId: '111222333444',
          enabled: false,
          token: 'DISCORD_MANUAL_TOKEN_1',
        },
      });
      expect(accCreate.statusCode).toBe(201);

      const accPatch = await app1.inject({
        method: 'PATCH',
        url: '/api/accounts/acc-patch-1',
        headers: auth1,
        payload: { channelId: '999888777666', alias: 'Cuenta Editada' },
      });
      expect(accPatch.statusCode).toBe(200);
      expect(accPatch.json().account.channelId).toBe('999888777666');

      const settingsPatch = await app1.inject({
        method: 'PATCH',
        url: '/api/config/settings',
        headers: auth1,
        payload: { sotanoBotId: '555666777888' },
      });
      expect(settingsPatch.statusCode).toBe(200);
      expect(settingsPatch.json().settings.sotanoBotId).toBe('555666777888');

      // 5) Bulk upload trivia questions via POST /api/minigames/bulk -> persisted in MongoDB MinigameEntry
      const bulkRes = await app1.inject({
        method: 'POST',
        url: '/api/minigames/bulk',
        headers: auth1,
        payload: {
          entries: [
            {
              category: 'trivia',
              question: '¿Cuál es la capital de Perú?',
              answer: 'Lima',
            },
            {
              category: 'trivia',
              question: '¿Cuál es el satélite natural de la Tierra?',
              answer: 'Luna',
            },
          ],
        },
      });
      expect(bulkRes.statusCode).toBe(201);
      expect(bulkRes.json().importedCount).toBe(2);
      expect(
        collections.minigames.some(
          (m) =>
            m.category === 'trivia' &&
            m.normalizedQuestion === normalizeMinigameKey('trivia', '¿Cuál es la capital de Perú?') &&
            m.answer === 'Lima',
        ),
      ).toBe(true);
    } finally {
      await app1.close();
    }

    // --- Boot #2 (Fresh empty RAM, zero JSON files, hydrateAll + createServer like Render!) ---
    const dir2 = path.join(tempDir, 'mongo-only-2-render');
    const repo2 = new LocalRepository({
      configFilePath: path.join(dir2, 'state.json'),
      secretStore: new InMemorySecretStore(),
      disableDiskPersistence: true,
    });
    await repo2.init();
    const registry2 = createDefaultCommandRegistry();
    await repo2.mergeDefaultCommands(registry2.createDefaultCommands());

    const userAuth2 = new UserAuthStore({
      filePath: path.join(dir2, 'users.json'),
      secretStore: repo2.getSecretStore(),
      jwtSecret: 'test-atlas-jwt-secret',
      disableDiskPersistence: true,
    });
    const preset2 = new PresetStore({
      filePath: path.join(dir2, 'presets.json'),
      disableDiskPersistence: true,
    });
    const mgStore2 = new MinigameDictionaryStore({
      filePath: path.join(dir2, 'minigames.json'),
      initialDictionary: { trivia: {}, emoji: {}, pelicula: {}, anime: {} },
      disableDiskPersistence: true,
    });

    const mongoBoot2 = new MongoPersistenceService({
      enabled: true,
      encryptionKey: TEST_ENCRYPTION_KEY,
      models,
    });

    await mongoBoot2.hydrateAll({
      repository: repo2,
      userAuthStore: userAuth2,
      presetStore: preset2,
      minigameDictionaryStore: mgStore2,
      scheduleStateStore: new ScheduleStateStore(),
      commandRegistry: registry2,
    });

    // Regression check: passing hydrated stores into createServer() MUST NOT wipe them!
    const app2 = await createServer({
      repository: repo2,
      liveLogStore: new LiveLogStore(),
      scheduleStateStore: new ScheduleStateStore(),
      commandRegistry: registry2,
      userAuthStore: userAuth2,
      presetStore: preset2,
      minigameDictionaryStore: mgStore2,
      mongoPersistence: mongoBoot2,
      serveFrontendStatic: false,
    });

    try {
      // Even with a fresh UserAuthStore (zero RAM cache), login reads directly from MongoDB Atlas!
      const badLogin = await app2.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { username: 'AtlasAdmin', password: 'InitialPassword123' },
      });
      expect(badLogin.statusCode).toBe(401);

      const goodLogin = await app2.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { username: 'atlas@farmea.dev', password: 'UpdatedPassword999' },
      });
      expect(goodLogin.statusCode).toBe(200);
      const { token: jwt2 } = goodLogin.json() as { token: string };
      const auth2 = { authorization: `Bearer ${jwt2}` };

      // Persisted disabled account, edited channelId, decrypted token & manual settings survived Render restart!
      const stateRes = await app2.inject({
        method: 'GET',
        url: '/api/state',
        headers: auth2,
      });
      expect(stateRes.statusCode).toBe(200);
      const stateJson = stateRes.json();
      expect(stateJson.state.settings.sotanoBotId).toBe('555666777888');
      expect(stateJson.accounts).toHaveLength(1);
      expect(stateJson.accounts[0]).toMatchObject({
        id: 'acc-patch-1',
        alias: 'Cuenta Editada',
        channelId: '999888777666',
        hasToken: true,
      });

      // GET /api/minigames reads directly from MongoDB Atlas
      const mgRes = await app2.inject({
        method: 'GET',
        url: '/api/minigames',
        headers: auth2,
      });
      expect(mgRes.statusCode).toBe(200);
      expect(mgRes.json().source).toBe('mongodb');
      expect(mgRes.json().dictionary.trivia['¿Cuál es la capital de Perú?']).toBe('Lima');
      expect(mgRes.json().dictionary.trivia['¿Cuál es el satélite natural de la Tierra?']).toBe(
        'Luna',
      );
    } finally {
      await app2.close();
    }
  });
});
