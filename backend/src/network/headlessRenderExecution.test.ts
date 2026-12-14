import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { createDefaultCommandRegistry } from '../core/commandRegistry.js';
import { LiveLogStore } from '../data/liveLogStore.js';
import { LocalRepository } from '../data/localRepository.js';
import { ScheduleStateStore } from '../data/scheduleStateStore.js';
import { InMemorySecretStore } from '../data/secureStorage.js';
import { DiagnosticEngine } from '../diagnostic/diagnosticEngine.js';
import { createServer } from '../server.js';
import { EngineManager } from './engineManager.js';

describe('Farmea 24/7 Headless Execution & Render Readiness', () => {
  let tempDir: string;
  let repository: LocalRepository;
  let liveLogStore: LiveLogStore;
  let scheduleStateStore: ScheduleStateStore;
  let engineManager: EngineManager;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'farmea-render-24x7-'));
    repository = new LocalRepository({
      configFilePath: path.join(tempDir, 'state.json'),
      secretStore: new InMemorySecretStore(),
    });
    await repository.init();

    const commandRegistry = createDefaultCommandRegistry();
    liveLogStore = new LiveLogStore();
    scheduleStateStore = new ScheduleStateStore({
      filePath: path.join(tempDir, 'schedule-state.json'),
    });

    await repository.updateState((state) => ({
      ...state,
      dryRun: true,
      serviceAutoStart: true,
      accounts: [
        {
          id: 'acc-headless-1',
          alias: 'HeadlessBot',
          channelId: '999888777666555444',
          enabled: true,
          isDonor: false,
          pausedByCaptcha: false,
          commandOverrides: {},
          customCommands: [],
        },
      ],
      commands: [
        {
          id: 'test-fast-cmd',
          name: 'Fast Test Command',
          commandText: '!work',
          intervalSec: 1,
          botTarget: 'Nekotina',
          enabled: true,
          autoConfirmButton: false,
          buttonKeywords: [],
          buttonCustomIds: [],
          chainAfterId: null,
          chainDelayMinSec: 0,
          chainDelayMaxSec: 0,
        },
      ],
    }));

    engineManager = new EngineManager({
      repository,
      liveLogStore,
      scheduleStateStore,
      commandRegistry,
      diagnosticEngine: new DiagnosticEngine(),
    });
  });

  afterEach(async () => {
    await engineManager.stopService();
    await scheduleStateStore.flushPersistence();
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it('exposes public GET /health without JWT and serves SPA index.html in production mode', async () => {
    const fakeDistDir = path.join(tempDir, 'frontend-dist');
    await fs.mkdir(fakeDistDir, { recursive: true });
    await fs.writeFile(
      path.join(fakeDistDir, 'index.html'),
      '<!doctype html><html><head><title>Farmea</title></head><body><div id="root"></div></body></html>',
      'utf8',
    );

    const app = await createServer({
      repository,
      liveLogStore,
      scheduleStateStore,
      engineManager,
      serveFrontendStatic: true,
      frontendDistPath: fakeDistDir,
    });

    try {
      const healthRes = await app.inject({
        method: 'GET',
        url: '/health',
      });
      expect(healthRes.statusCode).toBe(200);
      const body = healthRes.json();
      expect(body.status).toBe('ok');
      expect(body.service).toBe('farmea-backend');
      expect(body.activeAccounts).toBe(1);
      expect(body.connectedClients).toBe(0);
      expect(typeof body.uptimeSec).toBe('number');

      const spaRes = await app.inject({
        method: 'GET',
        url: '/commands',
      });
      expect(spaRes.statusCode).toBe(200);
      expect(spaRes.body).toContain('<title>Farmea</title>');

      // Protected API still returns 401 without JWT (not shadowed by SPA fallback)
      const apiRes = await app.inject({
        method: 'GET',
        url: '/api/state',
      });
      expect(apiRes.statusCode).toBe(401);
    } finally {
      await app.close();
    }
  });

  it('auto-starts persisted active accounts on boot and keeps executing commands with 0 WebSocket clients and after browser disconnect', async () => {
    const app = await createServer({
      repository,
      liveLogStore,
      scheduleStateStore,
      engineManager,
    });

    const address = await app.listen({ port: 0, host: '127.0.0.1' });
    const parsedUrl = new URL(address);
    const wsBaseUrl = `ws://127.0.0.1:${parsedUrl.port}/ws`;

    try {
      // 1. Auto-start on server boot with 0 browsers connected
      const bootResult = await engineManager.autoStartIfPersistedActive();
      expect(bootResult.started).toBe(true);
      expect(bootResult.activeAccounts).toBe(1);
      expect(engineManager.isRunning()).toBe(true);

      const waitForLogsCount = async (minCount: number, timeoutMs = 4500): Promise<number> => {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          const count = liveLogStore
            .getLogs()
            .filter((l) => l.commandId === 'test-fast-cmd').length;
          if (count >= minCount) return count;
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        return liveLogStore.getLogs().filter((l) => l.commandId === 'test-fast-cmd').length;
      };

      // Initial stagger is 2s; verify command executes while 0 WS clients are connected
      const countBeforeWs = await waitForLogsCount(1, 4500);
      expect(countBeforeWs).toBeGreaterThanOrEqual(1);

      // 2. Register a user and connect a WebSocket client (simulating opening Farmea in a browser)
      const regRes = await app.inject({
        method: 'POST',
        url: '/api/auth/register',
        payload: { username: 'farmea_admin', password: 'password123' },
      });
      expect(regRes.statusCode).toBe(201);
      const { token } = regRes.json();

      const ws = new WebSocket(`${wsBaseUrl}?token=${encodeURIComponent(token)}`);
      await new Promise<void>((resolve, reject) => {
        ws.once('open', () => resolve());
        ws.once('error', (err) => reject(err));
      });

      const healthConnected = await app.inject({ method: 'GET', url: '/health' });
      expect(healthConnected.json().connectedClients).toBe(1);

      // 3. Close the browser tab (disconnect WS)
      const closedPromise = new Promise<void>((resolve) => {
        ws.once('close', () => resolve());
      });
      ws.close();
      await closedPromise;

      // Give server a tick to process close event
      await new Promise((resolve) => setTimeout(resolve, 100));

      const healthDisconnected = await app.inject({ method: 'GET', url: '/health' });
      expect(healthDisconnected.json().connectedClients).toBe(0);
      expect(healthDisconnected.json().running).toBe(true);
      expect(engineManager.isRunning()).toBe(true);

      // 4. Confirm commands keep executing automatically after browser disconnect
      const countAtDisconnect = liveLogStore
        .getLogs()
        .filter((l) => l.commandId === 'test-fast-cmd').length;

      const countAfterDisconnect = await waitForLogsCount(countAtDisconnect + 1, 4500);
      expect(countAfterDisconnect).toBeGreaterThan(countAtDisconnect);
      expect(engineManager.isRunning()).toBe(true);
    } finally {
      await app.close();
    }
  }, 15000);

  it('persists serviceAutoStart across POST /api/service/stop and POST /api/service/start', async () => {
    const app = await createServer({
      repository,
      liveLogStore,
      scheduleStateStore,
      engineManager,
    });

    try {
      const regRes = await app.inject({
        method: 'POST',
        url: '/api/auth/register',
        payload: { username: 'farmea_ops', password: 'password123' },
      });
      const { token } = regRes.json();
      const authHeader = { authorization: `Bearer ${token}` };

      // Explicitly stop service -> serviceAutoStart becomes false
      const stopRes = await app.inject({
        method: 'POST',
        url: '/api/service/stop',
        headers: authHeader,
      });
      expect(stopRes.statusCode).toBe(200);
      expect(repository.currentState.serviceAutoStart).toBe(false);

      // Simulated reboot respects explicit stop unless AUTO_START_ENGINE=true
      const skipped = await engineManager.autoStartIfPersistedActive({ envAutoStart: '' });
      expect(skipped.started).toBe(false);
      expect(engineManager.isRunning()).toBe(false);

      // Explicitly start service -> serviceAutoStart becomes true again
      const startRes = await app.inject({
        method: 'POST',
        url: '/api/service/start',
        headers: authHeader,
      });
      expect(startRes.statusCode).toBe(200);
      expect(repository.currentState.serviceAutoStart).toBe(true);
      expect(engineManager.isRunning()).toBe(true);
    } finally {
      await app.close();
    }
  });
});
