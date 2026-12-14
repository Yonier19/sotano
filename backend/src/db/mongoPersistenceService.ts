import mongoose, { type Types } from 'mongoose';
import {
  INITIAL_MINIGAME_SEED,
  MINIGAME_TYPES,
  normalizeMinigameKey,
  type MinigameDictionaryStore,
  type MinigameType,
} from '../commands/minigames/minigame-answers.js';
import type { CommandRegistry } from '../core/commandRegistry.js';
import type { LocalRepository } from '../data/localRepository.js';
import {
  AppStateSchema,
  MAX_ACCOUNTS,
  createDefaultAppState,
  inferBotTarget,
  type AccountProfile,
  type AppState,
  type BotCommand,
} from '../data/models.js';
import {
  extractPresetConfig,
  type PresetStore,
  type StoredPreset,
} from '../data/presetStore.js';
import type {
  CommandScheduleAuditEntry,
  ScheduleStateStore,
} from '../data/scheduleStateStore.js';
import type { SecretStore } from '../data/secureStorage.js';
import type { StoredUserRecord, UserAuthStore } from '../data/userAuthStore.js';
import {
  AccountProfileModel,
  MinigameEntryModel,
  PresetModel,
  UserModel,
  type IAccountCommandState,
  type IAccountProfile,
  type IMinigameEntry,
  type IPreset,
  type IUser,
} from '../models/index.js';
import { decryptToken, encryptToken, isEncryptedTokenPayload } from './crypto.js';
import { isDatabaseConnected } from './database.js';

export interface MongoHydrationSummary {
  enabled: boolean;
  usersLoaded: number;
  activeAccountsLoaded: number;
  presetsLoaded: number;
  minigamesLoaded: number;
  schedulesRestored: number;
}

export interface MongoPersistenceModels {
  User: {
    find(filter?: Record<string, unknown>): Promise<Array<IUser & { _id: Types.ObjectId }>>;
    findOne(filter: Record<string, unknown>): Promise<(IUser & { _id: Types.ObjectId }) | null>;
    findOneAndUpdate(
      filter: Record<string, unknown>,
      update: Record<string, unknown>,
      options?: Record<string, unknown>,
    ): Promise<(IUser & { _id: Types.ObjectId }) | null>;
    updateOne(filter: Record<string, unknown>, update: Record<string, unknown>): Promise<unknown>;
  };
  AccountProfile: {
    find(filter?: Record<string, unknown>): Promise<Array<IAccountProfile & { _id?: Types.ObjectId }>>;
    findOneAndUpdate(
      filter: Record<string, unknown>,
      update: Record<string, unknown>,
      options?: Record<string, unknown>,
    ): Promise<unknown>;
    updateOne(filter: Record<string, unknown>, update: Record<string, unknown>): Promise<unknown>;
    deleteMany(filter: Record<string, unknown>): Promise<unknown>;
  };
  Preset: {
    find(filter?: Record<string, unknown>): Promise<Array<IPreset & { _id?: Types.ObjectId }>>;
    findOneAndUpdate(
      filter: Record<string, unknown>,
      update: Record<string, unknown>,
      options?: Record<string, unknown>,
    ): Promise<unknown>;
  };
  MinigameEntry: {
    find(filter?: Record<string, unknown>): Promise<Array<IMinigameEntry & { _id?: Types.ObjectId }>>;
    findOne?(filter: Record<string, unknown>): Promise<(IMinigameEntry & { _id?: Types.ObjectId }) | null>;
    findOneAndUpdate(
      filter: Record<string, unknown>,
      update: Record<string, unknown>,
      options?: Record<string, unknown>,
    ): Promise<unknown>;
    bulkUpsert?(
      entries: Array<{
        category: MinigameType;
        normalizedQuestion: string;
        question: string;
        answer: string;
        source?: 'gemini' | 'manual';
      }>,
    ): Promise<unknown>;
    seedIfMissing?(
      entries: Array<{
        category: MinigameType;
        normalizedQuestion: string;
        question: string;
        answer: string;
        source?: 'gemini' | 'manual';
      }>,
    ): Promise<unknown>;
    deleteOne(filter: Record<string, unknown>): Promise<unknown>;
  };
}

export interface MongoPersistenceServiceOptions {
  /** Override whether MongoDB persistence is active (defaults to `isDatabaseConnected()`). */
  enabled?: boolean | (() => boolean);
  /** Optional explicit AES encryption key override (defaults to `process.env.ENCRYPTION_KEY`). */
  encryptionKey?: string;
  /** Optional model adapters for deterministic unit tests without external Atlas. */
  models?: MongoPersistenceModels;
}

