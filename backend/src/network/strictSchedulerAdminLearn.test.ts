import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { MinigameDictionaryStore } from '../commands/minigames/minigame-answers.js';
import {
  MinigameAutoResponder,
  SOTANO_TRIVIA_COMMAND_ID,
  type UnknownMinigameQuestionEvent,
} from '../commands/minigames/minigameCommand.js';
import { createDefaultCommandRegistry } from '../core/commandRegistry.js';
import { LiveLogStore } from '../data/liveLogStore.js';
import { LocalRepository } from '../data/localRepository.js';
import type { AccountProfile } from '../data/models.js';
import { ScheduleStateStore } from '../data/scheduleStateStore.js';
import { InMemorySecretStore } from '../data/secureStorage.js';
import { UserAuthStore } from '../data/userAuthStore.js';
import { DiagnosticEngine } from '../diagnostic/diagnosticEngine.js';
import { createServer } from '../server.js';
import { HybridAutoRepairManager } from './autoRepairManager.js';
import { DiscordAccountEngine } from './discordAccountEngine.js';
import { EngineManager } from './engineManager.js';
import { ExtraLifeManager } from './extraLifeManager.js';
import { GolemManager } from './golemManager.js';
import { NetworkInteractionHelper } from './interactionHelper.js';
import { NetworkMissionManager } from './missionManager.js';

function makeAccount(overrides: Partial<AccountProfile> = {}): AccountProfile {
  return {
    id: 'acc-strict',
    alias: 'Cuenta Strict',
    channelId: 'chan-strict-1',
    enabled: true,
    isDonor: false,
    pausedByCaptcha: false,
    commandOverrides: {},
    customCommands: [],
    ...overrides,
  };
}

