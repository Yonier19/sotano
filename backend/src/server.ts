import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import cors from '@fastify/cors';
import fastifyStatic from '@fastify/static';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import { WebSocket, WebSocketServer } from 'ws';
import { z } from 'zod';
import {
  defaultMinigameDictionaryStore,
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
import { UserAuthStore, type PublicUserProfile } from './data/userAuthStore.js';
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

function broadcastJson(wss: WebSocketServer, payload: unknown): void {
  const serialized = JSON.stringify(payload);
  for (const client of wss.clients) {
    if (client.readyState === WebSocket.OPEN) {
      client.send(serialized);
    }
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
  await userAuthStore.init();

  const presetStore =
    deps.presetStore ??
    new PresetStore({
      filePath: path.join(dataDir, 'presets.json'),
    });
  await presetStore.init();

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

  function extractBearerToken(request: FastifyRequest): string | null {
    const authHeader = request.headers.authorization;
    if (!authHeader || typeof authHeader !== 'string') return null;
    const match = authHeader.match(/^Bearer\s+(.+)$/i);
    return match?.[1]?.trim() || null;
  }

  async function activateUserProfile(user: PublicUserProfile): Promise<void> {
    if (activeUserId === user.id) return;
    const storedState = userAuthStore.getUserState(user.id);
    if (storedState) {
      await repository.saveState(storedState);
      await repository.mergeDefaultCommands(commandRegistry.createDefaultCommands());
      await userAuthStore.syncUserTokensToActiveStore(
        user.id,
        storedState.accounts.map((a) => a.id),
      );
      await engineManager.syncWithState({ forceAll: true });
    }
    activeUserId = user.id;
  }

  async function persistActiveUserState(userId: string | null = activeUserId): Promise<void> {
    if (!userId) return;
    const current = repository.currentState;
    try {
      await userAuthStore.saveUserState(userId, current);
      await userAuthStore.captureActiveTokensForUser(
        userId,
        current.accounts.map((a) => a.id),
      );
      if (mongoPersistence.isActive()) {
        const fullRecord = userAuthStore.getUserRecordById(userId);
        if (fullRecord) {
          await mongoPersistence.persistUserAndAccounts(
            fullRecord,
            repository.getSecretStore(),
            scheduleStateStore,
            (uid, accId) => userAuthStore.getUserAccountToken(uid, accId),
          );
        }
      }
    } catch {
      // Ignore if user record was not initialized
    }
  }

  const app = Fastify({
    logger: false,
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

    void userAuthStore
      .verifyToken(token)
      .then(async (user) => {
        if (!user) {
          socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
          socket.destroy();
          return;
        }
        await activateUserProfile(user);
        wss.handleUpgrade(req, socket, head, (ws) => {
          wss.emit('connection', ws, req);
        });
      })
      .catch(() => {
        socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
        socket.destroy();
      });
  };

  app.server.on('upgrade', handleUpgrade);

  async function buildStateEnvelope() {
    const state = repository.currentState;
    const tokenStatusByAccountId = await repository.getTokenStatusMap();
    const mineCountByAccountId: Record<string, number> = {};
    const accounts: PublicAccountView[] = state.accounts.map((acc) => {
      mineCountByAccountId[acc.id] = engineManager.autoRepairManager.getMineCount(acc.id);
      return {
        ...acc,
        hasToken: tokenStatusByAccountId[acc.id] ?? false,
      };
    });
    return {
      state,
      accounts,
      tokenStatusByAccountId,
      mineCountByAccountId,
      serviceRunning: engineManager.isRunning(),
      engineStatuses: engineManager.getAccountStatuses(),
      casinoStats: engineManager.casinoStatsStore.getSummary(),
      sotanoBalances: engineManager.sotanoBalanceStore.getAll(),
    };
  }

  async function broadcastStateUpdate(): Promise<void> {
    await persistActiveUserState();
    const envelope = await buildStateEnvelope();
    broadcastJson(wss, {
      type: 'state:update',
      ...envelope,
    });
  }

  // Strictly protect all /api/* routes (except login, register, health, auth/me, logout)
  // and enforce role === "admin" for all /api/admin/* endpoints.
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

    const token = extractBearerToken(request);
    if (!token) {
      return reply.code(401).send({
        error: 'Autenticación requerida. Inicia sesión con JWT para continuar.',
      });
    }

    const verified = await userAuthStore.verifyToken(token);
    if (!verified) {
      return reply.code(401).send({
        error: 'Token de sesión inválido o expirado.',
      });
    }

    await activateUserProfile(verified);

    if (request.url.startsWith('/api/admin/') || request.url === '/api/admin') {
      if (verified.role !== 'admin') {
        return reply.code(403).send({
          error: 'Acceso denegado: se requiere rol de administrador.',
        });
      }
    }
  });

  wss.on('connection', (socket) => {
    void buildStateEnvelope().then((envelope) => {
      if (socket.readyState !== WebSocket.OPEN) return;
      socket.send(
        JSON.stringify({
          type: 'init',
          ...envelope,
          logs: liveLogStore.getLogs(),
          schedule: scheduleStateStore.getSnapshot(),
          nextRunTimestamps: scheduleStateStore.getSnapshot(),
          diagnostics: {
            incidents: diagnosticEngine.getIncidents(),
            terminal3: diagnosticEngine.generateTerminal3Report(),
          },
          pendingMinigameQuestions: engineManager.minigameResponder.getPendingUnknownQuestions(),
        }),
      );
    });
  });

  const onLog = (entry: ConsoleLog) => {
    broadcastJson(wss, { type: 'log', entry });
  };
  const onLogsClear = () => {
    broadcastJson(wss, { type: 'logs:clear' });
  };
  const onScheduleChange = (schedule: NextRunTimestampByAccountAndCommand) => {
    broadcastJson(wss, {
      type: 'schedule:update',
      schedule,
      nextRunTimestamps: schedule,
    });
  };
  const onCaptchaAlert = (alert: CaptchaAlert) => {
    broadcastJson(wss, { type: 'captcha:alert', alert });
    void broadcastStateUpdate();
  };
  const onEngineStatusChange = () => {
    void broadcastStateUpdate();
  };
  const onDiagnosticChange = (incidents: DiagnosticIncident[]) => {
    broadcastJson(wss, {
      type: 'diagnostic:update',
      incidents,
      terminal3: diagnosticEngine.generateTerminal3Report(),
    });
  };
  const onCasinoStatsChange = (casinoStats: CasinoSessionSummary) => {
    broadcastJson(wss, {
      type: 'casino:stats',
      casinoStats,
    });
  };
  const onSotanoBalanceChange = (sotanoBalances: SotanoBalancesMap) => {
    broadcastJson(wss, {
      type: 'sotano:balance',
      sotanoBalances,
    });
  };
  const onUnknownMinigameQuestion = (question: UnknownMinigameQuestionEvent) => {
    broadcastJson(wss, {
      type: 'minigame:unknown_question',
      question,
    });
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
    const token = extractBearerToken(request);
    if (!token) {
      return {
        authenticated: false,
        user: null,
        hasUsers: userAuthStore.hasUsers(),
      };
    }
    const verified = await userAuthStore.verifyToken(token);
    if (!verified) {
      return {
        authenticated: false,
        user: null,
        hasUsers: userAuthStore.hasUsers(),
      };
    }
    await activateUserProfile(verified);
    return {
      authenticated: true,
      user: verified,
      hasUsers: userAuthStore.hasUsers(),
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
      const isFirstUser = !userAuthStore.hasUsers();
      let seedState = createDefaultAppState();
      if (isFirstUser) {
        // Migrate existing local configuration & accounts seamlessly into the first user profile
        seedState = repository.currentState;
      } else {
        seedState = {
          ...createDefaultAppState(),
          commands: commandRegistry.createDefaultCommands(),
        };
      }

      const { user, token, state } = await userAuthStore.register({
        username: parsed.data.username,
        password: parsed.data.password,
        email: parsed.data.email || undefined,
        initialState: seedState,
      });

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
      const { user, token, state } = await userAuthStore.login({
        username: parsed.data.username,
        password: parsed.data.password,
      });

      activeUserId = user.id;
      await repository.saveState(state);
      await repository.mergeDefaultCommands(commandRegistry.createDefaultCommands());
      await userAuthStore.syncUserTokensToActiveStore(
        user.id,
        state.accounts.map((a) => a.id),
      );
      await mongoPersistence.persistUserLoginActivity(user.id);
      await engineManager.syncWithState({ forceAll: true });

      liveLogStore.append({
        level: 'info',
        source: 'auth',
        message: `Sesión iniciada como "${user.username}". Perfil y cuentas restaurados.`,
      });

      const scheduleSnapshot = scheduleStateStore.getSnapshot();
      broadcastJson(wss, {
        type: 'schedule:update',
        schedule: scheduleSnapshot,
        nextRunTimestamps: scheduleSnapshot,
      });
      await broadcastStateUpdate();
      const envelope = await buildStateEnvelope();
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
      return reply.code(400).send({
        error: 'Invalid AppState payload',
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
    await broadcastStateUpdate();
    return reply.code(201).send({
      account: {
        ...profile,
        hasToken: await repository.hasAccountToken(profile.id),
      },
    });
  });

  app.put<{ Params: { id: string } }>('/api/accounts/:id', async (request, reply) => {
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
    await broadcastStateUpdate();
    return {
      account: {
        ...profile,
        hasToken: await repository.hasAccountToken(profile.id),
      },
    };
  });

  app.delete<{ Params: { id: string } }>('/api/accounts/:id', async (request) => {
    await repository.deleteAccount(request.params.id);
    if (activeUserId) {
      await userAuthStore.deleteUserAccountToken(activeUserId, request.params.id);
    }
    await engineManager.syncWithState();
    await broadcastStateUpdate();
    return { ok: true, id: request.params.id };
  });

  app.post<{ Params: { id: string } }>('/api/accounts/:id/token', async (request, reply) => {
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
    await broadcastStateUpdate();
    return { ok: true, accountId: request.params.id, hasToken: true };
  });

  app.delete<{ Params: { id: string } }>('/api/accounts/:id/token', async (request) => {
    const deleted = await repository.deleteAccountToken(request.params.id);
    if (activeUserId) {
      await userAuthStore.deleteUserAccountToken(activeUserId, request.params.id);
    }
    liveLogStore.append({
      level: 'warn',
      source: 'security',
      accountId: request.params.id,
      message: deleted ? 'Token eliminado del almacén seguro.' : 'No había token guardado.',
    });
    await broadcastStateUpdate();
    return { ok: true, accountId: request.params.id, deleted, hasToken: false };
  });

  app.post<{ Params: { id: string } }>(
    '/api/accounts/:id/resume-captcha',
    async (request, reply) => {
      try {
        await engineManager.resumeAccountFromCaptcha(request.params.id);
        await broadcastStateUpdate();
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
        await broadcastStateUpdate();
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
      try {
        const updated = await repository.updateState((state) => {
          const acc = state.accounts.find((a) => a.id === request.params.id);
          if (!acc) throw new Error(`Account "${request.params.id}" not found`);
          delete acc.commandOverrides[request.params.commandId];
          return state;
        });
        await engineManager.syncWithState();
        await broadcastStateUpdate();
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
    broadcastJson(wss, {
      type: 'schedule:update',
      schedule: scheduleSnapshot,
      nextRunTimestamps: scheduleSnapshot,
    });
    await broadcastStateUpdate();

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
        await broadcastStateUpdate();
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
        await broadcastStateUpdate();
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

  app.get('/api/sotano-economy/balances', async () => {
    return { sotanoBalances: engineManager.sotanoBalanceStore.getAll() };
  });

  app.post<{ Params: { id: string } }>(
    '/api/accounts/:id/sotano-bal',
    async (request, reply) => {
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

  app.get('/api/logs', async () => {
    return { logs: liveLogStore.getLogs() };
  });

  app.delete('/api/logs', async () => {
    liveLogStore.clear();
    return { ok: true };
  });

  app.get('/api/schedule', async () => {
    return { nextRunTimestampByAccountAndCommand: scheduleStateStore.getSnapshot() };
  });

  app.get('/api/diagnostics', async () => {
    return {
      incidents: diagnosticEngine.getIncidents(),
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
    const preset = presetStore.getPreset(request.params.code);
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

    const preset = presetStore.getPreset(parsed.data.code);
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
    broadcastJson(wss, {
      type: 'schedule:update',
      schedule: scheduleSnapshot,
      nextRunTimestamps: scheduleSnapshot,
    });
    await broadcastStateUpdate();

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

  // --- Editable Minigames / Trivia DB (`minigames-db.json`) & Live Learning ---

  app.get('/api/minigames/dictionary', async () => {
    return {
      dictionary: minigameDictionaryStore.getAll(),
      filePath: minigameDictionaryStore.filePath,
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
    const updated = await minigameDictionaryStore.upsertEntry(
      parsed.data.type as MinigameType,
      parsed.data.question,
      parsed.data.answer,
      parsed.data.previousQuestion,
    );
    await mongoPersistence.persistMinigameEntry(
      parsed.data.type as MinigameType,
      parsed.data.question,
      parsed.data.answer,
      parsed.data.previousQuestion,
    );
    liveLogStore.append({
      level: 'success',
      source: 'minigames',
      message: `Diccionario (${parsed.data.type}) actualizado: "${parsed.data.question.slice(0, 60)}" -> "${parsed.data.answer}".`,
    });
    return reply.code(201).send({ ok: true, dictionary: updated });
  });

  app.delete('/api/minigames/dictionary', async (request, reply) => {
    const parsed = MinigameDictionaryDeleteSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: 'Solicitud inválida para eliminar entrada del diccionario',
        details: parsed.error.message,
      });
    }
    const updated = await minigameDictionaryStore.deleteEntry(
      parsed.data.type as MinigameType,
      parsed.data.question,
    );
    await mongoPersistence.deleteMinigameEntry(
      parsed.data.type as MinigameType,
      parsed.data.question,
    );
    return { ok: true, dictionary: updated };
  });

  app.get('/api/minigames/pending', async () => {
    return {
      pending: engineManager.minigameResponder.getPendingUnknownQuestions(),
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

    try {
      const sentMessage = await engineManager.sendAccountMessage(accountId, answer, channelId);
      const updatedDict = await minigameDictionaryStore.upsertEntry(
        category,
        questionText,
        answer,
      );
      await mongoPersistence.persistMinigameEntry(category, questionText, answer);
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
        message: `[Aprendizaje:${category}] Enviado "${answer}" y guardado "${questionText.slice(0, 60)}" en minigames-db.json.`,
        metadata: { category, questionText, answer, channelId },
      });

      broadcastJson(wss, {
        type: 'minigame:question_learned',
        id: id ?? null,
        category,
        questionText,
        answer,
        messageId: messageId ?? null,
      });

      return {
        ok: true,
        category,
        questionText,
        answer,
        dryRun: repository.currentState.dryRun,
        sentMessage,
        entries: updatedDict[category],
        dictionary: updatedDict,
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
    const entries = minigameDictionaryStore.getCategory(parsedCat.data);
    return {
      category: parsedCat.data,
      entries,
      count: Object.keys(entries).length,
    };
  });

  app.post<{ Params: { category: string } }>('/api/minigames/:category', async (request, reply) => {
    const parsedCat = MinigameTypeSchema.safeParse(request.params.category);
    if (!parsedCat.success) {
      return reply.code(400).send({
        error: 'Categoría inválida. Usa: trivia, emoji, pelicula o anime.',
      });
    }
    const parsedBody = MinigameCategoryUpsertSchema.safeParse(request.body);
    if (!parsedBody.success) {
      return reply.code(400).send({
        error: 'Pregunta y respuesta inválidas',
        details: parsedBody.error.message,
      });
    }
    const updated = await minigameDictionaryStore.upsertEntry(
      parsedCat.data,
      parsedBody.data.question,
      parsedBody.data.answer,
      parsedBody.data.previousQuestion,
    );
    await mongoPersistence.persistMinigameEntry(
      parsedCat.data,
      parsedBody.data.question,
      parsedBody.data.answer,
      parsedBody.data.previousQuestion,
    );
    return reply.code(201).send({
      ok: true,
      category: parsedCat.data,
      entries: updated[parsedCat.data],
      dictionary: updated,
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
      const updated = await minigameDictionaryStore.deleteEntry(
        parsedCat.data,
        parsedBody.data.question,
      );
      await mongoPersistence.deleteMinigameEntry(parsedCat.data, parsedBody.data.question);
      return {
        ok: true,
        category: parsedCat.data,
        entries: updated[parsedCat.data],
        dictionary: updated,
      };
    },
  );

  // --- Admin Monitoring & Documentation Endpoints (strictly role === "admin") ---

  function buildAdminOverview() {
    const generatedAt = new Date().toISOString();
    const state = repository.currentState;
    const engineStatuses = engineManager.getAccountStatuses();
    const statusByAccountId = new Map(engineStatuses.map((s) => [s.accountId, s]));

    const users = userAuthStore.listUsersForAdmin().map((u) => ({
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

    return {
      generatedAt,
      serviceRunning: engineManager.isRunning(),
      dryRun: state.dryRun,
      users,
      commandAudit,
      metrics: {
        totalUsers: users.length,
        totalDiscordAccounts: users.reduce((sum, u) => sum + u.totalDiscordAccounts, 0),
        activeDiscordAccounts: users.reduce((sum, u) => sum + u.activeDiscordAccounts, 0),
        totalCommandsTracked: commandAudit.length,
        totalCommandsExecuted: totalSuccess + totalFailures,
        totalSuccess,
        totalFailures,
        totalButtonsConfirmed,
        diagnosticIncidents: diagnosticEngine.size,
      },
    };
  }

  function buildAdminMarkdownReport(overview: ReturnType<typeof buildAdminOverview>): string {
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

  app.get('/api/admin/overview', async () => {
    return buildAdminOverview();
  });

  app.get('/api/admin/report', async () => {
    const overview = buildAdminOverview();
    return {
      generatedAt: overview.generatedAt,
      json: overview,
      markdown: buildAdminMarkdownReport(overview),
    };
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