function createDefaultModels(): MongoPersistenceModels {
  return {
    User: {
      find: (filter = {}) => UserModel.find(filter).lean().exec() as Promise<Array<IUser & { _id: Types.ObjectId }>>,
      findOne: (filter) => UserModel.findOne(filter).lean().exec() as Promise<(IUser & { _id: Types.ObjectId }) | null>,
      findOneAndUpdate: (filter, update, options = {}) =>
        UserModel.findOneAndUpdate(filter, update, { ...options, lean: true }).exec() as Promise<
          (IUser & { _id: Types.ObjectId }) | null
        >,
      updateOne: (filter, update) => UserModel.updateOne(filter, update).exec(),
    },
    AccountProfile: {
      find: (filter = {}) =>
        AccountProfileModel.find(filter).lean().exec() as Promise<
          Array<IAccountProfile & { _id?: Types.ObjectId }>
        >,
      findOneAndUpdate: (filter, update, options = {}) =>
        AccountProfileModel.findOneAndUpdate(filter, update, options).exec(),
      updateOne: (filter, update) => AccountProfileModel.updateOne(filter, update).exec(),
      deleteMany: (filter) => AccountProfileModel.deleteMany(filter).exec(),
    },
    Preset: {
      find: (filter = {}) =>
        PresetModel.find(filter).lean().exec() as Promise<Array<IPreset & { _id?: Types.ObjectId }>>,
      findOneAndUpdate: (filter, update, options = {}) =>
        PresetModel.findOneAndUpdate(filter, update, options).exec(),
    },
    MinigameEntry: {
      find: (filter = {}) =>
        MinigameEntryModel.find(filter).lean().exec() as Promise<
          Array<IMinigameEntry & { _id?: Types.ObjectId }>
        >,
      findOne: (filter) =>
        MinigameEntryModel.findOne(filter).lean().exec() as Promise<
          (IMinigameEntry & { _id?: Types.ObjectId }) | null
        >,
      findOneAndUpdate: (filter, update, options = {}) =>
        MinigameEntryModel.findOneAndUpdate(filter, update, options).exec(),
      bulkUpsert: async (entries) => {
        if (entries.length === 0) return;
        await MinigameEntryModel.bulkWrite(
          entries.map((e) => ({
            updateOne: {
              filter: { category: e.category, normalizedQuestion: e.normalizedQuestion },
              update: {
                $set: {
                  category: e.category,
                  normalizedQuestion: e.normalizedQuestion,
                  question: e.question,
                  answer: e.answer,
                  source: e.source ?? 'manual',
                },
              },
              upsert: true,
            },
          })),
          { ordered: false },
        );
      },
      seedIfMissing: async (entries) => {
        if (entries.length === 0) return;
        await MinigameEntryModel.bulkWrite(
          entries.map((e) => ({
            updateOne: {
              filter: { category: e.category, normalizedQuestion: e.normalizedQuestion },
              update: {
                $setOnInsert: {
                  category: e.category,
                  normalizedQuestion: e.normalizedQuestion,
                  question: e.question,
                  answer: e.answer,
                  source: e.source ?? 'manual',
                },
              },
              upsert: true,
            },
          })),
          { ordered: false },
        );
      },
      deleteOne: (filter) => MinigameEntryModel.deleteOne(filter).exec(),
    },
  };
}

function computeMasterSwitchFlags(commands: BotCommand[], account: AccountProfile): {
  nekotinaEnabled: boolean;
  sotanoEnabled: boolean;
} {
  const allCommands = [...commands, ...(account.customCommands ?? [])];
  const isEnabledForAccount = (cmd: BotCommand): boolean => {
    const ov = account.commandOverrides?.[cmd.id];
    return typeof ov?.enabled === 'boolean' ? ov.enabled : cmd.enabled;
  };

  const nekoCmds = allCommands.filter((c) => inferBotTarget(c) === 'Nekotina');
  const sotanoCmds = allCommands.filter((c) => inferBotTarget(c) === 'Sotano');

  return {
    nekotinaEnabled: nekoCmds.length > 0 ? nekoCmds.some(isEnabledForAccount) : true,
    sotanoEnabled: sotanoCmds.length > 0 ? sotanoCmds.some(isEnabledForAccount) : true,
  };
}

