import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import cors from '@fastify/cors';
import fastifyStatic from '@fastify/static';
import Fastify, { type FastifyInstance } from 'fastify';
import { WebSocket, WebSocketServer } from 'ws';
import { z } from 'zod';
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
  type AccountProfile,
  type ConsoleLog,
} from './data/models.js';
import type { CasinoSessionSummary } from './data/casinoStatsStore.js';
import type { SotanoBalancesMap } from './data/sotanoBalanceStore.js';
import {
  ScheduleStateStore,
  type NextRunTimestampByAccountAndCommand,
} from './data/scheduleStateStore.js';
import { DiagnosticEngine, type DiagnosticIncident } from './diagnostic/diagnosticEngine.js';
import { EngineManager } from './network/engineManager.js';
import type { CaptchaAlert } from './network/missionManager.js';

export interface ServerDependencies {
  repository: LocalRepository;
  liveLogStore: LiveLogStore;
  scheduleStateStore: ScheduleStateStore;
  commandRegistry?: CommandRegistry;
  diagnosticEngine?: DiagnosticEngine;
  engineManager?: EngineManager;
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
  const engineManager =
    deps.engineManager ??
    new EngineManager({
      repository,
      liveLogStore,
      scheduleStateStore,
      commandRegistry,
      diagnosticEngine,
    });

  const app = Fastify({
    logger: false,
  });

  await app.register(cors, {
    origin: true,
  });

  const wss = new WebSocketServer({
    server: app.server,
    path: '/ws',
  });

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
    const envelope = await buildStateEnvelope();
    broadcastJson(wss, {
      type: 'state:update',
      ...envelope,
    });
  }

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

  liveLogStore.on('log', onLog);
  liveLogStore.on('clear', onLogsClear);
  scheduleStateStore.on('change', onScheduleChange);
  engineManager.on('captcha', onCaptchaAlert);
  engineManager.on('statusChange', onEngineStatusChange);
  diagnosticEngine.on('change', onDiagnosticChange);
  engineManager.casinoStatsStore.on('change', onCasinoStatsChange);
  engineManager.sotanoBalanceStore.on('change', onSotanoBalanceChange);

  app.addHook('onClose', async () => {
    liveLogStore.off('log', onLog);
    liveLogStore.off('clear', onLogsClear);
    scheduleStateStore.off('change', onScheduleChange);
    engineManager.off('captcha', onCaptchaAlert);
    engineManager.off('statusChange', onEngineStatusChange);
    diagnosticEngine.off('change', onDiagnosticChange);
    engineManager.casinoStatsStore.off('change', onCasinoStatsChange);
    engineManager.sotanoBalanceStore.off('change', onSotanoBalanceChange);
    await engineManager.stopService();
    await new Promise<void>((resolve) => {
      wss.close(() => resolve());
    });
  });

  // --- Health & Global State ---

  app.get('/api/health', async () => {
    return {
      status: 'ok',
      service: 'sotano-backend',
      running: engineManager.isRunning(),
      dryRun: repository.currentState.dryRun,
    };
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
    await engineManager.startService();
    await broadcastStateUpdate();
    return buildStateEnvelope();
  });

  app.post('/api/service/stop', async () => {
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
    deps.serveFrontendStatic ?? process.env.NODE_ENV === 'production';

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
        if (request.url.startsWith('/api/') || request.url.startsWith('/ws')) {
          return reply.code(404).send({ error: 'Not Found' });
        }
        return reply.sendFile('index.html');
      });
    }
  }

  return app;
}