describe('Strict Scheduler Timing, Mandatory JWT/Admin Guards & Live Learn-and-Reply Minigames', () => {
  let tempDir: string;
  let secretStore: InMemorySecretStore;
  let repository: LocalRepository;
  let liveLogStore: LiveLogStore;
  let scheduleStateStore: ScheduleStateStore;
  let diagnosticEngine: DiagnosticEngine;
  let engineManager: EngineManager | null = null;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sotano-strict-suite-'));
    secretStore = new InMemorySecretStore();
    repository = new LocalRepository({
      configFilePath: path.join(tempDir, 'state.json'),
      secretStore,
    });
    await repository.init();
    liveLogStore = new LiveLogStore();
    scheduleStateStore = new ScheduleStateStore({
      filePath: path.join(tempDir, 'schedule-state.json'),
    });
    diagnosticEngine = new DiagnosticEngine();
  });

  afterEach(async () => {
    vi.useRealTimers();
    if (engineManager) {
      await engineManager.stopService();
      engineManager = null;
    }
    await scheduleStateStore.flushPersistence();
    await fs.rm(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  it('1) enforces intervalSec: 300 strictly without premature firing or duplicate timers across config reloads', async () => {
    const registry = createDefaultCommandRegistry();
    const workCmd = registry.resolve('sotano-work').defaultCommand();
    workCmd.enabled = true;
    workCmd.intervalSec = 300; // 5 minutes

    await repository.updateState((s) => ({
      ...s,
      dryRun: true,
      accounts: [makeAccount()],
      commands: [workCmd],
    }));

    const engine = new DiscordAccountEngine({
      accountId: 'acc-strict',
      repository,
      liveLogStore,
      scheduleStateStore,
      commandRegistry: registry,
      interactionHelper: new NetworkInteractionHelper({ dryRun: () => true }),
      autoRepairManager: new HybridAutoRepairManager(),
      golemManager: new GolemManager(),
      extraLifeManager: new ExtraLifeManager(),
      missionManager: new NetworkMissionManager({ diagnosticEngine }),
      diagnosticEngine,
    });

    const sendSpy = vi.spyOn(engine, 'sendMessage');

    await engine.start();
    expect(engine.getActiveTimerCount()).toBe(1);

    // First execution runs cleanly and persists lastExecutedAt + nextRunAt (+300s)
    const t0 = Date.now();
    await engine.runCommandById('sotano-work');
    expect(sendSpy).toHaveBeenCalledTimes(1);

    const lastExec = scheduleStateStore.getLastExecuted('acc-strict', 'sotano-work');
    const nextRun = scheduleStateStore.getNextRun('acc-strict', 'sotano-work');
    expect(lastExec).not.toBeNull();
    expect(nextRun).not.toBeNull();
    expect(nextRun! - lastExec!).toBeGreaterThanOrEqual(299_000);
    expect(nextRun! - lastExec!).toBeLessThanOrEqual(301_000);

    // Verify timing audit log format: "Ejecutado tras Xs | Próximo en 300s"
    expect(
      liveLogStore
        .getLogs()
        .some((l) => /Ejecutado tras \d+s \| Próximo en 300s/.test(l.message)),
    ).toBe(true);

    // Attempt premature execution BEFORE 300s -> strictly blocked by anti-duplicate lock!
    await engine.runCommandById('sotano-work');
    await engine.runCommandById('sotano-work', { fromScheduler: true });
    expect(sendSpy).toHaveBeenCalledTimes(1); // Still 1!

    // Reload config repeatedly (resyncSchedules) -> clears previous timers, NEVER duplicates, NEVER fires early!
    engine.resyncSchedules();
    engine.resyncSchedules();
    engine.resyncSchedules({ forceAll: true });
    expect(engine.getActiveTimerCount()).toBe(1);

    const nextRunAfterReloads = scheduleStateStore.getNextRun('acc-strict', 'sotano-work');
    expect(nextRunAfterReloads).not.toBeNull();
    // Must still remain >= t0 + 299s (never reset to fire early)
    expect(nextRunAfterReloads! - t0).toBeGreaterThanOrEqual(299_000);

    // Flush schedule persistence and verify schedule-state.json saved lastExecutedAt & nextRunAt
    await scheduleStateStore.flushPersistence();
    const persistedSchedule = JSON.parse(
      await fs.readFile(path.join(tempDir, 'schedule-state.json'), 'utf8'),
    ) as { entries: Array<{ commandId: string; lastExecutedAt: number | null; successCount: number }> };
    const workAudit = persistedSchedule.entries.find((e) => e.commandId === 'sotano-work');
    expect(workAudit?.lastExecutedAt).not.toBeNull();
    expect(workAudit?.successCount).toBe(1);

    await engine.stop();
  });

  it('2) rejects protected /api/* and /ws without valid JWT and restricts /api/admin/* strictly to role === "admin"', async () => {
    const userAuthStore = new UserAuthStore({
      filePath: path.join(tempDir, 'users.json'),
      secretStore,
      jwtSecret: 'strict-auth-test-secret',
      adminUsername: 'superadmin',
    });
    await userAuthStore.init();

    const app = await createServer({
      repository,
      liveLogStore,
      scheduleStateStore,
      diagnosticEngine,
      userAuthStore,
      serveFrontendStatic: false,
    });

    try {
      // Unauthenticated requests to protected /api/* routes are rejected with 401
      const noTokenState = await app.inject({ method: 'GET', url: '/api/state' });
      expect(noTokenState.statusCode).toBe(401);

      const noTokenCommands = await app.inject({ method: 'GET', url: '/api/commands' });
      expect(noTokenCommands.statusCode).toBe(401);

      const noTokenAdmin = await app.inject({ method: 'GET', url: '/api/admin/overview' });
      expect(noTokenAdmin.statusCode).toBe(401);

      // Register admin (first user & matches ADMIN_USERNAME)
      const regAdmin = await app.inject({
        method: 'POST',
        url: '/api/auth/register',
        payload: { username: 'superadmin', password: 'adminPassword123' },
      });
      expect(regAdmin.statusCode).toBe(201);
      const adminBody = regAdmin.json() as {
        token: string;
        user: { username: string; role: string };
      };
      expect(adminBody.user.role).toBe('admin');

      // Register regular user -> role === "user"
      const regUser = await app.inject({
        method: 'POST',
        url: '/api/auth/register',
        payload: { username: 'normal_player', password: 'userPassword123' },
      });
      expect(regUser.statusCode).toBe(201);
      const userBody = regUser.json() as {
        token: string;
        user: { username: string; role: string };
      };
      expect(userBody.user.role).toBe('user');

      // Regular user CAN access normal protected routes
      const userStateRes = await app.inject({
        method: 'GET',
        url: '/api/state',
        headers: { Authorization: `Bearer ${userBody.token}` },
      });
      expect(userStateRes.statusCode).toBe(200);

      // Regular user is BLOCKED (403) from /api/admin/*
      const userAdminOverview = await app.inject({
        method: 'GET',
        url: '/api/admin/overview',
        headers: { Authorization: `Bearer ${userBody.token}` },
      });
      expect(userAdminOverview.statusCode).toBe(403);

      const userAdminReport = await app.inject({
        method: 'GET',
        url: '/api/admin/report',
        headers: { Authorization: `Bearer ${userBody.token}` },
      });
      expect(userAdminReport.statusCode).toBe(403);

      // Admin CAN access /api/admin/overview & /api/admin/report (without leaking tokens)
      const adminOverview = await app.inject({
        method: 'GET',
        url: '/api/admin/overview',
        headers: { Authorization: `Bearer ${adminBody.token}` },
      });
      expect(adminOverview.statusCode).toBe(200);
      const overviewJson = adminOverview.json() as {
        users: Array<{ username: string; role: string }>;
        metrics: { totalUsers: number };
      };
      expect(overviewJson.metrics.totalUsers).toBe(2);
      expect(overviewJson.users.map((u) => u.username).sort()).toEqual([
        'normal_player',
        'superadmin',
      ]);

      const adminReport = await app.inject({
        method: 'GET',
        url: '/api/admin/report',
        headers: { Authorization: `Bearer ${adminBody.token}` },
      });
      expect(adminReport.statusCode).toBe(200);
      expect((adminReport.json() as { markdown: string }).markdown).toContain(
        'Reporte Operativo de Administrador',
      );

      // Verify /ws handshake rejects unauthenticated clients and accepts valid JWT
      const address = await app.listen({ port: 0, host: '127.0.0.1' });
      const wsBase = address.replace(/^http/, 'ws');

      const wsRejected = await new Promise<boolean>((resolve) => {
        const ws = new WebSocket(`${wsBase}/ws`);
        ws.on('unexpected-response', (_req, res) => {
          resolve(res.statusCode === 401);
          ws.close();
        });
        ws.on('open', () => {
          ws.close();
          resolve(false);
        });
        ws.on('error', () => {
          // Handled via unexpected-response
        });
      });
      expect(wsRejected).toBe(true);

      const wsAccepted = await new Promise<boolean>((resolve) => {
        const ws = new WebSocket(`${wsBase}/ws?token=${encodeURIComponent(adminBody.token)}`);
        ws.on('open', () => {
          ws.close();
          resolve(true);
        });
        ws.on('error', () => resolve(false));
      });
      expect(wsAccepted).toBe(true);
    } finally {
      await app.close();
    }
  });

  it('3) executes complete live learn-and-reply flow: unknown question -> web reply -> dry-run send -> save to minigames-db.json -> auto-answer on 2nd appearance', async () => {
    const sotanoBotId = '555444333222111000';
    const dbPath = path.join(tempDir, 'minigames-db.json');
    const dictStore = new MinigameDictionaryStore({
      filePath: dbPath,
      initialDictionary: {
        trivia: {},
        emoji: {},
        pelicula: {},
        anime: {},
      },
    });
    const minigameResponder = new MinigameAutoResponder({ dictionaryStore: dictStore });
    const registry = createDefaultCommandRegistry();

    await repository.mergeDefaultCommands(registry.createDefaultCommands());
    await repository.updateState((s) => ({
      ...s,
      dryRun: true,
      settings: {
        ...s.settings,
        sotanoBotId,
        allowedBotIds: ['429457053791158281', sotanoBotId],
      },
      accounts: [makeAccount({ id: 'acc-learn', channelId: 'chan-learn' })],
      commands: s.commands.map((c) =>
        c.id === SOTANO_TRIVIA_COMMAND_ID ? { ...c, enabled: true } : c,
      ),
    }));

    engineManager = new EngineManager({
      repository,
      liveLogStore,
      scheduleStateStore,
      commandRegistry: registry,
      diagnosticEngine,
      minigameResponder,
      minigameDictionaryStore: dictStore,
    });

    const unknownEvents: UnknownMinigameQuestionEvent[] = [];
    engineManager.on('unknownMinigameQuestion', (ev) => unknownEvents.push(ev));

    const app = await createServer({
      repository,
      liveLogStore,
      scheduleStateStore,
      commandRegistry: registry,
      diagnosticEngine,
      engineManager,
      minigameDictionaryStore: dictStore,
      serveFrontendStatic: false,
    });

    try {
      const regRes = await app.inject({
        method: 'POST',
        url: '/api/auth/register',
        payload: { username: 'learner', password: 'password123' },
      });
      const authHeaders = {
        Authorization: `Bearer ${(regRes.json() as { token: string }).token}`,
      };

      const engine = new DiscordAccountEngine({
        accountId: 'acc-learn',
        repository,
        liveLogStore,
        scheduleStateStore,
        commandRegistry: registry,
        interactionHelper: new NetworkInteractionHelper({ dryRun: () => true }),
        autoRepairManager: new HybridAutoRepairManager(),
        golemManager: new GolemManager(),
        extraLifeManager: new ExtraLifeManager(),
        missionManager: new NetworkMissionManager({ diagnosticEngine }),
        diagnosticEngine,
        minigameResponder,
      });
      const sendSpy = vi.spyOn(engine, 'sendMessage');

      // 1st appearance: unknown trivia question -> emits unknownQuestion event and does NOT guess
      await engine.handleDispatchEvent('MESSAGE_CREATE', {
        id: 'unk-trivia-1',
        channel_id: 'chan-learn',
        author: { id: sotanoBotId },
        content: '',
        embeds: [
          {
            title: '🧠 Trivia — EL SÓTANO',
            description: '¿Cuál es el satélite natural más grande de Saturno?',
          },
        ],
      });

      expect(sendSpy).toHaveBeenCalledTimes(0);
      expect(unknownEvents).toHaveLength(1);
      expect(unknownEvents[0]).toMatchObject({
        category: 'trivia',
        questionText: '¿Cuál es el satélite natural más grande de Saturno?',
        channelId: 'chan-learn',
        accountId: 'acc-learn',
        messageId: 'unk-trivia-1',
      });

      // User answers via web UI (`POST /api/minigames/learn-and-reply`) in dry-run mode
      const learnRes = await app.inject({
        method: 'POST',
        url: '/api/minigames/learn-and-reply',
        headers: authHeaders,
        payload: {
          id: unknownEvents[0]!.id,
          category: 'trivia',
          questionText: unknownEvents[0]!.questionText,
          answer: 'Titán',
          accountId: 'acc-learn',
          channelId: 'chan-learn',
          messageId: 'unk-trivia-1',
        },
      });
      expect(learnRes.statusCode).toBe(200);
      const learnBody = learnRes.json() as {
        ok: boolean;
        dryRun: boolean;
        answer: string;
        sentMessage: { content: string; channelId: string } | null;
      };
      expect(learnBody.ok).toBe(true);
      expect(learnBody.dryRun).toBe(true);
      expect(learnBody.sentMessage?.content).toBe('Titán');
      expect(learnBody.sentMessage?.channelId).toBe('chan-learn');

      // Verify saved in minigames-db.json under `trivia`
      const persistedDb = JSON.parse(await fs.readFile(dbPath, 'utf8')) as {
        trivia: Record<string, string>;
      };
      expect(persistedDb.trivia['¿Cuál es el satélite natural más grande de Saturno?']).toBe(
        'Titán',
      );
      expect(minigameResponder.getPendingUnknownQuestions()).toHaveLength(0);

      // 2nd appearance (different message ID, even without accents/with Markdown) -> auto-answers immediately!
      await engine.handleDispatchEvent('MESSAGE_CREATE', {
        id: 'known-trivia-2',
        channel_id: 'chan-learn',
        author: { id: sotanoBotId },
        content: '',
        embeds: [
          {
            title: 'Trivia',
            description: '**¿Cual es el satelite natural mas grande de Saturno?**',
          },
        ],
      });

      expect(sendSpy).toHaveBeenCalledTimes(1);
      expect(sendSpy).toHaveBeenCalledWith('Titán', 'chan-learn');

      // Also verify Category CRUD endpoints (`GET/POST/DELETE /api/minigames/:category`)
      const postEmoji = await app.inject({
        method: 'POST',
        url: '/api/minigames/emoji',
        headers: authHeaders,
        payload: { question: '🐉🔮', answer: 'Dragon Ball' },
      });
      expect(postEmoji.statusCode).toBe(201);

      const getEmoji = await app.inject({
        method: 'GET',
        url: '/api/minigames/emoji',
        headers: authHeaders,
      });
      expect(getEmoji.statusCode).toBe(200);
      expect((getEmoji.json() as { entries: Record<string, string> }).entries['🐉🔮']).toBe(
        'Dragon Ball',
      );

      const delEmoji = await app.inject({
        method: 'DELETE',
        url: '/api/minigames/emoji',
        headers: authHeaders,
        payload: { question: '🐉🔮' },
      });
      expect(delEmoji.statusCode).toBe(200);
      expect((delEmoji.json() as { entries: Record<string, string> }).entries['🐉🔮']).toBeUndefined();
    } finally {
      await app.close();
    }
  });
});