function buildAccountCommandStates(
  account: AccountProfile,
  globalCommands: BotCommand[],
  scheduleStateStore?: ScheduleStateStore,
): IAccountCommandState[] {
  const seen = new Set<string>();
  const combined: BotCommand[] = [];
  for (const cmd of [...globalCommands, ...(account.customCommands ?? [])]) {
    if (!seen.has(cmd.id)) {
      seen.add(cmd.id);
      combined.push(cmd);
    }
  }

  return combined.map((cmd) => {
    const ov = account.commandOverrides?.[cmd.id];
    const audit = scheduleStateStore?.getAuditEntry(account.id, cmd.id);
    return {
      commandId: cmd.id,
      name: cmd.name,
      commandText: ov?.commandText?.trim() || cmd.commandText,
      intervalSec:
        typeof ov?.intervalSec === 'number' && ov.intervalSec > 0
          ? ov.intervalSec
          : cmd.intervalSec,
      botTarget: inferBotTarget(cmd),
      enabled: typeof ov?.enabled === 'boolean' ? ov.enabled : cmd.enabled,
      autoConfirmButton: cmd.autoConfirmButton,
      buttonKeywords: [...cmd.buttonKeywords],
      buttonCustomIds: [...cmd.buttonCustomIds],
      chainAfterId: cmd.chainAfterId,
      chainDelayMinSec: cmd.chainDelayMinSec,
      chainDelayMaxSec: cmd.chainDelayMaxSec,
      lastExecutedAt: audit?.lastExecutedAt ?? null,
      nextRunAt: audit?.nextRunAt ?? null,
      successCount: audit?.successCount ?? 0,
      failureCount: audit?.failureCount ?? 0,
      buttonsConfirmedCount: audit?.buttonsConfirmedCount ?? 0,
      lastStatus: audit?.lastStatus ?? null,
      lastReason: audit?.lastReason ?? null,
    };
  });
}

function toAccountProfile(doc: IAccountProfile): AccountProfile {
  return {
    id: doc.accountId,
    alias: doc.name,
    channelId: doc.channelId ?? '',
    enabled: typeof doc.enabled === 'boolean' ? doc.enabled : doc.isActive,
    isDonor: Boolean(doc.isDonor),
    pausedByCaptcha: Boolean(doc.pausedByCaptcha),
    commandOverrides: (doc.commandOverrides ?? {}) as AccountProfile['commandOverrides'],
    customCommands: Array.isArray(doc.customCommands)
      ? (doc.customCommands as unknown as BotCommand[])
      : [],
  };
}

/**
 * Coordinates real-time persistence and boot hydration between Farmea's runtime stores
 * and MongoDB Atlas collections (`User`, `AccountProfile`, `Preset`, `MinigameEntry`).
 */
export class MongoPersistenceService {
  private readonly enabledCheck: () => boolean;
  private readonly encryptionKey?: string;
  private readonly models: MongoPersistenceModels;
  private readonly userObjectIdCache = new Map<string, Types.ObjectId>();
  private writeQueue: Promise<void> = Promise.resolve();
  private detachScheduleListener: (() => void) | null = null;

  constructor(options: MongoPersistenceServiceOptions = {}) {
    if (typeof options.enabled === 'function') {
      this.enabledCheck = options.enabled;
    } else if (typeof options.enabled === 'boolean') {
      const fixed = options.enabled;
      this.enabledCheck = () => fixed;
    } else {
      this.enabledCheck = () => isDatabaseConnected();
    }
    this.encryptionKey = options.encryptionKey;
    this.models = options.models ?? createDefaultModels();
  }

  isActive(): boolean {
    return this.enabledCheck();
  }

