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
import { UserAuthStore } from '../data/userAuthStore.js';
import { DiagnosticEngine } from '../diagnostic/diagnosticEngine.js';
import { createServer } from '../server.js';

describe('RBAC Separation (admin vs user), Tenant Account Isolation & WS Log Scoping', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'farmea-rbac-test-'));
  });

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  it('enforces requireAuth/requireAdmin, isolates user accounts/logs/WS per owner, and supports safe role management via /api/admin/*', async () => {
    const secretStore = new InMemorySecretStore();
    const repository = new LocalRepository({
      configFilePath: path.join(tempDir, 'state.json'),
      secretStore,
    });
    await repository.init();
    const registry = createDefaultCommandRegistry();
    await repository.mergeDefaultCommands(registry.createDefaultCommands());

    const userAuthStore = new UserAuthStore({
      filePath: path.join(tempDir, 'users.json'),
      secretStore,
      jwtSecret: 'rbac-test-jwt-secret',
      adminUsername: 'boss_admin',
    });
    await userAuthStore.init();

    const liveLogStore = new LiveLogStore();
    const scheduleStateStore = new ScheduleStateStore();
    const diagnosticEngine = new DiagnosticEngine();

    const app = await createServer({
      repository,
      liveLogStore,
      scheduleStateStore,
      commandRegistry: registry,
      diagnosticEngine,
      userAuthStore,
      serveFrontendStatic: false,
    });

    try {
      // 1) Register Admin (boss_admin) and two normal users (alice, bob)
      const adminReg = await app.inject({
        method: 'POST',
        url: '/api/auth/register',
        payload: { username: 'boss_admin', email: 'boss@farmea.dev', password: 'AdminPassword123' },
      });
      expect(adminReg.statusCode).toBe(201);
      const { token: adminToken, user: adminUser } = adminReg.json() as {
        token: string;
        user: { id: string; username: string; role: string };
      };
      expect(adminUser.role).toBe('admin');

      const aliceReg = await app.inject({
        method: 'POST',
        url: '/api/auth/register',
        payload: { username: 'alice_user', email: 'alice@farmea.dev', password: 'AlicePassword123' },
      });
      expect(aliceReg.statusCode).toBe(201);
      const { token: aliceToken, user: aliceUser } = aliceReg.json() as {
        token: string;
        user: { id: string; username: string; role: string };
      };
      expect(aliceUser.role).toBe('user');

      const bobReg = await app.inject({
        method: 'POST',
        url: '/api/auth/register',
        payload: { username: 'bob_user', email: 'bob@farmea.dev', password: 'BobPassword123' },
      });
      expect(bobReg.statusCode).toBe(201);
      const { token: bobToken, user: bobUser } = bobReg.json() as {
        token: string;
        user: { id: string; username: string; role: string };
      };
      expect(bobUser.role).toBe('user');

      const adminAuth = { authorization: `Bearer ${adminToken}` };
      const aliceAuth = { authorization: `Bearer ${aliceToken}` };
      const bobAuth = { authorization: `Bearer ${bobToken}` };

      // 2) Normal users are strictly blocked (403) from all /api/admin/* endpoints
      for (const route of [
        { method: 'GET' as const, url: '/api/admin/users' },
        { method: 'GET' as const, url: '/api/admin/overview' },
        { method: 'GET' as const, url: '/api/admin/report' },
        { method: 'GET' as const, url: '/api/admin/minigames' },
      ]) {
        const res = await app.inject({ ...route, headers: aliceAuth });
        expect(res.statusCode).toBe(403);
      }

      const aliceRoleHack = await app.inject({
        method: 'PATCH',
        url: `/api/admin/users/${aliceUser.id}/role`,
        headers: aliceAuth,
        payload: { role: 'admin' },
      });
      expect(aliceRoleHack.statusCode).toBe(403);

      // 3) Alice creates her account; Bob creates his own account
      const aliceAccRes = await app.inject({
        method: 'POST',
        url: '/api/accounts',
        headers: aliceAuth,
        payload: {
          id: 'acc-alice-1',
          alias: 'Cuenta Privada Alice',
          channelId: '111000111',
          enabled: true,
          token: 'ALICE_SECRET_DISCORD_TOKEN',
        },
      });
      expect(aliceAccRes.statusCode).toBe(201);

      const bobAccRes = await app.inject({
        method: 'POST',
        url: '/api/accounts',
        headers: bobAuth,
        payload: {
          id: 'acc-bob-1',
          alias: 'Cuenta Privada Bob',
          channelId: '222000222',
          enabled: true,
          token: 'BOB_SECRET_DISCORD_TOKEN',
        },
      });
      expect(bobAccRes.statusCode).toBe(201);

      // 4) Strict tenant isolation: Bob CANNOT read, modify, hijack, or delete Alice's account
      const bobState = await app.inject({ method: 'GET', url: '/api/state', headers: bobAuth });
      expect(bobState.statusCode).toBe(200);
      expect(bobState.json().accounts.map((a: { id: string }) => a.id)).toEqual(['acc-bob-1']);

      const bobPatchAlice = await app.inject({
        method: 'PATCH',
        url: '/api/accounts/acc-alice-1',
        headers: bobAuth,
        payload: { alias: 'Hackeada por Bob' },
      });
      expect(bobPatchAlice.statusCode).toBe(403);

      const bobDeleteAlice = await app.inject({
        method: 'DELETE',
        url: '/api/accounts/acc-alice-1',
        headers: bobAuth,
      });
      expect(bobDeleteAlice.statusCode).toBe(403);

      const bobStealToken = await app.inject({
        method: 'POST',
        url: '/api/accounts/acc-alice-1/token',
        headers: bobAuth,
        payload: { token: 'INJECTED' },
      });
      expect(bobStealToken.statusCode).toBe(403);

      const bobRunAliceCmd = await app.inject({
        method: 'POST',
        url: '/api/accounts/acc-alice-1/commands/mine/run-now',
        headers: bobAuth,
        payload: {},
      });
      expect(bobRunAliceCmd.statusCode).toBe(403);

      // 5) Logs isolation: logs for acc-alice-1 are visible to Alice & Admin, NEVER to Bob
      liveLogStore.append({
        level: 'info',
        source: 'runner',
        accountId: 'acc-alice-1',
        message: 'Secreto operativo de Alice',
      });
      liveLogStore.append({
        level: 'info',
        source: 'runner',
        accountId: 'acc-bob-1',
        message: 'Evento propio de Bob',
      });

      const bobLogsRes = await app.inject({ method: 'GET', url: '/api/logs', headers: bobAuth });
      expect(bobLogsRes.statusCode).toBe(200);
      const bobLogMessages = (bobLogsRes.json().logs as Array<{ message: string }>).map((l) => l.message);
      expect(bobLogMessages).toContain('Evento propio de Bob');
      expect(bobLogMessages).not.toContain('Secreto operativo de Alice');

      // 6) WebSocket /ws scoping: live log for acc-alice-1 reaches Alice & Admin, NEVER Bob
      const address = await app.listen({ port: 0, host: '127.0.0.1' });
      const wsBase = address.replace(/^http/, 'ws');

      const connectWs = (jwt: string) =>
        new Promise<{ ws: WebSocket; received: Array<Record<string, unknown>> }>((resolve, reject) => {
          const received: Array<Record<string, unknown>> = [];
          const ws = new WebSocket(`${wsBase}/ws?token=${encodeURIComponent(jwt)}`);
          ws.on('message', (raw) => {
            try {
              received.push(JSON.parse(String(raw)) as Record<string, unknown>);
            } catch {
              // ignore
            }
          });
          ws.on('open', () => resolve({ ws, received }));
          ws.on('error', reject);
        });

      const [aliceSocket, bobSocket, adminSocket] = await Promise.all([
        connectWs(aliceToken),
        connectWs(bobToken),
        connectWs(adminToken),
      ]);

      try {
        await new Promise((r) => setTimeout(r, 80));
        liveLogStore.append({
          level: 'success',
          source: 'minigames',
          accountId: 'acc-alice-1',
          message: 'Log WS exclusivo de Alice',
        });
        await new Promise((r) => setTimeout(r, 80));

        const hasWsLog = (items: Array<Record<string, unknown>>, msg: string) =>
          items.some(
            (item) =>
              item.type === 'log' &&
              (item.entry as { message?: string } | undefined)?.message === msg,
          );

        expect(hasWsLog(aliceSocket.received, 'Log WS exclusivo de Alice')).toBe(true);
        expect(hasWsLog(adminSocket.received, 'Log WS exclusivo de Alice')).toBe(true);
        expect(hasWsLog(bobSocket.received, 'Log WS exclusivo de Alice')).toBe(false);
      } finally {
        aliceSocket.ws.close();
        bobSocket.ws.close();
        adminSocket.ws.close();
      }

      // 7) Admin exclusive routes: GET /api/admin/users & PATCH /api/admin/users/:id/role
      const adminUsersRes = await app.inject({
        method: 'GET',
        url: '/api/admin/users',
        headers: adminAuth,
      });
      expect(adminUsersRes.statusCode).toBe(200);
      const adminUsersRaw = adminUsersRes.body;
      expect(adminUsersRaw).not.toContain('passwordHash');
      expect(adminUsersRaw).not.toContain('ALICE_SECRET_DISCORD_TOKEN');
      expect(adminUsersRaw).not.toContain('BOB_SECRET_DISCORD_TOKEN');
      expect(adminUsersRes.json().totalUsers).toBe(3);

      // Admin cannot demote themselves
      const selfDemote = await app.inject({
        method: 'PATCH',
        url: `/api/admin/users/${adminUser.id}/role`,
        headers: adminAuth,
        payload: { role: 'user' },
      });
      expect(selfDemote.statusCode).toBe(400);

      // Admin promotes Bob -> admin, then demotes Bob -> user
      const promoteBob = await app.inject({
        method: 'PATCH',
        url: `/api/admin/users/${bobUser.id}/role`,
        headers: adminAuth,
        payload: { role: 'admin' },
      });
      expect(promoteBob.statusCode).toBe(200);
      expect(promoteBob.json().user.role).toBe('admin');

      const demoteBob = await app.inject({
        method: 'PATCH',
        url: `/api/admin/users/${bobUser.id}/role`,
        headers: adminAuth,
        payload: { role: 'user' },
      });
      expect(demoteBob.statusCode).toBe(200);
      expect(demoteBob.json().user.role).toBe('user');
    } finally {
      await app.close();
    }
  });
});
