import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import cors from '@fastify/cors';
import fastifyStatic from '@fastify/static';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import { WebSocket, WebSocketServer } from 'ws';
import { z } from 'zod';
import {
  BUILTIN_MINIGAMES,
  MINIGAME_TYPES,
  defaultMinigameDictionaryStore,
  normalizeMinigameKey,
  type MinigameDictionary,
  type MinigameDictionaryStore,
  type MinigameType,
} from './commands/minigames/minigame-answers.js';
import type { UnknownMinigameQuestionEvent } from './commands/minigames/minigameCommand.js';
import { resolveAccountCommand } from './core/commandContext.js';
import { createDefaultCommandRegistry, type CommandRegistry } from './core/commandRegistry.js';
import { LiveLogStore } from './data/liveLogStore.js';
import { LocalRepository } from './data/localRepository.js';
import {
  AccountCommandOverrideSchema,
  AccountProfileSchema,
  AutoRepairConfigSchema,
  BotCommandSchema,
  CasinoConfigSchema,
  ExtraLifeConfigSchema,
  GlobalSettingsSchema,
  GolemConfigSchema,
  MAX_ACCOUNTS,
  SotanoEconomyConfigSchema,
  createDefaultAppState,
  inferBotTarget,
  normalizeBotTarget,
  type AccountProfile,
  type ConsoleLog,
} from './data/models.js';
import { PresetStore, applyPresetConfigToState } from './data/presetStore.js';
import {
  UserAuthStore,
  hashPassword,
  verifyPassword,
  type PublicUserProfile,
  type StoredUserRecord,
} from './data/userAuthStore.js';
import type { CasinoSessionSummary } from './data/casinoStatsStore.js';
import type { SotanoBalancesMap } from './data/sotanoBalanceStore.js';
import {
  ScheduleStateStore,
  type NextRunTimestampByAccountAndCommand,
} from './data/scheduleStateStore.js';
import { DiagnosticEngine, type DiagnosticIncident } from './diagnostic/diagnosticEngine.js';
import {
  MongoPersistenceService,
  getDatabaseStatus,
} from './db/index.js';
import {
  createAuthMiddlewares,
  extractBearerToken,
  type AuthenticatedUser,
} from './middleware/authMiddleware.js';
import { EngineManager } from './network/engineManager.js';
import type { CaptchaAlert } from './network/missionManager.js';

export interface ServerDependencies {
  repository: LocalRepository;
  liveLogStore: LiveLogStore;
  scheduleStateStore: ScheduleStateStore;
  commandRegistry?: CommandRegistry;
  diagnosticEngine?: DiagnosticEngine;
  engineManager?: EngineManager;
  userAuthStore?: UserAuthStore;
  presetStore?: PresetStore;
  minigameDictionaryStore?: MinigameDictionaryStore;
  mongoPersistence?: MongoPersistenceService;
  frontendDistPath?: string;
  serveFrontendStatic?: boolean;
}

const TokenPayloadSchema = z.object({
  token: z.string().trim().min(1),
});

const DryRunPayloadSchema = z.object({
  dryRun: z.boolean(),
});

const RunNowPayloadSchema = z
  .object({
    commandTextOverride: z.string().trim().min(1).optional(),
  })
  .optional();

const ToggleBotPayloadSchema = z.object({
  botTarget: z.string().trim().min(1),
  enabled: z.boolean(),
});

const AuthRegisterPayloadSchema = z.object({
  username: z.string().trim().min(3).max(32),
  password: z.string().min(6).max(128),
  email: z.string().trim().email().optional().or(z.literal('')),
});

const AuthLoginPayloadSchema = z.object({
  username: z.string().trim().min(1),
  password: z.string().min(1),
});

const AuthChangePasswordSchema = z.object({
  currentPassword: z.string().min(1),
  newPassword: z.string().min(6).max(128),
});

const AdminUpdateRoleSchema = z.object({
  role: z.enum(['admin', 'user']),
});

const PresetSharePayloadSchema = z
  .object({
    name: z.string().trim().min(1).max(80).optional(),
  })
  .optional();

const PresetImportPayloadSchema = z.object({
  code: z.string().trim().min(1),
});

const MinigameTypeSchema = z.enum(['trivia', 'emoji', 'pelicula', 'anime']).default('trivia');

const MinigameDictionaryUpsertSchema = z.object({
  type: MinigameTypeSchema,
  question: z.string().trim().min(1),
  answer: z.string().trim().min(1),
  previousQuestion: z.string().trim().optional(),
});

const MinigameDictionaryDeleteSchema = z.object({
  type: MinigameTypeSchema,
  question: z.string().trim().min(1),
});

const MinigameCategoryUpsertSchema = z.object({
  question: z.string().trim().min(1),
  answer: z.string().trim().min(1),
  previousQuestion: z.string().trim().optional(),
});

const MinigameCategoryBulkSchema = z.object({
  entries: z.union([
    z.array(
      z.object({
        question: z.string().trim().min(1),
        answer: z.string().trim().min(1),
      }),
    ),
    z.record(z.string().min(1), z.string().min(1)),
  ]),
});

const MinigameBulkImportSchema = z.union([
  z.object({
    entries: z
      .array(
        z.object({
          category: z.enum(['trivia', 'emoji', 'pelicula', 'anime']),
          question: z.string().trim().min(1),
          answer: z.string().trim().min(1),
        }),
      )
      .min(1),
  }),
  z.object({
    trivia: z.record(z.string(), z.string()).optional(),
    emoji: z.record(z.string(), z.string()).optional(),
    pelicula: z.record(z.string(), z.string()).optional(),
    anime: z.record(z.string(), z.string()).optional(),
  }),
]);

const MinigameCategoryDeleteSchema = z.object({
  question: z.string().trim().min(1),
});

const MinigameLearnAndReplySchema = z.object({
  id: z.string().trim().optional(),
  category: z.enum(['trivia', 'emoji', 'pelicula', 'anime']),
  questionText: z.string().trim().min(1),
  answer: z.string().trim().min(1),
  accountId: z.string().trim().min(1),
  channelId: z.string().trim().optional(),
  messageId: z.string().trim().optional(),
});

const AccountUpsertBodySchema = AccountProfileSchema.extend({
  token: z.string().trim().min(1).optional(),
});

export interface PublicAccountView extends AccountProfile {
  hasToken: boolean;
}

function sendSocketJson(client: WebSocket, payload: unknown): void {
  if (client.readyState === WebSocket.OPEN) {
    client.send(JSON.stringify(payload));
  }
}