  private enqueue(op: () => Promise<void>): Promise<void> {
    const run = this.writeQueue.then(op, op);
    this.writeQueue = run.catch((err) => {
      console.error(
        `[farmea-db] Error en escritura asíncrona a MongoDB: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    });
    return run;
  }

  async flush(): Promise<void> {
    await this.writeQueue;
  }

  /**
   * Hydrates Users, AccountProfiles (including all `isActive: true` sessions),
   * Presets, MinigameEntries, encrypted tokens, and exact `lastExecutedAt`/`nextRunAt`
   * schedules from MongoDB Atlas on server startup.
   */
  async hydrateAll(deps: {
    repository: LocalRepository;
    userAuthStore: UserAuthStore;
    presetStore: PresetStore;
    minigameDictionaryStore: MinigameDictionaryStore;
    scheduleStateStore: ScheduleStateStore;
    commandRegistry: CommandRegistry;
  }): Promise<MongoHydrationSummary> {
    if (!this.isActive()) {
      return {
        enabled: false,
        usersLoaded: 0,
        activeAccountsLoaded: 0,
        presetsLoaded: 0,
        minigamesLoaded: 0,
        schedulesRestored: 0,
      };
    }

    const {
      repository,
      userAuthStore,
      presetStore,
      minigameDictionaryStore,
      scheduleStateStore,
      commandRegistry,
    } = deps;

    const defaultCommands = commandRegistry.createDefaultCommands();

    // 1. Load Users and all AccountProfiles
    const userDocs = await this.models.User.find({});
    const allAccountDocs = await this.models.AccountProfile.find({});
    const activeAccountDocs = await this.models.AccountProfile.find({ isActive: true });

    const accountsByOwnerId = new Map<string, Array<IAccountProfile>>();
    for (const accDoc of allAccountDocs) {
      const list = accountsByOwnerId.get(accDoc.ownerUserId) ?? [];
      list.push(accDoc);
      accountsByOwnerId.set(accDoc.ownerUserId, list);
    }

    const hydratedUsers: StoredUserRecord[] = [];
    const restoredSchedules: CommandScheduleAuditEntry[] = [];

    const collectSchedulesFromAccount = (accDoc: IAccountProfile) => {
      for (const cmd of accDoc.commands ?? []) {
        if (
          cmd.lastExecutedAt !== null ||
          cmd.nextRunAt !== null ||
          (cmd.successCount ?? 0) > 0 ||
          (cmd.failureCount ?? 0) > 0 ||
          (cmd.buttonsConfirmedCount ?? 0) > 0
        ) {
          restoredSchedules.push({
            accountId: accDoc.accountId,
            commandId: cmd.commandId,
            lastExecutedAt: typeof cmd.lastExecutedAt === 'number' ? cmd.lastExecutedAt : null,
            nextRunAt: typeof cmd.nextRunAt === 'number' ? cmd.nextRunAt : null,
            successCount: cmd.successCount ?? 0,
            failureCount: cmd.failureCount ?? 0,
            buttonsConfirmedCount: cmd.buttonsConfirmedCount ?? 0,
            lastStatus: cmd.lastStatus ?? null,
            lastReason: cmd.lastReason ?? null,
          });
        }
      }
    };

    for (const u of userDocs) {
      if (u._id) {
        this.userObjectIdCache.set(u.userId, u._id);
      }

      const ownedAccounts = accountsByOwnerId.get(u.userId) ?? [];
      const baseState = u.appState
        ? AppStateSchema.safeParse(u.appState)
        : null;
      const mergedState: AppState = baseState?.success
        ? {
            ...baseState.data,
            accounts:
              ownedAccounts.length > 0
                ? ownedAccounts.slice(0, MAX_ACCOUNTS).map(toAccountProfile)
                : baseState.data.accounts,
          }
        : AppStateSchema.parse({
            ...createDefaultAppState(),
            commands: defaultCommands,
            accounts: ownedAccounts.slice(0, MAX_ACCOUNTS).map(toAccountProfile),
          });

      hydratedUsers.push({
        id: u.userId,
        username: u.username,
        email: u.email,
        role: u.role === 'admin' ? 'admin' : 'user',
        passwordHash: u.passwordHash,
        createdAt: new Date(u.createdAt ?? Date.now()).toISOString(),
        lastActivityAt: new Date(u.lastActivityAt ?? u.createdAt ?? Date.now()).toISOString(),
        state: mergedState,
      });

      // Decrypt user account tokens into UserAuthStore's SecretStore
      for (const accDoc of ownedAccounts) {
        if (accDoc.encryptedToken && isEncryptedTokenPayload(accDoc.encryptedToken)) {
          try {
            const plain = decryptToken(accDoc.encryptedToken, this.encryptionKey);
            if (plain) {
              await userAuthStore.setUserAccountToken(u.userId, accDoc.accountId, plain);
            }
          } catch (err) {
            console.error(
              `[farmea-db] No se pudo descifrar el token de cuenta "${accDoc.accountId}": ${
                err instanceof Error ? err.message : String(err)
              }`,
            );
          }
        }
        collectSchedulesFromAccount(accDoc);
      }
    }

    if (hydratedUsers.length > 0) {
      userAuthStore.hydrateFromRecords(hydratedUsers);
    }

    // 2. Hydrate active accounts (`isActive: true`) directly into active repository for 24/7 boot auto-start
    if (activeAccountDocs.length > 0) {
      const seenActiveIds = new Set<string>();
      const activeProfiles: AccountProfile[] = [];
      let mergedCommandsFromDocs: BotCommand[] = [...defaultCommands];

      // If the owner of the first active account has saved appState, inherit global settings/commands
      const primaryOwnerId = activeAccountDocs[0]!.ownerUserId;
      const primaryOwner = hydratedUsers.find((u) => u.id === primaryOwnerId);
      const baseBootState = primaryOwner ? structuredClone(primaryOwner.state) : createDefaultAppState();

      if (baseBootState.commands.length > 0) {
        mergedCommandsFromDocs = baseBootState.commands;
      }

      for (const accDoc of activeAccountDocs) {
        if (seenActiveIds.has(accDoc.accountId) || activeProfiles.length >= MAX_ACCOUNTS) {
          continue;
        }
        seenActiveIds.add(accDoc.accountId);
        activeProfiles.push(toAccountProfile(accDoc));

        // Decrypt token directly into active repository secretStore so DiscordAccountEngine can connect on boot
        if (accDoc.encryptedToken && isEncryptedTokenPayload(accDoc.encryptedToken)) {
          try {
            const plain = decryptToken(accDoc.encryptedToken, this.encryptionKey);
            if (plain) {
              await repository.setAccountToken(accDoc.accountId, plain);
            }
          } catch (err) {
            console.error(
              `[farmea-db] Error descifrando token de cuenta activa "${accDoc.accountId}": ${
                err instanceof Error ? err.message : String(err)
              }`,
            );
          }
        }

        // Collect schedules if not already collected via userDocs
        if (!hydratedUsers.some((u) => u.id === accDoc.ownerUserId)) {
          collectSchedulesFromAccount(accDoc);
        }

        // Apply stored command configs if base commands were empty
        if (baseBootState.commands.length === 0 && (accDoc.commands?.length ?? 0) > 0) {
          mergedCommandsFromDocs = accDoc.commands.map((c) => ({
            id: c.commandId,
            name: c.name,
            commandText: c.commandText,
            intervalSec: c.intervalSec,
            botTarget: c.botTarget,
            enabled: c.enabled,
            autoConfirmButton: c.autoConfirmButton,
            buttonKeywords: [...(c.buttonKeywords ?? [])],
            buttonCustomIds: [...(c.buttonCustomIds ?? [])],
            chainAfterId: c.chainAfterId ?? null,
            chainDelayMinSec: c.chainDelayMinSec ?? 0,
            chainDelayMaxSec: c.chainDelayMaxSec ?? 0,
          }));
        }
      }

      const bootState = AppStateSchema.parse({
        ...baseBootState,
        serviceAutoStart: true,
        commands: mergedCommandsFromDocs,
        accounts: activeProfiles,
        updatedAt: new Date().toISOString(),
      });

      await repository.saveState(bootState);
      await repository.mergeDefaultCommands(defaultCommands);
    }

    // Restore exact lastExecutedAt & nextRunAt into ScheduleStateStore BEFORE engine boots
    if (restoredSchedules.length > 0) {
      scheduleStateStore.hydrateAuditEntries(restoredSchedules);
    }

    // 3. Hydrate Presets from MongoDB
    const presetDocs = await this.models.Preset.find({});
    const hydratedPresets: StoredPreset[] = [];
    for (const p of presetDocs) {
      hydratedPresets.push({
        code: p.code,
        name: p.name ?? `Preset ${p.code}`,
        version: 1,
        createdAt: new Date(p.createdAt ?? Date.now()).toISOString(),
        createdByUserId: p.createdByUserId,
        createdByUsername: p.createdByUsername,
        includesSecrets: false,
        config: p.config as StoredPreset['config'],
      });
    }
    if (hydratedPresets.length > 0) {
      presetStore.hydrateFromRecords(hydratedPresets);
    }

    // 4. Seed the 12 official SótanoBot entries without duplicating existing MongoDB docs,
    // then hydrate MinigameEntries from MongoDB (or seed full local dictionary on very first boot)
    let minigameDocs = await this.models.MinigameEntry.find({});

    const officialSeedBatch = INITIAL_MINIGAME_SEED.map((item) => ({
      category: item.category,
      normalizedQuestion: normalizeMinigameKey(item.category, item.question) || item.question.toLowerCase(),
      question: item.question,
      answer: item.answer,
      source: 'manual' as const,
    }));

    if (this.models.MinigameEntry.seedIfMissing) {
      await this.models.MinigameEntry.seedIfMissing(officialSeedBatch);
    } else {
      const existingKeys = new Set(
        minigameDocs.map((m) => `${m.category}::${m.normalizedQuestion}`),
      );
      for (const seed of officialSeedBatch) {
        const composite = `${seed.category}::${seed.normalizedQuestion}`;
        if (!existingKeys.has(composite)) {
          await this.persistMinigameEntry(seed.category, seed.question, seed.answer, undefined, 'manual');
          existingKeys.add(composite);
        }
      }
    }

    if (minigameDocs.length === 0) {
      const localDict = minigameDictionaryStore.getAll();
      const seedEntries: Array<{
        category: MinigameType;
        normalizedQuestion: string;
        question: string;
        answer: string;
        source?: 'gemini' | 'manual';
      }> = [];
      for (const category of MINIGAME_TYPES) {
        for (const [question, answer] of Object.entries(localDict[category] ?? {})) {
          const cleanQ = question.trim();
          const cleanA = answer.trim();
          if (!cleanQ || !cleanA) continue;
          const normalizedQuestion = normalizeMinigameKey(category, cleanQ) || cleanQ.toLowerCase();
          seedEntries.push({
            category,
            normalizedQuestion,
            question: cleanQ,
            answer: cleanA,
            source: 'manual',
          });
        }
      }
      if (seedEntries.length > 0) {
        if (this.models.MinigameEntry.seedIfMissing) {
          await this.models.MinigameEntry.seedIfMissing(seedEntries);
        } else if (this.models.MinigameEntry.bulkUpsert) {
          await this.models.MinigameEntry.bulkUpsert(seedEntries);
        }
      }
    }

    minigameDocs = await this.models.MinigameEntry.find({});
    const minigamesLoaded = minigameDocs.length;

    if (minigameDocs.length > 0) {
      minigameDictionaryStore.hydrateFromEntries(
        minigameDocs.map((m) => ({
          category: m.category,
          question: m.question,
          answer: m.answer,
        })),
      );
    }

    return {
      enabled: true,
      usersLoaded: hydratedUsers.length,
      activeAccountsLoaded: activeAccountDocs.length,
      presetsLoaded: hydratedPresets.length,
      minigamesLoaded,
      schedulesRestored: restoredSchedules.length,
    };
  }

  /**
   * Resolves or upserts a User document and caches its Mongo ObjectId.
   */
  private async ensureUserObjectId(record: StoredUserRecord): Promise<Types.ObjectId> {
    const cleanAppState = {
      ...record.state,
      accounts: [], // Stored individually in AccountProfile collection
    };

    const upserted = await this.models.User.findOneAndUpdate(
      { userId: record.id },
      {
        $set: {
          userId: record.id,
          username: record.username,
          usernameLower: record.username.toLowerCase(),
          email: record.email,
          passwordHash: record.passwordHash,
          role: record.role,
          appState: cleanAppState,
          lastActivityAt: new Date(record.lastActivityAt),
        },
        $setOnInsert: {
          createdAt: new Date(record.createdAt),
        },
      },
      { upsert: true, returnDocument: 'after' },
    );

    const objectId = upserted?._id ?? this.userObjectIdCache.get(record.id) ?? new mongoose.Types.ObjectId();
    this.userObjectIdCache.set(record.id, objectId);
    return objectId;
  }

  /**
   * Persists a User record AND all of its AccountProfiles (with AES-encrypted tokens,
   * master switches, and command schedules) in MongoDB Atlas.
   */
  async persistUserAndAccounts(
    record: StoredUserRecord,
    secretStore: SecretStore,
    scheduleStateStore?: ScheduleStateStore,
    getUserScopedToken?: (userId: string, accountId: string) => Promise<string | null>,
  ): Promise<void> {
    if (!this.isActive()) return;

    await this.enqueue(async () => {
      const userObjectId = await this.ensureUserObjectId(record);
      const currentAccountIds: string[] = [];

      for (const acc of record.state.accounts) {
        currentAccountIds.push(acc.id);
        const rawToken =
          (await secretStore.getAccountToken(acc.id)) ??
          (getUserScopedToken ? await getUserScopedToken(record.id, acc.id) : null) ??
          '';

        const encryptedToken = rawToken ? encryptToken(rawToken, this.encryptionKey) : '';
        const { nekotinaEnabled, sotanoEnabled } = computeMasterSwitchFlags(
          record.state.commands,
          acc,
        );
        const commands = buildAccountCommandStates(acc, record.state.commands, scheduleStateStore);

        await this.models.AccountProfile.findOneAndUpdate(
          { accountId: acc.id },
          {
            $set: {
              userId: userObjectId,
              ownerUserId: record.id,
              accountId: acc.id,
              name: acc.alias,
              encryptedToken,
              channelId: acc.channelId,
              isActive: acc.enabled && !acc.pausedByCaptcha,
              enabled: acc.enabled,
              pausedByCaptcha: acc.pausedByCaptcha,
              isDonor: acc.isDonor,
              nekotinaEnabled,
              sotanoEnabled,
              commandOverrides: acc.commandOverrides ?? {},
              customCommands: acc.customCommands ?? [],
              commands,
            },
          },
          { upsert: true, returnDocument: 'after' },
        );
      }

      // Remove deleted accounts belonging to this user
      await this.models.AccountProfile.deleteMany({
        ownerUserId: record.id,
        accountId: { $nin: currentAccountIds },
      });
    });
  }

  async persistUserLoginActivity(userId: string, timestampIso: string = new Date().toISOString()): Promise<void> {
    if (!this.isActive()) return;
    await this.enqueue(async () => {
      await this.models.User.updateOne(
        { userId },
        { $set: { lastActivityAt: new Date(timestampIso) } },
      );
    });
  }

  /**
   * Persists a single command's `lastExecutedAt`, `nextRunAt`, and audit counts
   * inside its `AccountProfile` document right after execution or rescheduling.
   */
  async persistCommandSchedule(entry: CommandScheduleAuditEntry): Promise<void> {
    if (!this.isActive()) return;
    await this.enqueue(async () => {
      const updateResult = (await this.models.AccountProfile.updateOne(
        {
          accountId: entry.accountId,
          'commands.commandId': entry.commandId,
        },
        {
          $set: {
            'commands.$.lastExecutedAt': entry.lastExecutedAt,
            'commands.$.nextRunAt': entry.nextRunAt,
            'commands.$.successCount': entry.successCount,
            'commands.$.failureCount': entry.failureCount,
            'commands.$.buttonsConfirmedCount': entry.buttonsConfirmedCount,
            'commands.$.lastStatus': entry.lastStatus,
            'commands.$.lastReason': entry.lastReason,
          },
        },
      )) as { matchedCount?: number } | undefined;

      // If the command wasn't yet embedded inside `commands`, push a minimal entry so timing is never lost
      if (updateResult && updateResult.matchedCount === 0) {
        await this.models.AccountProfile.updateOne(
          { accountId: entry.accountId },
          {
            $push: {
              commands: {
                commandId: entry.commandId,
                name: entry.commandId,
                commandText: entry.commandId,
                intervalSec: 60,
                botTarget: entry.commandId.startsWith('sotano-') ? 'Sotano' : 'Nekotina',
                enabled: true,
                autoConfirmButton: false,
                buttonKeywords: [],
                buttonCustomIds: [],
                chainAfterId: null,
                chainDelayMinSec: 0,
                chainDelayMaxSec: 0,
                lastExecutedAt: entry.lastExecutedAt,
                nextRunAt: entry.nextRunAt,
                successCount: entry.successCount,
                failureCount: entry.failureCount,
                buttonsConfirmedCount: entry.buttonsConfirmedCount,
                lastStatus: entry.lastStatus,
                lastReason: entry.lastReason,
              },
            },
          },
        );
      }
    });
  }

  /**
   * Subscribes to `ScheduleStateStore` so every command execution updates
   * `lastExecutedAt` and `nextRunAt` in MongoDB automatically in real time.
   */
  attachScheduleListener(scheduleStateStore: ScheduleStateStore): () => void {
    this.detachScheduleListener?.();
    const onAuditChange = (entry: CommandScheduleAuditEntry) => {
      if (!this.isActive()) return;
      void this.persistCommandSchedule(entry);
    };
    scheduleStateStore.on('auditChange', onAuditChange);
    const detach = () => {
      scheduleStateStore.off('auditChange', onAuditChange);
    };
    this.detachScheduleListener = detach;
    return detach;
  }

  /**
   * Persists a Base62 Preset in MongoDB strictly stripped of tokens and private channels.
   */
  async persistPreset(preset: StoredPreset): Promise<void> {
    if (!this.isActive()) return;
    await this.enqueue(async () => {
      let createdBy: Types.ObjectId | null = null;
      if (preset.createdByUserId) {
        createdBy = this.userObjectIdCache.get(preset.createdByUserId) ?? null;
        if (!createdBy) {
          const userDoc = await this.models.User.findOne({ userId: preset.createdByUserId });
          if (userDoc?._id) {
            createdBy = userDoc._id;
            this.userObjectIdCache.set(preset.createdByUserId, userDoc._id);
          }
        }
      }

      // Double-sanitize config to guarantee zero tokens or private channelIds ever touch MongoDB
      const sanitizedConfig = extractPresetConfig({
        ...createDefaultAppState(),
        settings: preset.config.settings,
        commands: preset.config.commands,
        golem: preset.config.golem,
        autoRepair: preset.config.autoRepair,
        extraLife: preset.config.extraLife,
        casino: preset.config.casino,
        sotanoEconomy: preset.config.sotanoEconomy,
      });

      await this.models.Preset.findOneAndUpdate(
        { code: preset.code },
        {
          $set: {
            code: preset.code,
            name: preset.name,
            createdBy,
            createdByUserId: preset.createdByUserId,
            createdByUsername: preset.createdByUsername,
            config: sanitizedConfig,
            includesSecrets: false,
          },
          $setOnInsert: {
            createdAt: new Date(preset.createdAt),
          },
        },
        { upsert: true, returnDocument: 'after' },
      );
    });
  }

  /**
   * Looks up a normalized minigame question directly in MongoDB (`MinigameEntry` collection).
   */
  async findMinigameEntry(
    category: MinigameType,
    question: string,
  ): Promise<{ question: string; answer: string; source?: 'gemini' | 'manual' } | null> {
    if (!this.isActive()) return null;
    const cleanQ = question.trim();
    if (!cleanQ) return null;
    const normalizedQuestion = normalizeMinigameKey(category, cleanQ) || cleanQ.toLowerCase();

    try {
      const found = this.models.MinigameEntry.findOne
        ? await this.models.MinigameEntry.findOne({ category, normalizedQuestion })
        : (await this.models.MinigameEntry.find({ category, normalizedQuestion }))[0] ?? null;

      if (!found?.answer) return null;
      return {
        question: found.question,
        answer: found.answer,
        source: found.source,
      };
    } catch {
      return null;
    }
  }

  /**
   * Persists or updates a MinigameEntry in MongoDB (`trivia | emoji | pelicula | anime`)
   * with its indexed `normalizedQuestion` for fast lookup and optional `source` (`gemini` | `manual`).
   */
  async persistMinigameEntry(
    category: MinigameType,
    question: string,
    answer: string,
    previousQuestion?: string,
    source: 'gemini' | 'manual' = 'manual',
  ): Promise<void> {
    if (!this.isActive()) return;
    const cleanQ = question.trim();
    const cleanA = answer.trim();
    if (!cleanQ || !cleanA) return;
    const normalizedQuestion = normalizeMinigameKey(category, cleanQ) || cleanQ.toLowerCase();

    await this.enqueue(async () => {
      if (previousQuestion && previousQuestion.trim() && previousQuestion.trim() !== cleanQ) {
        const prevNorm =
          normalizeMinigameKey(category, previousQuestion.trim()) ||
          previousQuestion.trim().toLowerCase();
        if (prevNorm !== normalizedQuestion) {
          await this.models.MinigameEntry.deleteOne({
            category,
            normalizedQuestion: prevNorm,
          });
        }
      }

      await this.models.MinigameEntry.findOneAndUpdate(
        { category, normalizedQuestion },
        {
          $set: {
            category,
            normalizedQuestion,
            question: cleanQ,
            answer: cleanA,
            source,
          },
        },
        { upsert: true, returnDocument: 'after' },
      );
    });
  }

  async deleteMinigameEntry(category: MinigameType, question: string): Promise<void> {
    if (!this.isActive()) return;
    const cleanQ = question.trim();
    if (!cleanQ) return;
    const normalizedQuestion = normalizeMinigameKey(category, cleanQ) || cleanQ.toLowerCase();

    await this.enqueue(async () => {
      await this.models.MinigameEntry.deleteOne({ category, normalizedQuestion });
    });
  }
}