export async function createServer(deps: ServerDependencies): Promise<FastifyInstance> {
  const { repository, liveLogStore, scheduleStateStore } = deps;
  const commandRegistry = deps.commandRegistry ?? createDefaultCommandRegistry();
  const diagnosticEngine = deps.diagnosticEngine ?? new DiagnosticEngine();
  const minigameDictionaryStore = deps.minigameDictionaryStore ?? defaultMinigameDictionaryStore;
  const dataDir = path.dirname(repository.configFilePath);
  const userAuthStore =
    deps.userAuthStore ??
    new UserAuthStore({
      filePath: path.join(dataDir, 'users.json'),
      secretStore: repository.getSecretStore(),
    });
  if (!deps.userAuthStore) {
    await userAuthStore.init();
  }

  const presetStore =
    deps.presetStore ??
    new PresetStore({
      filePath: path.join(dataDir, 'presets.json'),
    });
  if (!deps.presetStore) {
    await presetStore.init();
  }

  const mongoPersistence = deps.mongoPersistence ?? new MongoPersistenceService();
  const detachMongoScheduleListener = mongoPersistence.attachScheduleListener(scheduleStateStore);

  const engineManager =
    deps.engineManager ??
    new EngineManager({
      repository,
      liveLogStore,
      scheduleStateStore,
      commandRegistry,
      diagnosticEngine,
      minigameDictionaryStore,
      mongoPersistence,
    });

  let activeUserId: string | null = null;
  let switchingUserProfile = false;
  const wsClients = new Map<WebSocket, AuthenticatedUser>();

  function getOwnedAccountIdsForUser(userId: string): Set<string> {
    const rec = userAuthStore.getUserRecordById(userId);
    const ids = new Set<string>();
    if (rec) {
      for (const acc of rec.state.accounts) {
        ids.add(acc.id);
      }
    }
    if (activeUserId === userId) {
      for (const acc of repository.currentState.accounts) {
        ids.add(acc.id);
      }
    }
    return ids;
  }

  async function findAccountOwnerId(accountId: string): Promise<string | null> {
    for (const rec of userAuthStore.getAllUserRecords()) {
      if (rec.state.accounts.some((a) => a.id === accountId)) {
        return rec.id;
      }
    }
    if (mongoPersistence.isActive()) {
      return mongoPersistence.findAccountOwnerUserId(accountId);
    }
    return null;
  }

  /**
   * Enforces strict tenant isolation for account-scoped routes:
   * - If `accountId` belongs to another user (and requester is not the owner), returns HTTP 403.
   * - If `mustExist` is true and the account is not found in the requester's profile, returns HTTP 404.
   */
  async function assertAccountAccess(
    request: FastifyRequest,
    reply: import('fastify').FastifyReply,
    accountId: string,
    options: { mustExist?: boolean } = {},
  ): Promise<boolean> {
    const reqUser = request.user;
    if (!reqUser) {
      await reply.code(401).send({ error: 'Autenticación requerida.' });
      return false;
    }

    const ownerId = await findAccountOwnerId(accountId);
    if (ownerId && ownerId !== reqUser.id) {
      await reply.code(403).send({
        error: `Acceso denegado: la cuenta "${accountId}" pertenece a otro usuario.`,
      });
      return false;
    }

    if (options.mustExist) {
      const owned = repository.currentState.accounts.some((a) => a.id === accountId);
      if (!owned) {
        await reply.code(404).send({
          error: `Cuenta "${accountId}" no encontrada en tu perfil.`,
        });
        return false;
      }
    }

    return true;
  }

  function filterLogsForUser(user: AuthenticatedUser, allLogs: ConsoleLog[]): ConsoleLog[] {
    if (user.role === 'admin') return allLogs;
    const owned = getOwnedAccountIdsForUser(user.id);
    return allLogs.filter((entry) => {
      const metaUserId =
        typeof entry.metadata?.userId === 'string' ? entry.metadata.userId : undefined;
      if (metaUserId && metaUserId !== user.id) return false;
      if (entry.accountId) return owned.has(entry.accountId);
      return true;
    });
  }

  function filterScheduleForUser(
    user: AuthenticatedUser,
    snapshot: NextRunTimestampByAccountAndCommand,
  ): NextRunTimestampByAccountAndCommand {
    const owned = getOwnedAccountIdsForUser(user.id);
    const filtered: NextRunTimestampByAccountAndCommand = {};
    for (const [accId, cmds] of Object.entries(snapshot)) {
      if (owned.has(accId)) {
        filtered[accId] = cmds;
      }
    }
    return filtered;
  }

  function filterBalancesForUser(
    user: AuthenticatedUser,
    balances: SotanoBalancesMap,
  ): SotanoBalancesMap {
    const owned = getOwnedAccountIdsForUser(user.id);
    const filtered: SotanoBalancesMap = {};
    for (const [accId, bal] of Object.entries(balances)) {
      if (owned.has(accId)) {
        filtered[accId] = bal;
      }
    }
    return filtered;
  }

  function filterIncidentsForUser(
    user: AuthenticatedUser,
    allIncidents: DiagnosticIncident[],
  ): DiagnosticIncident[] {
    if (user.role === 'admin') return allIncidents;
    const owned = getOwnedAccountIdsForUser(user.id);
    return allIncidents.filter((inc) => !inc.accountId || owned.has(inc.accountId));
  }

  function filterPendingQuestionsForUser(
    user: AuthenticatedUser,
    questions: UnknownMinigameQuestionEvent[],
  ): UnknownMinigameQuestionEvent[] {
    if (user.role === 'admin') return questions;
    const owned = getOwnedAccountIdsForUser(user.id);
    return questions.filter((q) => owned.has(q.accountId));
  }

  /**
   * Verifies JWT and resolves the user directly from MongoDB Atlas when active
   * (never relying exclusively on an in-memory Map that could be empty after restart).
   */
  async function verifyAuthenticatedUser(token: string): Promise<PublicUserProfile | null> {
    const payload = await userAuthStore.verifyTokenPayload(token);
    if (!payload) return null;

    if (mongoPersistence.isActive()) {
      const dbUser = await mongoPersistence.findUserById(
        payload.sub,
        commandRegistry.createDefaultCommands(),
        userAuthStore,
        repository.getSecretStore(),
      );
      if (!dbUser) return null;
      const cached = userAuthStore.upsertUserRecord(dbUser);
      return userAuthStore.toPublicUser(cached);
    }

    return userAuthStore.getUserById(payload.sub);
  }

  async function activateUserProfile(user: PublicUserProfile): Promise<void> {
    if (activeUserId === user.id) return;
    // Update activeUserId BEFORE mutating repository or syncing engines so statusChange events
    // can NEVER overwrite the previous user's stored state with the incoming user's state.
    activeUserId = user.id;
    switchingUserProfile = true;
    try {
      let storedState = userAuthStore.getUserState(user.id);
      if (!storedState && mongoPersistence.isActive()) {
        const dbUser = await mongoPersistence.findUserById(
          user.id,
          commandRegistry.createDefaultCommands(),
          userAuthStore,
          repository.getSecretStore(),
        );
        if (dbUser) {
          userAuthStore.upsertUserRecord(dbUser);
          storedState = dbUser.state;
        }
      }
      if (storedState) {
        await repository.saveState(storedState);
        await repository.mergeDefaultCommands(commandRegistry.createDefaultCommands());
        await userAuthStore.syncUserTokensToActiveStore(
          user.id,
          storedState.accounts.map((a) => a.id),
        );
        await engineManager.syncWithState({ forceAll: true });
      }
    } finally {
      switchingUserProfile = false;
    }
  }

  const { requireAuth, requireAdmin } = createAuthMiddlewares({
    verifyUserFromToken: verifyAuthenticatedUser,
    onAuthenticated: activateUserProfile,
  });

  async function persistActiveUserState(userId: string | null = activeUserId): Promise<void> {
    const effectiveUserId = userId ?? activeUserId ?? userAuthStore.getAllUserRecords()[0]?.id ?? null;
    if (!effectiveUserId) return;
    const current = repository.currentState;
    const existingRecord = userAuthStore.getUserRecordById(effectiveUserId);
    if (!existingRecord) return;

    await userAuthStore.saveUserState(effectiveUserId, current);
    await userAuthStore.captureActiveTokensForUser(
      effectiveUserId,
      current.accounts.map((a) => a.id),
    );
    if (mongoPersistence.isActive()) {
      const fullRecord = userAuthStore.getUserRecordById(effectiveUserId);
      if (fullRecord) {
        await mongoPersistence.persistUserAndAccounts(
          fullRecord,
          repository.getSecretStore(),
          scheduleStateStore,
          (uid, accId) => userAuthStore.getUserAccountToken(uid, accId),
        );
      }
    }
  }

  const app = Fastify({
    logger: false,
  });

  app.setErrorHandler((error, _request, reply) => {
    const mapped = MongoPersistenceService.mapErrorToHttp(error);
    if (mapped) {
      return reply.code(mapped.statusCode).send({
        error: mapped.error,
        details: mapped.details,
      });
    }
    const statusCode =
      typeof (error as { statusCode?: unknown }).statusCode === 'number'
        ? (error as { statusCode: number }).statusCode
        : 500;
    return reply.code(statusCode).send({
      error: error instanceof Error ? error.message : 'Error interno del servidor',
    });
  });

  await app.register(cors, {
    origin: true,
  });

  const wss = new WebSocketServer({
    noServer: true,
  });

  const handleUpgrade = (
    req: import('node:http').IncomingMessage,
    socket: import('node:stream').Duplex,
    head: Buffer,
  ) => {
    const rawUrl = req.url ?? '/';
    const parsedUrl = new URL(rawUrl, 'http://localhost');
    if (parsedUrl.pathname !== '/ws') {
      socket.destroy();
      return;
    }

    const queryToken = parsedUrl.searchParams.get('token')?.trim() ?? '';
    const authHeader =
      typeof req.headers.authorization === 'string' ? req.headers.authorization : '';
    const headerMatch = authHeader.match(/^Bearer\s+(.+)$/i);
    const token = queryToken || headerMatch?.[1]?.trim() || '';

    if (!token) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    void verifyAuthenticatedUser(token)
      .then(async (user) => {
        if (!user) {
          socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
          socket.destroy();
          return;
        }
        await activateUserProfile(user);
        wss.handleUpgrade(req, socket, head, (ws) => {
          wsClients.set(ws, {
            id: user.id,
            username: user.username,
            role: user.role,
            email: user.email,
          });
          ws.on('close', () => {
            wsClients.delete(ws);
          });
          wss.emit('connection', ws, req);
        });
      })
      .catch(() => {
        socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
        socket.destroy();
      });
  };

  app.server.on('upgrade', handleUpgrade);

  async function buildStateEnvelope(targetUserId?: string) {
    const resolvedUserId = targetUserId ?? activeUserId ?? undefined;
    const state =
      resolvedUserId && resolvedUserId !== activeUserId
        ? (userAuthStore.getUserState(resolvedUserId) ?? repository.currentState)
        : repository.currentState;
    const ownedIds = new Set(state.accounts.map((acc) => acc.id));
    const allTokenStatuses = await repository.getTokenStatusMap();
    const tokenStatusByAccountId: Record<string, boolean> = {};
    const mineCountByAccountId: Record<string, number> = {};
    const accounts: PublicAccountView[] = state.accounts.map((acc) => {
      const hasTok = allTokenStatuses[acc.id] ?? false;
      tokenStatusByAccountId[acc.id] = hasTok;
      mineCountByAccountId[acc.id] = engineManager.autoRepairManager.getMineCount(acc.id);
      return {
        ...acc,
        hasToken: hasTok,
      };
    });

    const engineStatuses = engineManager
      .getAccountStatuses()
      .filter((st) => ownedIds.has(st.accountId));
    const allBalances = engineManager.sotanoBalanceStore.getAll();
    const sotanoBalances: SotanoBalancesMap = {};
    for (const [accId, bal] of Object.entries(allBalances)) {
      if (ownedIds.has(accId)) {
        sotanoBalances[accId] = bal;
      }
    }

    return {
      state,
      accounts,
      tokenStatusByAccountId,
      mineCountByAccountId,
      serviceRunning: engineManager.isRunning(),
      engineStatuses,
      casinoStats: engineManager.casinoStatsStore.getSummary(),
      sotanoBalances,
    };
  }

  async function broadcastStateUpdate(targetUserId: string | null = activeUserId): Promise<void> {
    const effectiveUserId = targetUserId ?? activeUserId;
    await persistActiveUserState(effectiveUserId);
    const envelope = await buildStateEnvelope(effectiveUserId ?? undefined);
    for (const [client, wsUser] of wsClients.entries()) {
      if (effectiveUserId && wsUser.id !== effectiveUserId) continue;
      sendSocketJson(client, {
        type: 'state:update',
        ...envelope,
      });
    }
  }

  // Strictly protect all /api/* routes (except login, register, health, auth/me, logout)
  // via `requireAuth` and enforce `requireAdmin` (HTTP 403) for all /api/admin/* endpoints.
  app.addHook('preHandler', async (request, reply) => {
    if (!request.url.startsWith('/api/')) return;
    if (
      request.url === '/api/health' ||
      request.url.startsWith('/api/auth/login') ||
      request.url.startsWith('/api/auth/register') ||
      request.url.startsWith('/api/auth/me') ||
      request.url.startsWith('/api/auth/logout')
    ) {
      return;
    }

    await requireAuth(request, reply);
    if (reply.sent) return;

    if (request.url.startsWith('/api/admin/') || request.url === '/api/admin') {
      await requireAdmin(request, reply);
    }
  });

  wss.on('connection', (socket) => {
    const wsUser = wsClients.get(socket);
    if (!wsUser) {
      socket.close(1008, 'Unauthorized');
      return;
    }
    void buildStateEnvelope(wsUser.id).then((envelope) => {
      if (socket.readyState !== WebSocket.OPEN) return;
      const scopedSchedule = filterScheduleForUser(wsUser, scheduleStateStore.getSnapshot());
      const scopedIncidents = filterIncidentsForUser(wsUser, diagnosticEngine.getIncidents());
      sendSocketJson(socket, {
        type: 'init',
        ...envelope,
        logs: filterLogsForUser(wsUser, liveLogStore.getLogs()),
        schedule: scopedSchedule,
        nextRunTimestamps: scopedSchedule,
        diagnostics: {
          incidents: scopedIncidents,
          terminal3:
            wsUser.role === 'admin'
              ? diagnosticEngine.generateTerminal3Report()
              : `[TERMINAL 3 | SOTANO] unique=${scopedIncidents.length}\n${
                  scopedIncidents.length === 0
                    ? 'STATUS: CLEAN'
                    : scopedIncidents.map((i, idx) => `${idx + 1}. [${i.kind} x${i.count}] ${i.source} :: ${i.title}`).join('\n')
                }`,
        },
        pendingMinigameQuestions: filterPendingQuestionsForUser(
          wsUser,
          engineManager.minigameResponder.getPendingUnknownQuestions(),
        ),
      });
    });
  });

  const onLog = (entry: ConsoleLog) => {
    const metaUserId =
      typeof entry.metadata?.userId === 'string' ? entry.metadata.userId : undefined;
    for (const [client, wsUser] of wsClients.entries()) {
      if (wsUser.role === 'admin') {
        sendSocketJson(client, { type: 'log', entry });
        continue;
      }
      if (metaUserId && metaUserId !== wsUser.id) continue;
      if (entry.accountId) {
        const owned = getOwnedAccountIdsForUser(wsUser.id);
        if (!owned.has(entry.accountId)) continue;
      }
      sendSocketJson(client, { type: 'log', entry });
    }
  };
  const onLogsClear = () => {
    for (const [client, wsUser] of wsClients.entries()) {
      if (!activeUserId || wsUser.id === activeUserId || wsUser.role === 'admin') {
        sendSocketJson(client, { type: 'logs:clear' });
      }
    }
  };
  const onScheduleChange = (schedule: NextRunTimestampByAccountAndCommand) => {
    for (const [client, wsUser] of wsClients.entries()) {
      const scoped = filterScheduleForUser(wsUser, schedule);
      sendSocketJson(client, {
        type: 'schedule:update',
        schedule: scoped,
        nextRunTimestamps: scoped,
      });
    }
  };
  const onCaptchaAlert = (alert: CaptchaAlert) => {
    for (const [client, wsUser] of wsClients.entries()) {
      if (wsUser.role === 'admin' || getOwnedAccountIdsForUser(wsUser.id).has(alert.accountId)) {
        sendSocketJson(client, { type: 'captcha:alert', alert });
      }
    }
    void broadcastStateUpdate().catch((err) => {
      console.error('[farmea-db] Error persistiendo estado tras alerta captcha:', err);
      diagnosticEngine.recordError(
        'mongodb',
        'Error persistiendo alerta captcha',
        err instanceof Error ? err.message : String(err),
      );
    });
  };
  const onEngineStatusChange = () => {
    if (switchingUserProfile) return;
    void broadcastStateUpdate().catch((err) => {
      console.error('[farmea-db] Error persistiendo estado tras cambio de motor:', err);
      diagnosticEngine.recordError(
        'mongodb',
        'Error persistiendo cambio de estado del motor',
        err instanceof Error ? err.message : String(err),
      );
    });
  };
  const onDiagnosticChange = (incidents: DiagnosticIncident[]) => {
    for (const [client, wsUser] of wsClients.entries()) {
      const scopedIncidents = filterIncidentsForUser(wsUser, incidents);
      sendSocketJson(client, {
        type: 'diagnostic:update',
        incidents: scopedIncidents,
        terminal3:
          wsUser.role === 'admin'
            ? diagnosticEngine.generateTerminal3Report()
            : `[TERMINAL 3 | SOTANO] unique=${scopedIncidents.length}\n${
                scopedIncidents.length === 0 ? 'STATUS: CLEAN' : scopedIncidents.map((i) => i.title).join('\n')
              }`,
      });
    }
  };
  const onCasinoStatsChange = (casinoStats: CasinoSessionSummary) => {
    for (const [client, wsUser] of wsClients.entries()) {
      if (wsUser.role === 'admin') {
        sendSocketJson(client, { type: 'casino:stats', casinoStats });
        continue;
      }
      const owned = getOwnedAccountIdsForUser(wsUser.id);
      const filteredByAccount: CasinoSessionSummary['byAccount'] = {};
      for (const [accId, stats] of Object.entries(casinoStats.byAccount)) {
        if (owned.has(accId)) {
          filteredByAccount[accId] = stats;
        }
      }
      sendSocketJson(client, {
        type: 'casino:stats',
        casinoStats: { ...casinoStats, byAccount: filteredByAccount },
      });
    }
  };
  const onSotanoBalanceChange = (sotanoBalances: SotanoBalancesMap) => {
    for (const [client, wsUser] of wsClients.entries()) {
      sendSocketJson(client, {
        type: 'sotano:balance',
        sotanoBalances: filterBalancesForUser(wsUser, sotanoBalances),
      });
    }
  };
  const onUnknownMinigameQuestion = (question: UnknownMinigameQuestionEvent) => {
    for (const [client, wsUser] of wsClients.entries()) {
      if (wsUser.role === 'admin' || getOwnedAccountIdsForUser(wsUser.id).has(question.accountId)) {
        sendSocketJson(client, {
          type: 'minigame:unknown_question',
          question,
        });
      }
    }
  };

  liveLogStore.on('log', onLog);
  liveLogStore.on('clear', onLogsClear);
  scheduleStateStore.on('change', onScheduleChange);
  engineManager.on('captcha', onCaptchaAlert);
  engineManager.on('statusChange', onEngineStatusChange);
  engineManager.on('unknownMinigameQuestion', onUnknownMinigameQuestion);
  diagnosticEngine.on('change', onDiagnosticChange);
  engineManager.casinoStatsStore.on('change', onCasinoStatsChange);
  engineManager.sotanoBalanceStore.on('change', onSotanoBalanceChange);

  app.addHook('onClose', async () => {
    app.server.off('upgrade', handleUpgrade);
    liveLogStore.off('log', onLog);
    liveLogStore.off('clear', onLogsClear);
    scheduleStateStore.off('change', onScheduleChange);
    engineManager.off('captcha', onCaptchaAlert);
    engineManager.off('statusChange', onEngineStatusChange);
    engineManager.off('unknownMinigameQuestion', onUnknownMinigameQuestion);
    diagnosticEngine.off('change', onDiagnosticChange);
    engineManager.casinoStatsStore.off('change', onCasinoStatsChange);
    engineManager.sotanoBalanceStore.off('change', onSotanoBalanceChange);
    detachMongoScheduleListener();
    await engineManager.stopService();
    await mongoPersistence.flush();
    await new Promise<void>((resolve) => {
      wss.close(() => resolve());
    });
  });

  // --- Health, Auth & Global State ---

  const buildHealthPayload = () => {
    const activeAccounts = repository.currentState.accounts.filter(
      (acc) => acc.enabled && !acc.pausedByCaptcha,
    ).length;
    return {
      status: 'ok',
      service: 'farmea-backend',
      running: engineManager.isRunning(),
      dryRun: repository.currentState.dryRun,
      activeAccounts,
      connectedClients: wss.clients.size,
      uptimeSec: Math.floor(process.uptime()),
      database: getDatabaseStatus(),
    };
  };

  // Public unauthenticated health check endpoint for Render uptime monitoring
  app.get('/health', async () => buildHealthPayload());

  app.get('/api/health', async () => buildHealthPayload());

  app.get('/api/auth/me', async (request) => {
    const hasUsers = mongoPersistence.isActive()
      ? (await mongoPersistence.countUsers()) > 0
      : userAuthStore.hasUsers();
    const token = extractBearerToken(request);
    if (!token) {
      return {
        authenticated: false,
        user: null,
        hasUsers,
      };
    }
    const verified = await verifyAuthenticatedUser(token);
    if (!verified) {
      return {
        authenticated: false,
        user: null,
        hasUsers,
      };
    }
    await activateUserProfile(verified);
    return {
      authenticated: true,
      user: verified,
      hasUsers: true,
    };
  });

  app.post('/api/auth/register', async (request, reply) => {
    const parsed = AuthRegisterPayloadSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: 'Datos de registro inválidos',
        details: parsed.error.message,
      });
    }

    try {
      const existingCount = mongoPersistence.isActive()
        ? await mongoPersistence.countUsers()
        : userAuthStore.userCount;
      const isFirstUser = existingCount === 0;
      let seedState = createDefaultAppState();
      if (isFirstUser) {
        // Migrate existing configuration & accounts seamlessly into the first user profile
        seedState = repository.currentState;
      } else {
        seedState = {
          ...createDefaultAppState(),
          commands: commandRegistry.createDefaultCommands(),
        };
      }

      let user: PublicUserProfile;
      let token: string;
      let state = seedState;

      if (mongoPersistence.isActive()) {
        const cleanUsername = parsed.data.username.trim();
        const cleanEmail = parsed.data.email?.trim().toLowerCase() || undefined;
        const id = `usr-${crypto.randomBytes(6).toString('hex')}`;
        const nowIso = new Date().toISOString();
        const role = userAuthStore.resolveRoleForNewUser(cleanUsername, existingCount);
        const passwordHash = hashPassword(parsed.data.password);

        const newRecord: StoredUserRecord = {
          id,
          username: cleanUsername,
          email: cleanEmail,
          role,
          passwordHash,
          createdAt: nowIso,
          lastActivityAt: nowIso,
          state: seedState,
        };

        // Persist directly in MongoDB Atlas first via UserModel.create() (enforces unique username/email & schema validation)
        await mongoPersistence.createUser(newRecord);
        const cached = userAuthStore.upsertUserRecord(newRecord);
        user = userAuthStore.toPublicUser(cached);
        token = await userAuthStore.signTokenForUser(user);
        state = cached.state;
      } else {
        const registered = await userAuthStore.register({
          username: parsed.data.username,
          password: parsed.data.password,
          email: parsed.data.email || undefined,
          initialState: seedState,
        });
        user = registered.user;
        token = registered.token;
        state = registered.state;
      }

      if (isFirstUser) {
        await userAuthStore.captureActiveTokensForUser(
          user.id,
          state.accounts.map((a) => a.id),
        );
      }

      activeUserId = user.id;
      await repository.saveState(state);
      await repository.mergeDefaultCommands(commandRegistry.createDefaultCommands());
      await engineManager.syncWithState({ forceAll: true });

      liveLogStore.append({
        level: 'success',
        source: 'auth',
        message: `Usuario "${user.username}" registrado y sesión JWT iniciada.`,
      });

      await broadcastStateUpdate();
      const envelope = await buildStateEnvelope();
      return reply.code(201).send({
        ok: true,
        token,
        user,
        ...envelope,
      });
    } catch (err) {
      const mapped = MongoPersistenceService.mapErrorToHttp(err);
      if (mapped) {
        return reply.code(mapped.statusCode).send({
          error: mapped.error,
          details: mapped.details,
        });
      }
      return reply.code(409).send({
        error: err instanceof Error ? err.message : 'Error registrando usuario',
      });
    }
  });

  app.post('/api/auth/login', async (request, reply) => {
    const parsed = AuthLoginPayloadSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: 'Credenciales inválidas',
        details: parsed.error.message,
      });
    }

    try {
      let user: PublicUserProfile;
      let token: string;
      let state = repository.currentState;

      if (mongoPersistence.isActive()) {
        // Query MongoDB Atlas directly so login NEVER relies on an ephemeral in-memory Map
        const found = await mongoPersistence.findUserForAuth(
          parsed.data.username,
          commandRegistry.createDefaultCommands(),
          userAuthStore,
          repository.getSecretStore(),
        );
        if (!found || !verifyPassword(parsed.data.password, found.passwordHash)) {
          return reply.code(401).send({ error: 'Usuario o contraseña incorrectos' });
        }
        if (userAuthStore.isConfiguredAdmin(found.username)) {
          found.role = 'admin';
        }
        found.lastActivityAt = new Date().toISOString();
        const cached = userAuthStore.upsertUserRecord(found);
        user = userAuthStore.toPublicUser(cached);
        token = await userAuthStore.signTokenForUser(user);
        state = cached.state;
        await mongoPersistence.persistUserLoginActivity(user.id, found.lastActivityAt);
      } else {
        const loggedIn = await userAuthStore.login({
          username: parsed.data.username,
          password: parsed.data.password,
        });
        user = loggedIn.user;
        token = loggedIn.token;
        state = loggedIn.state;
      }

      activeUserId = user.id;
      await repository.saveState(state);
      await repository.mergeDefaultCommands(commandRegistry.createDefaultCommands());
      await userAuthStore.syncUserTokensToActiveStore(
        user.id,
        state.accounts.map((a) => a.id),
      );
      await engineManager.syncWithState({ forceAll: true });

      liveLogStore.append({
        level: 'info',
        source: 'auth',
        message: `Sesión iniciada como "${user.username}". Perfil y cuentas restaurados.`,
      });

      const scheduleSnapshot = scheduleStateStore.getSnapshot();
      for (const [client, wsUser] of wsClients.entries()) {
        if (wsUser.id !== user.id) continue;
        const scoped = filterScheduleForUser(wsUser, scheduleSnapshot);
        sendSocketJson(client, {
          type: 'schedule:update',
          schedule: scoped,
          nextRunTimestamps: scoped,
        });
      }
      await broadcastStateUpdate(user.id);
      const envelope = await buildStateEnvelope(user.id);
      return {
        ok: true,
        token,
        user,
        ...envelope,
      };
    } catch (err) {
      return reply.code(401).send({
        error: err instanceof Error ? err.message : 'Usuario o contraseña incorrectos',
      });
    }
  });

  const handleChangePassword = async (
    request: FastifyRequest,
    reply: import('fastify').FastifyReply,
  ) => {
    const parsed = AuthChangePasswordSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: 'Datos de cambio de contraseña inválidos',
        details: parsed.error.message,
      });
    }

    const token = extractBearerToken(request);
    const verified = token ? await verifyAuthenticatedUser(token) : null;
    const targetUserId = verified?.id ?? activeUserId;
    if (!targetUserId) {
      return reply.code(401).send({ error: 'Sesión no autenticada' });
    }

    try {
      if (mongoPersistence.isActive()) {
        const dbUser = await mongoPersistence.findUserById(
          targetUserId,
          commandRegistry.createDefaultCommands(),
          userAuthStore,
          repository.getSecretStore(),
        );
        if (!dbUser) {
          return reply.code(404).send({ error: 'Usuario no encontrado en MongoDB' });
        }
        if (!verifyPassword(parsed.data.currentPassword, dbUser.passwordHash)) {
          return reply.code(400).send({ error: 'La contraseña actual es incorrecta' });
        }
        const newHash = hashPassword(parsed.data.newPassword);
        await mongoPersistence.updateUserPassword(targetUserId, newHash);
        userAuthStore.upsertUserRecord({
          ...dbUser,
          passwordHash: newHash,
          lastActivityAt: new Date().toISOString(),
        });
      } else {
        await userAuthStore.changePassword(
          targetUserId,
          parsed.data.currentPassword,
          parsed.data.newPassword,
        );
      }

      liveLogStore.append({
        level: 'success',
        source: 'auth',
        message: 'Contraseña actualizada y guardada con hash bcrypt.',
      });
      return { ok: true };
    } catch (err) {
      const mapped = MongoPersistenceService.mapErrorToHttp(err);
      if (mapped) {
        return reply.code(mapped.statusCode).send({ error: mapped.error, details: mapped.details });
      }
      return reply.code(400).send({
        error: err instanceof Error ? err.message : 'Error actualizando contraseña',
      });
    }
  };

  app.put('/api/auth/password', handleChangePassword);
  app.patch('/api/auth/password', handleChangePassword);

  app.post('/api/auth/logout', async () => {
    activeUserId = null;
    return { ok: true };
  });

  app.get('/api/state', async () => {
    return buildStateEnvelope();
  });

  app.put('/api/state', async (request, reply) => {
    try {
      await repository.saveState(request.body);
      await engineManager.syncWithState();
      liveLogStore.append({
        level: 'info',
        source: 'repository',
        message: 'Configuración global actualizada.',
      });
      await broadcastStateUpdate();
      return buildStateEnvelope();
    } catch (err) {
      const mapped = MongoPersistenceService.mapErrorToHttp(err);
      if (mapped) {
        return reply.code(mapped.statusCode).send({ error: mapped.error, details: mapped.details });
      }
      return reply.code(400).send({
        error: 'Invalid AppState payload',
        details: err instanceof Error ? err.message : String(err),
      });
    }
  });

  app.patch('/api/state', async (request, reply) => {
    try {
      const patch =
        typeof request.body === 'object' && request.body !== null
          ? (request.body as Record<string, unknown>)
          : {};
      await repository.saveState({
        ...repository.currentState,
        ...patch,
      });
      await engineManager.syncWithState();
      liveLogStore.append({
        level: 'info',
        source: 'repository',
        message: 'Configuración global actualizada (PATCH).',
      });
      await broadcastStateUpdate();
      return buildStateEnvelope();
    } catch (err) {
      const mapped = MongoPersistenceService.mapErrorToHttp(err);
      if (mapped) {
        return reply.code(mapped.statusCode).send({ error: mapped.error, details: mapped.details });
      }
      return reply.code(400).send({
        error: 'Invalid AppState patch payload',
        details: err instanceof Error ? err.message : String(err),
      });
    }
  });

  // --- Service Control & Dry-Run ---

  app.post('/api/service/start', async () => {
    if (repository.currentState.serviceAutoStart !== true) {
      await repository.updateState((state) => ({
        ...state,
        serviceAutoStart: true,
      }));
    }
    await engineManager.startService();
    await broadcastStateUpdate();
    return buildStateEnvelope();
  });

  app.post('/api/service/stop', async () => {
    if (repository.currentState.serviceAutoStart !== false) {
      await repository.updateState((state) => ({
        ...state,
        serviceAutoStart: false,
      }));
    }
    await engineManager.stopService();
    await broadcastStateUpdate();
    return buildStateEnvelope();
  });

  app.post('/api/service/dry-run', async (request, reply) => {
    const parsed = DryRunPayloadSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'dryRun must be a boolean' });
    }
    const wasRunning = engineManager.isRunning();
    if (wasRunning) {
      await engineManager.stopService();
    }
    await repository.updateState((state) => ({
      ...state,
      dryRun: parsed.data.dryRun,
    }));
    liveLogStore.append({
      level: 'info',
      source: 'service',
      message: `Modo simulación (dry-run) ${parsed.data.dryRun ? 'activado' : 'desactivado'}.`,
    });
    if (wasRunning) {
      await engineManager.startService();
    }
    await broadcastStateUpdate();
    return buildStateEnvelope();
  });

  // --- Accounts CRUD (up to 10; tokens NEVER returned in GET responses) ---

  app.get('/api/accounts', async () => {
    const envelope = await buildStateEnvelope();
    return { accounts: envelope.accounts, maxAccounts: MAX_ACCOUNTS };
  });

  app.post('/api/accounts', async (request, reply) => {
    const parsed = AccountUpsertBodySchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'Invalid account payload', details: parsed.error.message });
    }

    const { token, ...profile } = parsed.data;
    if (!(await assertAccountAccess(request, reply, profile.id))) return;
    const existing = repository.currentState.accounts;
    if (existing.some((a) => a.id === profile.id)) {
      return reply.code(409).send({ error: `Account "${profile.id}" already exists` });
    }
    if (existing.length >= MAX_ACCOUNTS) {
      return reply.code(400).send({ error: `Maximum of ${MAX_ACCOUNTS} accounts reached` });
    }

    await repository.upsertAccount(profile);
    if (token) {
      await repository.setAccountToken(profile.id, token);
    }
    await engineManager.syncWithState();
    await broadcastStateUpdate(request.user?.id);
    return reply.code(201).send({
      account: {
        ...profile,
        hasToken: await repository.hasAccountToken(profile.id),
      },
    });
  });

  app.put<{ Params: { id: string } }>('/api/accounts/:id', async (request, reply) => {
    if (!(await assertAccountAccess(request, reply, request.params.id))) return;
    const bodyObj =
      typeof request.body === 'object' && request.body !== null
        ? (request.body as Record<string, unknown>)
        : {};
    const parsed = AccountUpsertBodySchema.safeParse({
      ...bodyObj,
      id: request.params.id,
    });
    if (!parsed.success) {
      return reply.code(400).send({ error: 'Invalid account payload', details: parsed.error.message });
    }

    const { token, ...profile } = parsed.data;
    await repository.upsertAccount(profile);
    if (token) {
      await repository.setAccountToken(profile.id, token);
    }
    await engineManager.syncWithState();
    await broadcastStateUpdate(request.user?.id);
    const persisted = repository.currentState.accounts.find((a) => a.id === profile.id) ?? profile;
    return {
      account: {
        ...persisted,
        hasToken: await repository.hasAccountToken(profile.id),
      },
    };
  });

  app.patch<{ Params: { id: string } }>('/api/accounts/:id', async (request, reply) => {
    if (!(await assertAccountAccess(request, reply, request.params.id, { mustExist: true }))) return;
    const existing = repository.currentState.accounts.find((a) => a.id === request.params.id);
    const bodyObj =
      typeof request.body === 'object' && request.body !== null
        ? (request.body as Record<string, unknown>)
        : {};
    const parsed = AccountUpsertBodySchema.safeParse({
      ...(existing ?? {}),
      ...bodyObj,
      id: request.params.id,
    });
    if (!parsed.success) {
      return reply.code(400).send({ error: 'Invalid account patch payload', details: parsed.error.message });
    }

    const { token, ...profile } = parsed.data;
    await repository.upsertAccount(profile);
    if (token) {
      await repository.setAccountToken(profile.id, token);
    }
    await engineManager.syncWithState();
    await broadcastStateUpdate(request.user?.id);
    const persisted = repository.currentState.accounts.find((a) => a.id === profile.id) ?? profile;
    return {
      account: {
        ...persisted,
        hasToken: await repository.hasAccountToken(profile.id),
      },
    };
  });

  app.delete<{ Params: { id: string } }>('/api/accounts/:id', async (request, reply) => {
    if (!(await assertAccountAccess(request, reply, request.params.id, { mustExist: true }))) return;
    await repository.deleteAccount(request.params.id);
    const ownerId = request.user?.id ?? activeUserId;
    if (ownerId) {
      await userAuthStore.deleteUserAccountToken(ownerId, request.params.id);
    }
    await engineManager.syncWithState();
    await broadcastStateUpdate(ownerId);
    return { ok: true, id: request.params.id };
  });

  app.post<{ Params: { id: string } }>('/api/accounts/:id/token', async (request, reply) => {
    if (!(await assertAccountAccess(request, reply, request.params.id))) return;
    const parsed = TokenPayloadSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'Token must be a non-empty string' });
    }

    await repository.setAccountToken(request.params.id, parsed.data.token);
    liveLogStore.append({
      level: 'success',
      source: 'security',
      accountId: request.params.id,
      message: 'Token cifrado guardado en el almacén seguro.',
    });
    await broadcastStateUpdate(request.user?.id);
    return { ok: true, accountId: request.params.id, hasToken: true };
  });

  app.delete<{ Params: { id: string } }>('/api/accounts/:id/token', async (request, reply) => {
    if (!(await assertAccountAccess(request, reply, request.params.id))) return;
    const deleted = await repository.deleteAccountToken(request.params.id);
    const ownerId = request.user?.id ?? activeUserId;
    if (ownerId) {
      await userAuthStore.deleteUserAccountToken(ownerId, request.params.id);
    }
    liveLogStore.append({
      level: 'warn',
      source: 'security',
      accountId: request.params.id,
      message: deleted ? 'Token eliminado del almacén seguro.' : 'No había token guardado.',
    });
    await broadcastStateUpdate(ownerId);
    return { ok: true, accountId: request.params.id, deleted, hasToken: false };
  });

  app.post<{ Params: { id: string } }>(
    '/api/accounts/:id/resume-captcha',
    async (request, reply) => {
      if (!(await assertAccountAccess(request, reply, request.params.id, { mustExist: true }))) return;
      try {
        await engineManager.resumeAccountFromCaptcha(request.params.id);
        await broadcastStateUpdate(request.user?.id);
        return { ok: true, accountId: request.params.id, pausedByCaptcha: false };
      } catch (err) {
        return reply.code(404).send({
          error: err instanceof Error ? err.message : 'Account not found',
        });
      }
    },
  );

  app.put<{ Params: { id: string; commandId: string } }>(
    '/api/accounts/:id/overrides/:commandId',
    async (request, reply) => {
      if (!(await assertAccountAccess(request, reply, request.params.id, { mustExist: true }))) return;
      const parsed = AccountCommandOverrideSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply
          .code(400)
          .send({ error: 'Invalid command override', details: parsed.error.message });
      }

      try {
        const updated = await repository.updateState((state) => {
          const acc = state.accounts.find((a) => a.id === request.params.id);
          if (!acc) throw new Error(`Account "${request.params.id}" not found`);
          acc.commandOverrides[request.params.commandId] = parsed.data;
          return state;
        });
        await engineManager.syncWithState();
        await broadcastStateUpdate(request.user?.id);
        const account = updated.accounts.find((a) => a.id === request.params.id);
        return { ok: true, commandOverrides: account?.commandOverrides ?? {} };
      } catch (err) {
        return reply.code(404).send({ error: err instanceof Error ? err.message : 'Not found' });
      }
    },
  );

  app.delete<{ Params: { id: string; commandId: string } }>(
    '/api/accounts/:id/overrides/:commandId',
    async (request, reply) => {
      if (!(await assertAccountAccess(request, reply, request.params.id, { mustExist: true }))) return;
      try {
        const updated = await repository.updateState((state) => {
          const acc = state.accounts.find((a) => a.id === request.params.id);
          if (!acc) throw new Error(`Account "${request.params.id}" not found`);
          delete acc.commandOverrides[request.params.commandId];
          return state;
        });
        await engineManager.syncWithState();
        await broadcastStateUpdate(request.user?.id);
        const account = updated.accounts.find((a) => a.id === request.params.id);
        return { ok: true, commandOverrides: account?.commandOverrides ?? {} };
      } catch (err) {
        return reply.code(404).send({ error: err instanceof Error ? err.message : 'Not found' });
      }
    },
  );

  // --- Global Commands CRUD ---

  app.get('/api/commands', async () => {
    return {
      commands: repository.currentState.commands,
      registeredModules: commandRegistry.list().map((m) => ({
        id: m.id,
        name: m.name,
        defaultIntervalSec: m.defaultIntervalSec,
        chainKey: m.chainKey,
      })),
    };
  });

  app.post('/api/commands', async (request, reply) => {
    const parsed = BotCommandSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'Invalid command payload', details: parsed.error.message });
    }
    const existing = repository.currentState.commands;
    if (existing.some((c) => c.id === parsed.data.id)) {
      return reply.code(409).send({ error: `Command "${parsed.data.id}" already exists` });
    }

    const saved = await repository.updateState((state) => {
      state.commands.push(parsed.data);
      return state;
    });
    await engineManager.syncWithState();
    await broadcastStateUpdate();
    return reply.code(201).send({ command: parsed.data, commands: saved.commands });
  });

  app.put<{ Params: { id: string } }>('/api/commands/:id', async (request, reply) => {
    const bodyObj =
      typeof request.body === 'object' && request.body !== null
        ? (request.body as Record<string, unknown>)
        : {};
    const parsed = BotCommandSchema.safeParse({
      ...bodyObj,
      id: request.params.id,
    });
    if (!parsed.success) {
      return reply.code(400).send({ error: 'Invalid command payload', details: parsed.error.message });
    }

    const saved = await repository.updateState((state) => {
      const idx = state.commands.findIndex((c) => c.id === request.params.id);
      if (idx >= 0) {
        state.commands[idx] = parsed.data;
      } else {
        state.commands.push(parsed.data);
      }
      return state;
    });
    await engineManager.syncWithState();
    await broadcastStateUpdate();
    return { command: parsed.data, commands: saved.commands };
  });

  app.patch<{ Params: { id: string } }>('/api/commands/:id', async (request, reply) => {
    const existing = repository.currentState.commands.find((c) => c.id === request.params.id);
    const bodyObj =
      typeof request.body === 'object' && request.body !== null
        ? (request.body as Record<string, unknown>)
        : {};
    const parsed = BotCommandSchema.safeParse({
      ...(existing ?? {}),
      ...bodyObj,
      id: request.params.id,
    });
    if (!parsed.success) {
      return reply.code(400).send({ error: 'Invalid command patch payload', details: parsed.error.message });
    }

    const saved = await repository.updateState((state) => {
      const idx = state.commands.findIndex((c) => c.id === request.params.id);
      if (idx >= 0) {
        state.commands[idx] = parsed.data;
      } else {
        state.commands.push(parsed.data);
      }
      return state;
    });
    await engineManager.syncWithState();
    await broadcastStateUpdate();
    return { command: parsed.data, commands: saved.commands };
  });

  app.delete<{ Params: { id: string } }>('/api/commands/:id', async (request) => {
    const saved = await repository.updateState((state) => {
      state.commands = state.commands.filter((c) => c.id !== request.params.id);
      return state;
    });
    await engineManager.syncWithState();
    await broadcastStateUpdate();
    return { ok: true, id: request.params.id, commands: saved.commands };
  });

  app.get('/api/commands/defaults', async () => {
    return {
      commands: commandRegistry.createDefaultCommands(),
    };
  });

  app.post('/api/commands/toggle-bot', async (request, reply) => {
    const parsed = ToggleBotPayloadSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: 'Invalid toggle-bot payload',
        details: parsed.error.message,
      });
    }

    const normalizedTarget = normalizeBotTarget(parsed.data.botTarget);
    const targetLower = normalizedTarget.toLowerCase();
    const { enabled } = parsed.data;
    const affectedCommandIds: string[] = [];

    await repository.updateState((state) => {
      const matchedGlobalIds = new Set<string>();

      for (const cmd of state.commands) {
        const cmdTarget = inferBotTarget(cmd);
        cmd.botTarget = cmdTarget;
        if (cmdTarget.toLowerCase() === targetLower) {
          cmd.enabled = enabled;
          matchedGlobalIds.add(cmd.id);
          affectedCommandIds.push(cmd.id);
        }
      }

      for (const acc of state.accounts) {
        for (const customCmd of acc.customCommands) {
          const customTarget = inferBotTarget(customCmd);
          customCmd.botTarget = customTarget;
          if (customTarget.toLowerCase() === targetLower) {
            customCmd.enabled = enabled;
          }
        }

        for (const cmdId of matchedGlobalIds) {
          const override = acc.commandOverrides[cmdId];
          if (override && override.enabled !== undefined) {
            override.enabled = enabled;
          }
        }
      }

      return state;
    });

    await engineManager.recalculateBotTargetDueTimes(normalizedTarget);

    liveLogStore.append({
      level: enabled ? 'success' : 'warn',
      source: 'commands',
      message: `Interruptor Maestro ${normalizedTarget.toUpperCase()} ${
        enabled ? 'ACTIVADO' : 'DESACTIVADO'
      } (${affectedCommandIds.length} comandos afectados).`,
      metadata: {
        botTarget: normalizedTarget,
        enabled,
        affectedCommandIds,
      },
    });

    const scheduleSnapshot = scheduleStateStore.getSnapshot();
    for (const [client, wsUser] of wsClients.entries()) {
      if (request.user && wsUser.id !== request.user.id) continue;
      const scoped = filterScheduleForUser(wsUser, scheduleSnapshot);
      sendSocketJson(client, {
        type: 'schedule:update',
        schedule: scoped,
        nextRunTimestamps: scoped,
      });
    }
    await broadcastStateUpdate(request.user?.id);

    const envelope = await buildStateEnvelope();
    return {
      ok: true,
      botTarget: normalizedTarget,
      enabled,
      updatedCount: affectedCommandIds.length,
      affectedCommandIds,
      ...envelope,
    };
  });

  app.post<{ Params: { id: string } }>(
    '/api/accounts/:id/custom-commands',
    async (request, reply) => {
      if (!(await assertAccountAccess(request, reply, request.params.id, { mustExist: true }))) return;
      const parsed = BotCommandSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply
          .code(400)
          .send({ error: 'Invalid custom command', details: parsed.error.message });
      }
      try {
        const saved = await repository.updateState((state) => {
          const acc = state.accounts.find((a) => a.id === request.params.id);
          if (!acc) throw new Error(`Account "${request.params.id}" not found`);
          const idx = acc.customCommands.findIndex((c) => c.id === parsed.data.id);
          if (idx >= 0) {
            acc.customCommands[idx] = parsed.data;
          } else {
            acc.customCommands.push(parsed.data);
          }
          return state;
        });
        await engineManager.syncWithState();
        await broadcastStateUpdate(request.user?.id);
        const account = saved.accounts.find((a) => a.id === request.params.id);
        return reply.code(201).send({ customCommands: account?.customCommands ?? [] });
      } catch (err) {
        return reply.code(404).send({ error: err instanceof Error ? err.message : 'Not found' });
      }
    },
  );

  app.delete<{ Params: { id: string; commandId: string } }>(
    '/api/accounts/:id/custom-commands/:commandId',
    async (request, reply) => {
      if (!(await assertAccountAccess(request, reply, request.params.id, { mustExist: true }))) return;
      try {
        const saved = await repository.updateState((state) => {
          const acc = state.accounts.find((a) => a.id === request.params.id);
          if (!acc) throw new Error(`Account "${request.params.id}" not found`);
          acc.customCommands = acc.customCommands.filter(
            (c) => c.id !== request.params.commandId,
          );
          return state;
        });
        await engineManager.syncWithState();
        await broadcastStateUpdate(request.user?.id);
        const account = saved.accounts.find((a) => a.id === request.params.id);
        return { ok: true, customCommands: account?.customCommands ?? [] };
      } catch (err) {
        return reply.code(404).send({ error: err instanceof Error ? err.message : 'Not found' });
      }
    },
  );

  app.put('/api/config/settings', async (request, reply) => {
    const parsed = GlobalSettingsSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply
        .code(400)
        .send({ error: 'Invalid GlobalSettings', details: parsed.error.message });
    }
    const saved = await repository.updateState((state) => ({ ...state, settings: parsed.data }));
    await engineManager.syncWithState();
    await broadcastStateUpdate();
    return { settings: saved.settings };
  });

  app.patch('/api/config/settings', async (request, reply) => {
    const bodyObj =
      typeof request.body === 'object' && request.body !== null
        ? (request.body as Record<string, unknown>)
        : {};
    const parsed = GlobalSettingsSchema.safeParse({
      ...repository.currentState.settings,
      ...bodyObj,
    });
    if (!parsed.success) {
      return reply
        .code(400)
        .send({ error: 'Invalid GlobalSettings patch', details: parsed.error.message });
    }
    const saved = await repository.updateState((state) => ({ ...state, settings: parsed.data }));
    await engineManager.syncWithState();
    await broadcastStateUpdate();
    return { settings: saved.settings };
  });

  // --- Feature Configs (Golem, AutoRepair, ExtraLife) ---

  app.put('/api/config/golem', async (request, reply) => {
    const parsed = GolemConfigSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'Invalid GolemConfig', details: parsed.error.message });
    }
    const saved = await repository.updateState((state) => ({ ...state, golem: parsed.data }));
    await broadcastStateUpdate();
    return { golem: saved.golem };
  });

  app.put('/api/config/auto-repair', async (request, reply) => {
    const parsed = AutoRepairConfigSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply
        .code(400)
        .send({ error: 'Invalid AutoRepairConfig', details: parsed.error.message });
    }
    const saved = await repository.updateState((state) => ({ ...state, autoRepair: parsed.data }));
    await broadcastStateUpdate();
    return { autoRepair: saved.autoRepair };
  });

  app.put('/api/config/extra-life', async (request, reply) => {
    const parsed = ExtraLifeConfigSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply
        .code(400)
        .send({ error: 'Invalid ExtraLifeConfig', details: parsed.error.message });
    }
    const saved = await repository.updateState((state) => ({ ...state, extraLife: parsed.data }));
    await broadcastStateUpdate();
    return { extraLife: saved.extraLife };
  });

  app.put('/api/config/casino', async (request, reply) => {
    const parsed = CasinoConfigSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply
        .code(400)
        .send({ error: 'Invalid CasinoConfig', details: parsed.error.message });
    }
    const saved = await repository.updateState((state) => ({ ...state, casino: parsed.data }));
    await broadcastStateUpdate();
    return { casino: saved.casino };
  });

  app.get('/api/casino/stats', async () => {
    return { casinoStats: engineManager.casinoStatsStore.getSummary() };
  });

  app.post('/api/casino/stats/reset', async () => {
    const summary = engineManager.casinoStatsStore.reset();
    return { casinoStats: summary };
  });

  app.put('/api/config/sotano-economy', async (request, reply) => {
    const parsed = SotanoEconomyConfigSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply
        .code(400)
        .send({ error: 'Invalid SotanoEconomyConfig', details: parsed.error.message });
    }
    const saved = await repository.updateState((state) => ({
      ...state,
      sotanoEconomy: parsed.data,
    }));
    await broadcastStateUpdate();
    return { sotanoEconomy: saved.sotanoEconomy };
  });

  app.get('/api/sotano-economy/balances', async (request) => {
    const balances = engineManager.sotanoBalanceStore.getAll();
    return {
      sotanoBalances: request.user ? filterBalancesForUser(request.user, balances) : balances,
    };
  });

  app.post<{ Params: { id: string } }>(
    '/api/accounts/:id/sotano-bal',
    async (request, reply) => {
      if (!(await assertAccountAccess(request, reply, request.params.id, { mustExist: true }))) return;
      try {
        const balance = await engineManager.triggerManualSotanoBal(request.params.id);
        return { ok: true, accountId: request.params.id, balance };
      } catch (err) {
        return reply.code(400).send({
          error: err instanceof Error ? err.message : 'Failed to execute *bal',
        });
      }
    },
  );

  app.post<{ Params: { accountId: string; commandId: string } }>(
    '/api/accounts/:accountId/commands/:commandId/run-now',
    async (request, reply) => {
      if (!(await assertAccountAccess(request, reply, request.params.accountId, { mustExist: true }))) return;
      const parsedBody = RunNowPayloadSchema.safeParse(request.body ?? {});
      if (!parsedBody.success) {
        return reply.code(400).send({
          error: 'Invalid run-now payload',
          details: parsedBody.error.message,
        });
      }

      try {
        const result = await engineManager.runAccountCommandNow(
          request.params.accountId,
          request.params.commandId,
          parsedBody.data?.commandTextOverride,
        );
        const ok = result.status === 'ok' || result.status === 'cooldown';
        return reply.code(ok ? 200 : 400).send({
          ok,
          accountId: request.params.accountId,
          commandId: request.params.commandId,
          result,
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Execution error';
        const statusCode = /not found/i.test(message) ? 404 : 400;
        return reply.code(statusCode).send({ ok: false, error: message });
      }
    },
  );

  // --- Logs, Schedule, Diagnostics / Terminal 3 & Backup ---

  app.get('/api/logs', async (request) => {
    const allLogs = liveLogStore.getLogs();
    return { logs: request.user ? filterLogsForUser(request.user, allLogs) : allLogs };
  });

  app.delete('/api/logs', async () => {
    liveLogStore.clear();
    return { ok: true };
  });

  app.get('/api/schedule', async (request) => {
    const snap = scheduleStateStore.getSnapshot();
    return {
      nextRunTimestampByAccountAndCommand: request.user
        ? filterScheduleForUser(request.user, snap)
        : snap,
    };
  });

  app.get('/api/diagnostics', async (request) => {
    const allIncidents = diagnosticEngine.getIncidents();
    const incidents = request.user ? filterIncidentsForUser(request.user, allIncidents) : allIncidents;
    return {
      incidents,
      markdown: diagnosticEngine.generateMarkdownReport(),
      terminal3: diagnosticEngine.generateTerminal3Report(),
    };
  });

  app.get('/api/diagnostics/terminal3', async () => {
    return {
      terminal3: diagnosticEngine.generateTerminal3Report(),
    };
  });

  app.delete('/api/diagnostics', async () => {
    diagnosticEngine.clear();
    return { ok: true };
  });

  // --- Presets by Base62 Short Code (strictly without Discord tokens) ---

  app.post('/api/presets/share', async (request, reply) => {
    const parsed = PresetSharePayloadSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({
        error: 'Invalid preset share payload',
        details: parsed.error.message,
      });
    }

    const currentUser = activeUserId ? userAuthStore.getUserById(activeUserId) : null;
    const preset = await presetStore.sharePreset(repository.currentState, {
      name: parsed.data?.name,
      createdByUserId: currentUser?.id,
      createdByUsername: currentUser?.username,
    });
    await mongoPersistence.persistPreset(preset);

    liveLogStore.append({
      level: 'success',
      source: 'presets',
      message: `Configuración compartida con código corto "${preset.code}" (sin tokens).`,
      metadata: { code: preset.code, createdBy: currentUser?.username ?? 'local' },
    });

    return reply.code(201).send({
      ok: true,
      code: preset.code,
      preset: {
        code: preset.code,
        name: preset.name,
        createdAt: preset.createdAt,
        createdByUsername: preset.createdByUsername,
        includesSecrets: false,
        commandCount: preset.config.commands.length,
      },
    });
  });

  app.get<{ Params: { code: string } }>('/api/presets/:code', async (request, reply) => {
    let preset = mongoPersistence.isActive()
      ? await mongoPersistence.findPresetByCode(request.params.code)
      : presetStore.getPreset(request.params.code);
    if (!preset && mongoPersistence.isActive()) {
      preset = presetStore.getPreset(request.params.code);
    }
    if (preset) {
      presetStore.upsertPresetRecord(preset);
    }
    if (!preset) {
      return reply.code(404).send({ error: `Preset "${request.params.code}" no encontrado` });
    }
    return {
      ok: true,
      preset: {
        code: preset.code,
        name: preset.name,
        createdAt: preset.createdAt,
        createdByUsername: preset.createdByUsername,
        includesSecrets: false,
        commandCount: preset.config.commands.length,
      },
    };
  });

  app.post('/api/presets/import', async (request, reply) => {
    const parsed = PresetImportPayloadSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: 'Código de preset inválido',
        details: parsed.error.message,
      });
    }

    let preset = mongoPersistence.isActive()
      ? await mongoPersistence.findPresetByCode(parsed.data.code)
      : presetStore.getPreset(parsed.data.code);
    if (!preset && mongoPersistence.isActive()) {
      preset = presetStore.getPreset(parsed.data.code);
    }
    if (preset) {
      presetStore.upsertPresetRecord(preset);
    }
    if (!preset) {
      return reply.code(404).send({
        error: `No se encontró ningún preset con el código "${parsed.data.code}"`,
      });
    }

    const nextState = applyPresetConfigToState(repository.currentState, preset.config);
    await repository.saveState(nextState);
    await persistActiveUserState();
    await engineManager.syncWithState({ forceAll: true });

    liveLogStore.append({
      level: 'success',
      source: 'presets',
      message: `Preset "${preset.code}" aplicado al perfil actual y temporizadores recalculados.`,
      metadata: { code: preset.code, commandCount: preset.config.commands.length },
    });

    const scheduleSnapshot = scheduleStateStore.getSnapshot();
    for (const [client, wsUser] of wsClients.entries()) {
      if (request.user && wsUser.id !== request.user.id) continue;
      const scoped = filterScheduleForUser(wsUser, scheduleSnapshot);
      sendSocketJson(client, {
        type: 'schedule:update',
        schedule: scoped,
        nextRunTimestamps: scoped,
      });
    }
    await broadcastStateUpdate(request.user?.id);

    const envelope = await buildStateEnvelope();
    return {
      ok: true,
      code: preset.code,
      preset: {
        code: preset.code,
        name: preset.name,
        createdAt: preset.createdAt,
        createdByUsername: preset.createdByUsername,
        includesSecrets: false,
      },
      ...envelope,
    };
  });

  // --- Editable Minigames / Trivia DB (BUILTIN_MINIGAMES + MongoDB Atlas `MinigameEntry`) & Live Learning ---

  interface CombinedMinigameItem {
    category: MinigameType;
    question: string;
    answer: string;
    source: 'builtin' | 'manual' | 'gemini' | 'auto-learned';
  }

  async function readCombinedMinigames(): Promise<{
    dictionary: MinigameDictionary;
    items: CombinedMinigameItem[];
  }> {
    const dictionary: MinigameDictionary = {
      trivia: {},
      emoji: {},
      pelicula: {},
      anime: {},
    };
    const byNormKey = new Map<string, CombinedMinigameItem>();

    // 1. Seed response with BUILTIN_MINIGAMES marked `source: "builtin"`
    for (const category of MINIGAME_TYPES) {
      for (const [question, answer] of Object.entries(BUILTIN_MINIGAMES[category] ?? {})) {
        const cleanQ = question.trim();
        const cleanA = answer.trim();
        if (!cleanQ || !cleanA) continue;
        const normKey = `${category}::${normalizeMinigameKey(category, cleanQ) || cleanQ.toLowerCase()}`;
        byNormKey.set(normKey, {
          category,
          question: cleanQ,
          answer: cleanA,
          source: 'builtin',
        });
      }
    }

    // 2. Overlay entries from MongoDB (when active) or local dictionary store
    if (mongoPersistence.isActive()) {
      const dbRecords = await mongoPersistence.getAllMinigameEntryRecords();
      for (const rec of dbRecords) {
        const normKey = `${rec.category}::${rec.normalizedQuestion}`;
        const existing = byNormKey.get(normKey);
        if (!existing) {
          byNormKey.set(normKey, {
            category: rec.category,
            question: rec.question,
            answer: rec.answer,
            source: rec.source,
          });
        } else if (existing.answer !== rec.answer) {
          // Preserve customized answer from MongoDB while keeping normalized key deduplicated
          byNormKey.set(normKey, {
            category: rec.category,
            question: rec.question,
            answer: rec.answer,
            source: rec.source,
          });
        }
      }
    } else {
      const localAll = minigameDictionaryStore.getAll();
      for (const category of MINIGAME_TYPES) {
        for (const [question, answer] of Object.entries(localAll[category] ?? {})) {
          const cleanQ = question.trim();
          const cleanA = answer.trim();
          if (!cleanQ || !cleanA) continue;
          const normKey = `${category}::${normalizeMinigameKey(category, cleanQ) || cleanQ.toLowerCase()}`;
          const existing = byNormKey.get(normKey);
          if (!existing || existing.answer !== cleanA) {
            byNormKey.set(normKey, {
              category,
              question: cleanQ,
              answer: cleanA,
              source: 'manual',
            });
          }
        }
      }
    }

    const items = Array.from(byNormKey.values());
    for (const item of items) {
      dictionary[item.category][item.question] = item.answer;
    }

    if (mongoPersistence.isActive()) {
      minigameDictionaryStore.hydrateFromEntries(items);
    }

    return { dictionary, items };
  }

  async function readFreshMinigameDictionary(): Promise<MinigameDictionary> {
    const { dictionary } = await readCombinedMinigames();
    return dictionary;
  }

  app.get('/api/minigames', async () => {
    const { dictionary, items } = await readCombinedMinigames();
    const counts: Record<MinigameType, number> = {
      trivia: Object.keys(dictionary.trivia).length,
      emoji: Object.keys(dictionary.emoji).length,
      pelicula: Object.keys(dictionary.pelicula).length,
      anime: Object.keys(dictionary.anime).length,
    };
    const totalCount = counts.trivia + counts.emoji + counts.pelicula + counts.anime;
    return {
      dictionary,
      entries: items,
      counts,
      totalCount,
      source: mongoPersistence.isActive() ? 'mongodb' : 'local',
    };
  });

  app.get('/api/minigames/dictionary', async () => {
    const { dictionary, items } = await readCombinedMinigames();
    return {
      dictionary,
      entries: items,
      filePath: mongoPersistence.isActive() ? 'mongodb:minigame_entries' : minigameDictionaryStore.filePath,
      source: mongoPersistence.isActive() ? 'mongodb' : 'local',
    };
  });

  app.post('/api/minigames/dictionary', async (request, reply) => {
    const parsed = MinigameDictionaryUpsertSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: 'Par pregunta/respuesta inválido',
        details: parsed.error.message,
      });
    }
    await mongoPersistence.persistMinigameEntry(
      parsed.data.type as MinigameType,
      parsed.data.question,
      parsed.data.answer,
      parsed.data.previousQuestion,
      'manual',
    );
    const updated = await minigameDictionaryStore.upsertEntry(
      parsed.data.type as MinigameType,
      parsed.data.question,
      parsed.data.answer,
      parsed.data.previousQuestion,
    );
    const freshDictionary = mongoPersistence.isActive()
      ? await readFreshMinigameDictionary()
      : updated;
    liveLogStore.append({
      level: 'success',
      source: 'minigames',
      message: `Diccionario (${parsed.data.type}) actualizado: "${parsed.data.question.slice(0, 60)}" -> "${parsed.data.answer}".`,
    });
    return reply.code(201).send({ ok: true, dictionary: freshDictionary });
  });

  const handleBulkMinigamesImport = async (
    request: FastifyRequest,
    reply: import('fastify').FastifyReply,
  ) => {
    const parsed = MinigameBulkImportSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: 'Lote de minijuegos inválido',
        details: parsed.error.message,
      });
    }

    const batch: Array<{ category: MinigameType; question: string; answer: string }> = [];
    if ('entries' in parsed.data) {
      for (const item of parsed.data.entries) {
        batch.push({
          category: item.category,
          question: item.question.trim(),
          answer: item.answer.trim(),
        });
      }
    } else {
      for (const category of MINIGAME_TYPES) {
        const section = parsed.data[category];
        if (!section) continue;
        for (const [question, answer] of Object.entries(section)) {
          const cleanQ = question.trim();
          const cleanA = answer.trim();
          if (cleanQ && cleanA) {
            batch.push({ category, question: cleanQ, answer: cleanA });
          }
        }
      }
    }

    if (batch.length === 0) {
      return reply.code(400).send({ error: 'El lote no contiene entradas válidas' });
    }

    if (mongoPersistence.isActive()) {
      await mongoPersistence.bulkPersistMinigameEntries(batch, 'manual');
    }
    for (const item of batch) {
      await minigameDictionaryStore.upsertEntry(item.category, item.question, item.answer);
    }

    const freshDictionary = await readFreshMinigameDictionary();
    liveLogStore.append({
      level: 'success',
      source: 'minigames',
      message: `Importación masiva completada: ${batch.length} entrada(s) guardadas en MinigameEntry.`,
    });
    return reply.code(201).send({
      ok: true,
      importedCount: batch.length,
      dictionary: freshDictionary,
    });
  };

  app.post('/api/minigames/bulk', handleBulkMinigamesImport);
  app.post('/api/minigames/import', handleBulkMinigamesImport);

  app.delete('/api/minigames/dictionary', async (request, reply) => {
    const parsed = MinigameDictionaryDeleteSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: 'Solicitud inválida para eliminar entrada del diccionario',
        details: parsed.error.message,
      });
    }
    await mongoPersistence.deleteMinigameEntry(
      parsed.data.type as MinigameType,
      parsed.data.question,
    );
    const updated = await minigameDictionaryStore.deleteEntry(
      parsed.data.type as MinigameType,
      parsed.data.question,
    );
    const freshDictionary = mongoPersistence.isActive()
      ? await readFreshMinigameDictionary()
      : updated;
    return { ok: true, dictionary: freshDictionary };
  });

  app.get('/api/minigames/pending', async (request) => {
    const allPending = engineManager.minigameResponder.getPendingUnknownQuestions();
    return {
      pending: request.user ? filterPendingQuestionsForUser(request.user, allPending) : allPending,
    };
  });

  app.post('/api/minigames/learn-and-reply', async (request, reply) => {
    const parsed = MinigameLearnAndReplySchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: 'Datos inválidos para aprender y responder',
        details: parsed.error.message,
      });
    }

    const { id, category, questionText, answer, accountId, channelId, messageId } = parsed.data;
    if (!(await assertAccountAccess(request, reply, accountId))) return;

    try {
      const sentMessage = await engineManager.sendAccountMessage(accountId, answer, channelId);
      await mongoPersistence.persistMinigameEntry(category, questionText, answer, undefined, 'manual');
      const updatedDict = await minigameDictionaryStore.upsertEntry(
        category,
        questionText,
        answer,
      );
      const freshDictionary = mongoPersistence.isActive()
        ? await readFreshMinigameDictionary()
        : updatedDict;
      engineManager.minigameResponder.resolvePendingQuestion({
        id,
        category,
        questionText,
        messageId,
      });

      liveLogStore.append({
        level: 'success',
        source: 'minigames',
        accountId,
        message: `[Aprendizaje:${category}] Enviado "${answer}" y guardado "${questionText.slice(0, 60)}" en ${
          mongoPersistence.isActive() ? 'MongoDB Atlas' : 'minigames-db.json'
        }.`,
        metadata: { category, questionText, answer, channelId },
      });

      for (const [client, wsUser] of wsClients.entries()) {
        if (wsUser.role === 'admin' || getOwnedAccountIdsForUser(wsUser.id).has(accountId)) {
          sendSocketJson(client, {
            type: 'minigame:question_learned',
            id: id ?? null,
            category,
            questionText,
            answer,
            messageId: messageId ?? null,
          });
        }
      }

      return {
        ok: true,
        category,
        questionText,
        answer,
        dryRun: repository.currentState.dryRun,
        sentMessage,
        entries: freshDictionary[category],
        dictionary: freshDictionary,
      };
    } catch (err) {
      return reply.code(400).send({
        error: err instanceof Error ? err.message : 'Error enviando respuesta de aprendizaje',
      });
    }
  });

  app.get<{ Params: { category: string } }>('/api/minigames/:category', async (request, reply) => {
    const parsedCat = MinigameTypeSchema.safeParse(request.params.category);
    if (!parsedCat.success) {
      return reply.code(400).send({
        error: 'Categoría inválida. Usa: trivia, emoji, pelicula o anime.',
      });
    }
    const { dictionary, items } = await readCombinedMinigames();
    const entries = dictionary[parsedCat.data];
    return {
      category: parsedCat.data,
      entries,
      items: items.filter((i) => i.category === parsedCat.data),
      count: Object.keys(entries).length,
      source: mongoPersistence.isActive() ? 'mongodb' : 'local',
    };
  });

  app.post<{ Params: { category: string } }>('/api/minigames/:category', async (request, reply) => {
    const parsedCat = MinigameTypeSchema.safeParse(request.params.category);
    if (!parsedCat.success) {
      return reply.code(400).send({
        error: 'Categoría inválida. Usa: trivia, emoji, pelicula o anime.',
      });
    }

    // Support both single entry `{ question, answer }` and bulk `{ entries: [...] | Record<string, string> }`
    const parsedBulk = MinigameCategoryBulkSchema.safeParse(request.body);
    if (parsedBulk.success) {
      const batch = Array.isArray(parsedBulk.data.entries)
        ? parsedBulk.data.entries.map((item) => ({
            category: parsedCat.data,
            question: item.question.trim(),
            answer: item.answer.trim(),
          }))
        : Object.entries(parsedBulk.data.entries)
            .map(([question, answer]) => ({
              category: parsedCat.data,
              question: question.trim(),
              answer: answer.trim(),
            }))
            .filter((item) => item.question.length > 0 && item.answer.length > 0);

      if (batch.length === 0) {
        return reply.code(400).send({ error: 'El lote de preguntas está vacío' });
      }
      if (mongoPersistence.isActive()) {
        await mongoPersistence.bulkPersistMinigameEntries(batch, 'manual');
      }
      for (const item of batch) {
        await minigameDictionaryStore.upsertEntry(item.category, item.question, item.answer);
      }
      const freshDictionary = await readFreshMinigameDictionary();
      return reply.code(201).send({
        ok: true,
        category: parsedCat.data,
        importedCount: batch.length,
        entries: freshDictionary[parsedCat.data],
        dictionary: freshDictionary,
      });
    }

    const parsedBody = MinigameCategoryUpsertSchema.safeParse(request.body);
    if (!parsedBody.success) {
      return reply.code(400).send({
        error: 'Pregunta y respuesta inválidas',
        details: parsedBody.error.message,
      });
    }
    await mongoPersistence.persistMinigameEntry(
      parsedCat.data,
      parsedBody.data.question,
      parsedBody.data.answer,
      parsedBody.data.previousQuestion,
      'manual',
    );
    const updated = await minigameDictionaryStore.upsertEntry(
      parsedCat.data,
      parsedBody.data.question,
      parsedBody.data.answer,
      parsedBody.data.previousQuestion,
    );
    const freshDictionary = mongoPersistence.isActive()
      ? await readFreshMinigameDictionary()
      : updated;
    return reply.code(201).send({
      ok: true,
      category: parsedCat.data,
      entries: freshDictionary[parsedCat.data],
      dictionary: freshDictionary,
    });
  });

  app.delete<{ Params: { category: string } }>(
    '/api/minigames/:category',
    async (request, reply) => {
      const parsedCat = MinigameTypeSchema.safeParse(request.params.category);
      if (!parsedCat.success) {
        return reply.code(400).send({
          error: 'Categoría inválida. Usa: trivia, emoji, pelicula o anime.',
        });
      }
      const parsedBody = MinigameCategoryDeleteSchema.safeParse(request.body);
      if (!parsedBody.success) {
        return reply.code(400).send({
          error: 'Debes indicar la pregunta a eliminar',
          details: parsedBody.error.message,
        });
      }
      await mongoPersistence.deleteMinigameEntry(parsedCat.data, parsedBody.data.question);
      const updated = await minigameDictionaryStore.deleteEntry(
        parsedCat.data,
        parsedBody.data.question,
      );
      const freshDictionary = mongoPersistence.isActive()
        ? await readFreshMinigameDictionary()
        : updated;
      return {
        ok: true,
        category: parsedCat.data,
        entries: freshDictionary[parsedCat.data],
        dictionary: freshDictionary,
      };
    },
  );

  // --- Admin Monitoring, Role Management & Global Minigames Endpoints (strictly role === "admin") ---

  async function loadAdminUsersSummary() {
    const engineStatuses = engineManager.getAccountStatuses();
    const statusByAccountId = new Map(engineStatuses.map((s) => [s.accountId, s]));

    if (mongoPersistence.isActive()) {
      const dbUsers = await mongoPersistence.listAllUsersWithAccounts(
        commandRegistry.createDefaultCommands(),
      );
      for (const u of dbUsers) {
        userAuthStore.upsertUserRecord(u);
      }
    }

    return userAuthStore.listUsersForAdmin().map((u) => ({
      id: u.id,
      username: u.username,
      email: u.email,
      role: u.role,
      createdAt: u.createdAt,
      lastActivityAt: u.lastActivityAt,
      totalDiscordAccounts: u.totalDiscordAccounts,
      activeDiscordAccounts: u.activeDiscordAccounts,
      gatewayStates: u.accounts.map((acc) => {
        const live = statusByAccountId.get(acc.id);
        return {
          accountId: acc.id,
          alias: acc.alias,
          enabled: acc.enabled,
          pausedByCaptcha: live?.pausedByCaptcha ?? acc.pausedByCaptcha,
          running: live?.running ?? false,
          connectionState: live?.connectionState ?? 'IDLE',
        };
      }),
    }));
  }

  async function buildAdminOverview() {
    const generatedAt = new Date().toISOString();
    const state = repository.currentState;
    const users = await loadAdminUsersSummary();

    const commandAudit: Array<{
      accountId: string;
      accountAlias: string;
      commandId: string;
      commandName: string;
      commandText: string;
      botTarget: string;
      enabled: boolean;
      intervalSec: number;
      lastExecutedAt: number | null;
      nextRunAt: number | null;
      successCount: number;
      failureCount: number;
      buttonsConfirmedCount: number;
      lastStatus: string | null;
      lastReason: string | null;
    }> = [];

    for (const acc of state.accounts) {
      const effectiveCommands = [...state.commands, ...acc.customCommands];
      for (const cmd of effectiveCommands) {
        const resolved = resolveAccountCommand(acc, cmd);
        const audit = scheduleStateStore.getAuditEntry(acc.id, cmd.id);
        const nextRunAt = scheduleStateStore.getNextRun(acc.id, cmd.id) ?? audit?.nextRunAt ?? null;
        if (!resolved.enabled && !audit) continue;
        commandAudit.push({
          accountId: acc.id,
          accountAlias: acc.alias,
          commandId: cmd.id,
          commandName: cmd.name,
          commandText: resolved.commandText,
          botTarget: inferBotTarget(cmd),
          enabled: resolved.enabled,
          intervalSec: resolved.intervalSec,
          lastExecutedAt: audit?.lastExecutedAt ?? null,
          nextRunAt,
          successCount: audit?.successCount ?? 0,
          failureCount: audit?.failureCount ?? 0,
          buttonsConfirmedCount: audit?.buttonsConfirmedCount ?? 0,
          lastStatus: audit?.lastStatus ?? null,
          lastReason: audit?.lastReason ?? null,
        });
      }
    }

    const totalSuccess = commandAudit.reduce((sum, item) => sum + item.successCount, 0);
    const totalFailures = commandAudit.reduce((sum, item) => sum + item.failureCount, 0);
    const totalButtonsConfirmed = commandAudit.reduce(
      (sum, item) => sum + item.buttonsConfirmedCount,
      0,
    );

    const recentActivity = liveLogStore.getLogs(25).map((log) => ({
      id: log.id,
      timestamp: log.timestamp,
      level: log.level,
      source: log.source,
      accountId: log.accountId,
      message: log.message,
    }));

    return {
      generatedAt,
      serviceRunning: engineManager.isRunning(),
      dryRun: state.dryRun,
      users,
      commandAudit,
      recentActivity,
      metrics: {
        totalUsers: users.length,
        totalDiscordAccounts: users.reduce((sum, u) => sum + u.totalDiscordAccounts, 0),
        activeDiscordAccounts: users.reduce((sum, u) => sum + u.activeDiscordAccounts, 0),
        connectedGatewayAccounts: users.reduce(
          (sum, u) =>
            sum + u.gatewayStates.filter((g) => g.connectionState === 'CONNECTED').length,
          0,
        ),
        totalCommandsTracked: commandAudit.length,
        totalCommandsExecuted: totalSuccess + totalFailures,
        totalSuccess,
        totalFailures,
        totalButtonsConfirmed,
        diagnosticIncidents: diagnosticEngine.size,
      },
    };
  }

  function buildAdminMarkdownReport(
    overview: Awaited<ReturnType<typeof buildAdminOverview>>,
  ): string {
    const lines: string[] = [
      '# Farmea — Reporte Operativo de Administrador',
      '',
      `- Generado: ${overview.generatedAt}`,
      `- Servicio: ${overview.serviceRunning ? 'EN EJECUCIÓN' : 'DETENIDO'} (dryRun=${overview.dryRun})`,
      `- Usuarios registrados: ${overview.metrics.totalUsers} | Cuentas Discord activas: ${overview.metrics.activeDiscordAccounts}/${overview.metrics.totalDiscordAccounts}`,
      `- Ejecuciones totales: ${overview.metrics.totalCommandsExecuted} (Éxitos: ${overview.metrics.totalSuccess}, Fallos: ${overview.metrics.totalFailures})`,
      `- Botones confirmados: ${overview.metrics.totalButtonsConfirmed} | Incidentes Terminal 3: ${overview.metrics.diagnosticIncidents}`,
      '',
      '## Usuarios y Cuentas Discord (sin tokens)',
      '| Usuario | Rol | Cuentas Activas | Última actividad |',
      '| --- | --- | ---: | --- |',
    ];

    for (const u of overview.users) {
      lines.push(
        `| ${u.username} | \`${u.role}\` | ${u.activeDiscordAccounts}/${u.totalDiscordAccounts} | ${u.lastActivityAt} |`,
      );
    }

    lines.push(
      '',
      '## Auditoría de Comandos',
      '| Cuenta | Comando | Bot | Intervalo | Última ejecución | Próxima ejecución | Éxitos/Fallos | Botones OK |',
      '| --- | --- | --- | ---: | --- | --- | ---: | ---: |',
    );

    for (const row of overview.commandAudit) {
      const lastExec = row.lastExecutedAt ? new Date(row.lastExecutedAt).toISOString() : '—';
      const nextExec = row.nextRunAt ? new Date(row.nextRunAt).toISOString() : '—';
      lines.push(
        `| ${row.accountAlias} | \`${row.commandText}\` (${row.commandId}) | ${row.botTarget} | ${row.intervalSec}s | ${lastExec} | ${nextExec} | ${row.successCount}/${row.failureCount} | ${row.buttonsConfirmedCount} |`,
      );
    }

    return lines.join('\n');
  }

  app.get('/api/admin/users', { preHandler: requireAdmin }, async () => {
    const users = await loadAdminUsersSummary();
    return {
      users,
      totalUsers: users.length,
      totalActiveAccounts: users.reduce((sum, u) => sum + u.activeDiscordAccounts, 0),
    };
  });

  app.patch<{ Params: { id: string } }>(
    '/api/admin/users/:id/role',
    { preHandler: requireAdmin },
    async (request, reply) => {
      const parsed = AdminUpdateRoleSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({
          error: 'Rol inválido. Usa "admin" o "user".',
          details: parsed.error.message,
        });
      }

      const targetId = request.params.id;
      const newRole = parsed.data.role;
      const requester = request.user!;

      if (targetId === requester.id && newRole !== 'admin') {
        return reply.code(400).send({
          error: 'No puedes quitarte tus propios permisos de administrador.',
        });
      }

      const allUsers = await loadAdminUsersSummary();
      const targetUser = allUsers.find((u) => u.id === targetId);
      if (!targetUser) {
        return reply.code(404).send({
          error: `Usuario "${targetId}" no encontrado.`,
        });
      }

      if (newRole !== 'admin') {
        if (userAuthStore.isConfiguredAdmin(targetUser.username)) {
          return reply.code(400).send({
            error: 'No se puede degradar al administrador principal configurado en el sistema.',
          });
        }
        const adminCount = allUsers.filter((u) => u.role === 'admin').length;
        if (targetUser.role === 'admin' && adminCount <= 1) {
          return reply.code(400).send({
            error: 'No se puede quitar el rol al único administrador activo del sistema.',
          });
        }
      }

      if (mongoPersistence.isActive()) {
        await mongoPersistence.updateUserRole(targetId, newRole);
      }
      const updatedUser = await userAuthStore.updateUserRole(targetId, newRole);

      liveLogStore.append({
        level: 'info',
        source: 'admin',
        message: `Admin "${requester.username}" cambió el rol de "${updatedUser.username}" a "${newRole}".`,
        metadata: { actorUserId: requester.id, targetUserId: targetId, role: newRole },
      });

      return {
        ok: true,
        user: updatedUser,
      };
    },
  );

  app.get('/api/admin/overview', { preHandler: requireAdmin }, async () => {
    return buildAdminOverview();
  });

  app.get('/api/admin/report', { preHandler: requireAdmin }, async () => {
    const overview = await buildAdminOverview();
    return {
      generatedAt: overview.generatedAt,
      json: overview,
      markdown: buildAdminMarkdownReport(overview),
    };
  });

  app.get('/api/admin/minigames', { preHandler: requireAdmin }, async () => {
    const dictionary = await readFreshMinigameDictionary();
    const counts: Record<MinigameType, number> = {
      trivia: Object.keys(dictionary.trivia).length,
      emoji: Object.keys(dictionary.emoji).length,
      pelicula: Object.keys(dictionary.pelicula).length,
      anime: Object.keys(dictionary.anime).length,
    };
    return {
      dictionary,
      counts,
      totalCount: counts.trivia + counts.emoji + counts.pelicula + counts.anime,
      source: mongoPersistence.isActive() ? 'mongodb' : 'local',
    };
  });

  app.post('/api/admin/minigames', { preHandler: requireAdmin }, async (request, reply) => {
    const parsed = MinigameDictionaryUpsertSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: 'Par pregunta/respuesta inválido',
        details: parsed.error.message,
      });
    }
    await mongoPersistence.persistMinigameEntry(
      parsed.data.type as MinigameType,
      parsed.data.question,
      parsed.data.answer,
      parsed.data.previousQuestion,
      'manual',
    );
    await minigameDictionaryStore.upsertEntry(
      parsed.data.type as MinigameType,
      parsed.data.question,
      parsed.data.answer,
      parsed.data.previousQuestion,
    );
    const dictionary = await readFreshMinigameDictionary();
    return reply.code(201).send({ ok: true, dictionary });
  });

  app.delete('/api/admin/minigames', { preHandler: requireAdmin }, async (request, reply) => {
    const parsed = MinigameDictionaryDeleteSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: 'Solicitud inválida para eliminar entrada del diccionario',
        details: parsed.error.message,
      });
    }
    await mongoPersistence.deleteMinigameEntry(
      parsed.data.type as MinigameType,
      parsed.data.question,
    );
    await minigameDictionaryStore.deleteEntry(
      parsed.data.type as MinigameType,
      parsed.data.question,
    );
    const dictionary = await readFreshMinigameDictionary();
    return { ok: true, dictionary };
  });

  // --- Backup export / import ---

  app.get('/api/backup/export', async () => {
    return repository.exportBackup();
  });

  app.post('/api/backup/import', async (request, reply) => {
    try {
      const imported = await repository.importBackup(request.body);
      await engineManager.syncWithState();
      liveLogStore.append({
        level: 'success',
        source: 'backup',
        message: 'Respaldo importado correctamente (sin tokens).',
      });
      await broadcastStateUpdate();
      return { state: imported };
    } catch (err) {
      return reply.code(400).send({
        error: 'Invalid backup payload',
        details: err instanceof Error ? err.message : String(err),
      });
    }
  });

  // --- Static Frontend Serving in Production ---

  const shouldServeStatic =
    deps.serveFrontendStatic ??
    (process.env.NODE_ENV === 'production' ||
      process.env.SERVE_FRONTEND === 'true' ||
      Boolean(process.env.RENDER));

  if (shouldServeStatic) {
    const currentDir = path.dirname(fileURLToPath(import.meta.url));
    const distDir =
      deps.frontendDistPath ?? path.resolve(currentDir, '..', '..', 'frontend', 'dist');

    if (fs.existsSync(distDir)) {
      await app.register(fastifyStatic, {
        root: distDir,
        prefix: '/',
      });

      app.setNotFoundHandler((request, reply) => {
        if (
          request.url === '/health' ||
          request.url.startsWith('/api/') ||
          request.url.startsWith('/ws')
        ) {
          return reply.code(404).send({ error: 'Not Found' });
        }
        return reply.sendFile('index.html');
      });
    }
  }

  return app;
}
