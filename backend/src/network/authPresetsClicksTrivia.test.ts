import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MinigameDictionaryStore } from '../commands/minigames/minigame-answers.js';
import {
  MinigameAutoResponder,
  SOTANO_TRIVIA_COMMAND_ID,
} from '../commands/minigames/minigameCommand.js';
import type { LiveMessageEvent } from '../core/commandContext.js';
import { createDefaultCommandRegistry } from '../core/commandRegistry.js';
import type { BotMessage, DiscordButtonComponent } from '../core/interactionHelper.js';
import { LiveLogStore } from '../data/liveLogStore.js';
import { LocalRepository } from '../data/localRepository.js';
import type { AccountProfile } from '../data/models.js';
import { PresetStore, generateBase62ShortCode } from '../data/presetStore.js';
import { ScheduleStateStore } from '../data/scheduleStateStore.js';
import { InMemorySecretStore } from '../data/secureStorage.js';
import { UserAuthStore, signJwt, verifyJwt } from '../data/userAuthStore.js';
import { DiagnosticEngine } from '../diagnostic/diagnosticEngine.js';
import { createServer } from '../server.js';
import { HybridAutoRepairManager } from './autoRepairManager.js';
import { DiscordAccountEngine } from './discordAccountEngine.js';
import { EngineManager } from './engineManager.js';
import { ExtraLifeManager } from './extraLifeManager.js';
import { GolemManager } from './golemManager.js';
import {
  DISCORD_INTERACTIONS_URL,
  NetworkInteractionHelper,
} from './interactionHelper.js';
import { NetworkMissionManager } from './missionManager.js';

function makeAccount(overrides: Partial<AccountProfile> = {}): AccountProfile {
  return {
    id: 'acc-1',
    alias: 'Cuenta Principal',
    channelId: 'chan-main-1',
    enabled: true,
    isDonor: false,
    pausedByCaptcha: false,
    commandOverrides: {},
    customCommands: [],
    ...overrides,
  };
}

describe('JWT Auth, Base62 Presets, Strict Button Click Confirmation & Trivia Auto-Answer', () => {
  let tempDir: string;
  let secretStore: InMemorySecretStore;
  let repository: LocalRepository;
  let liveLogStore: LiveLogStore;
  let scheduleStateStore: ScheduleStateStore;
  let diagnosticEngine: DiagnosticEngine;
  let engineManager: EngineManager | null = null;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sotano-full-suite-'));
    secretStore = new InMemorySecretStore();
    repository = new LocalRepository({
      configFilePath: path.join(tempDir, 'state.json'),
      secretStore,
    });
    await repository.init();
    liveLogStore = new LiveLogStore();
    scheduleStateStore = new ScheduleStateStore();
    diagnosticEngine = new DiagnosticEngine();
  });

  afterEach(async () => {
    if (engineManager) {
      await engineManager.stopService();
      engineManager = null;
    }
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it('1) generates collision-free Base62 short codes and shares/imports presets without leaking Discord tokens', async () => {
    // Direct Base62 format + forced-collision test
    const sampleCode = generateBase62ShortCode(4);
    expect(sampleCode).toMatch(/^SOT-[0-9A-Za-z]{4}$/);

    // Force first two calls to return identical bytes so PresetStore must resolve collision cleanly
    let callIdx = 0;
    const deterministicBytes = (size: number) => {
      callIdx += 1;
      if (callIdx <= 2) {
        return Buffer.alloc(size, 5); // Same code candidate twice
      }
      return Buffer.alloc(size, (callIdx * 7) % 240);
    };

    const presetStore = new PresetStore({
      filePath: path.join(tempDir, 'presets.json'),
      randomBytesFn: deterministicBytes,
    });
    await presetStore.init();

    const registry = createDefaultCommandRegistry();
    await repository.mergeDefaultCommands(registry.createDefaultCommands());
    await repository.updateState((s) => ({
      ...s,
      dryRun: true,
      accounts: [makeAccount({ id: 'acc-owner', channelId: 'chan-owner-99' })],
      casino: { ...s.casino, betAmount: 2500 },
      commands: s.commands.map((c) =>
        c.id === 'mine' ? { ...c, enabled: true, intervalSec: 33 } : c,
      ),
    }));
    await repository.setAccountToken('acc-owner', 'SUPER_SECRET_DISCORD_TOKEN_DO_NOT_LEAK');

    const p1 = await presetStore.sharePreset(repository.currentState, { name: 'Config Alpha' });
    const p2 = await presetStore.sharePreset(repository.currentState, { name: 'Config Beta' });
    expect(p1.code).toMatch(/^SOT-[0-9A-Za-z]{4,}$/);
    expect(p2.code).toMatch(/^SOT-[0-9A-Za-z]{4,}$/);
    expect(p1.code).not.toBe(p2.code); // Collision resolved!

    // Verify 500 Base62 codes generated without collisions + 20 persisted presets
    const seenGenerated = new Set<string>();
    for (let i = 0; i < 500; i += 1) {
      const code = generateBase62ShortCode(4);
      expect(code).toMatch(/^SOT-[0-9A-Za-z]{4}$/);
      seenGenerated.add(code);
    }
    expect(seenGenerated.size).toBe(500);

    const randomStore = new PresetStore({ filePath: path.join(tempDir, 'presets-bulk.json') });
    await randomStore.init();
    const seenPersisted = new Set<string>();
    for (let i = 0; i < 20; i += 1) {
      const created = await randomStore.sharePreset(repository.currentState);
      expect(seenPersisted.has(created.code)).toBe(false);
      seenPersisted.add(created.code);
    }

    // Verify presets.json NEVER contains the sensitive Discord token
    const diskRaw = await fs.readFile(path.join(tempDir, 'presets.json'), 'utf8');
    expect(diskRaw).not.toContain('SUPER_SECRET_DISCORD_TOKEN_DO_NOT_LEAK');
    expect(diskRaw).not.toContain('acc-owner');

    // End-to-end HTTP share & import via server, verifying engine dueTimes recalculation & account preservation
    engineManager = new EngineManager({
      repository,
      liveLogStore,
      scheduleStateStore,
      commandRegistry: registry,
      diagnosticEngine,
    });
    await engineManager.startService();

    const app = await createServer({
      repository,
      liveLogStore,
      scheduleStateStore,
      commandRegistry: registry,
      diagnosticEngine,
      engineManager,
      presetStore,
      serveFrontendStatic: false,
    });

    try {
      const regRes = await app.inject({
        method: 'POST',
        url: '/api/auth/register',
        payload: { username: 'preset_owner', password: 'password123' },
      });
      const authHeaders = {
        Authorization: `Bearer ${(regRes.json() as { token: string }).token}`,
      };

      const shareRes = await app.inject({
        method: 'POST',
        url: '/api/presets/share',
        headers: authHeaders,
        payload: { name: 'Mi Preset Rápido' },
      });
      expect(shareRes.statusCode).toBe(201);
      const shareBody = shareRes.json() as {
        ok: boolean;
        code: string;
        preset: { includesSecrets: false };
      };
      expect(shareBody.ok).toBe(true);
      expect(shareBody.code).toMatch(/^SOT-[0-9A-Za-z]{4,}$/);
      expect(shareBody.preset.includesSecrets).toBe(false);

      // Mutate local state to a different betAmount & mine interval
      await repository.updateState((s) => ({
        ...s,
        casino: { ...s.casino, betAmount: 100 },
        commands: s.commands.map((c) =>
          c.id === 'mine' ? { ...c, enabled: true, intervalSec: 600 } : c,
        ),
      }));
      await engineManager.syncWithState({ forceAll: true });

      const beforeImport = Date.now();
      const importRes = await app.inject({
        method: 'POST',
        url: '/api/presets/import',
        headers: authHeaders,
        payload: { code: shareBody.code },
      });
      expect(importRes.statusCode).toBe(200);

      // Config restored to betAmount=2500 and mine intervalSec=33 while preserving account & token
      expect(repository.currentState.casino.betAmount).toBe(2500);
      expect(repository.currentState.commands.find((c) => c.id === 'mine')?.intervalSec).toBe(33);
      expect(repository.currentState.accounts[0]?.id).toBe('acc-owner');
      expect(await repository.getAccountToken('acc-owner')).toBe(
        'SUPER_SECRET_DISCORD_TOKEN_DO_NOT_LEAK',
      );

      // Engine dueTime recalculated immediately to ~33s (not 600s)
      const nextMine = scheduleStateStore.getNextRun('acc-owner', 'mine');
      expect(nextMine).not.toBeNull();
      const deltaMs = nextMine! - beforeImport;
      expect(deltaMs).toBeGreaterThanOrEqual(31_000);
      expect(deltaMs).toBeLessThanOrEqual(35_000);
    } finally {
      await app.close();
    }
  });

  it('2) confirms button clicks via HTTP 204 + MESSAGE_UPDATE, logs to LiveLogStore, retries once on failure/timeout, and logs failures to DiagnosticEngine', async () => {
    const baseMsg: BotMessage = {
      id: 'crime-msg-42',
      channelId: 'chan-main-1',
      guildId: 'guild-1',
      authorId: '429457053791158281',
      content: '¿Qué crimen deseas cometer?',
      components: [
        {
          type: 1,
          components: [
            {
              type: 2,
              style: 1,
              label: 'Saquear barco',
              custom_id: 'nk:crime:barco',
              disabled: false,
            },
          ],
        },
      ],
    };
    const btn: DiscordButtonComponent = {
      type: 2,
      style: 1,
      label: 'Saquear barco',
      custom_id: 'nk:crime:barco',
      disabled: false,
    };

    // Case A: HTTP 204 + MESSAGE_UPDATE confirms on first try & logs exact confirmation in LiveLogStore
    const listenersA = new Set<(event: LiveMessageEvent) => void>();
    const fetchA = vi.fn(async () => {
      setTimeout(() => {
        for (const l of listenersA) {
          l({
            type: 'MESSAGE_UPDATE',
            message: {
              ...baseMsg,
              content: 'Resultado en 5 segundos...',
              components: [
                {
                  type: 1,
                  components: [{ ...btn, disabled: true }],
                },
              ],
            },
          });
        }
      }, 10);
      return { ok: true, status: 204, text: async () => '' };
    });

    const helperA = new NetworkInteractionHelper({
      fetchFn: fetchA,
      liveLogStore,
      diagnosticEngine,
      clickConfirmationTimeoutMs: 150,
    });
    helperA.setSessionId('acc-1', 'sess-confirm-1');

    const resA = await helperA.clickButtonWithConfirmation({
      accountId: 'acc-1',
      token: 'tok-1',
      message: baseMsg,
      button: btn,
      subscribeMessageEvents: (h) => {
        listenersA.add(h);
        return () => listenersA.delete(h);
      },
    });

    expect(resA.confirmed).toBe(true);
    expect(resA.httpStatus).toBe(204);
    expect(resA.attempts).toBe(1);
    expect(fetchA).toHaveBeenCalledTimes(1);
    expect(
      liveLogStore
        .getLogs()
        .some((l) => l.message === 'Botón "Saquear barco" presionado y confirmado [HTTP 204]'),
    ).toBe(true);

    // Case B: Attempt 1 fails HTTP 500 -> retries once -> Attempt 2 succeeds HTTP 204 + MESSAGE_UPDATE
    const listenersB = new Set<(event: LiveMessageEvent) => void>();
    let callCountB = 0;
    const fetchB = vi.fn(async () => {
      callCountB += 1;
      if (callCountB === 1) {
        return { ok: false, status: 500, text: async () => 'Internal Server Error' };
      }
      setTimeout(() => {
        for (const l of listenersB) {
          l({
            type: 'MESSAGE_UPDATE',
            message: {
              ...baseMsg,
              content: '¡Éxito saqueando el barco!',
              components: [],
            },
          });
        }
      }, 10);
      return { ok: true, status: 204, text: async () => '' };
    });

    const helperB = new NetworkInteractionHelper({
      fetchFn: fetchB,
      liveLogStore,
      diagnosticEngine,
      clickConfirmationTimeoutMs: 150,
    });
    helperB.setSessionId('acc-1', 'sess-confirm-2');

    const resB = await helperB.clickButtonWithConfirmation({
      accountId: 'acc-1',
      token: 'tok-1',
      message: baseMsg,
      button: btn,
      subscribeMessageEvents: (h) => {
        listenersB.add(h);
        return () => listenersB.delete(h);
      },
    });

    expect(resB.confirmed).toBe(true);
    expect(resB.httpStatus).toBe(204);
    expect(resB.attempts).toBe(2);
    expect(fetchB).toHaveBeenCalledTimes(2);

    // Case C: HTTP 204 but NO MESSAGE_UPDATE -> retries once, then reports custom_id + HTTP 204 to DiagnosticEngine
    const diagC = new DiagnosticEngine();
    const fetchC = vi.fn(async () => ({ ok: true, status: 204, text: async () => '' }));
    const helperC = new NetworkInteractionHelper({
      fetchFn: fetchC,
      liveLogStore,
      diagnosticEngine: diagC,
      clickConfirmationTimeoutMs: 40,
    });
    helperC.setSessionId('acc-1', 'sess-confirm-3');

    const resC = await helperC.clickButtonWithConfirmation({
      accountId: 'acc-1',
      token: 'tok-1',
      message: baseMsg,
      button: btn,
      subscribeMessageEvents: () => () => undefined,
    });

    expect(resC.confirmed).toBe(false);
    expect(resC.attempts).toBe(2);
    expect(fetchC).toHaveBeenCalledTimes(2);
    expect(diagC.size).toBe(1);
    const t3 = diagC.generateTerminal3Report();
    expect(t3).toContain('nk:crime:barco');
    expect(t3).toContain('HTTP 204');
  });

  it('3) detects *trivia, reads minigame-answers.json, answers via chat OR clicks matching option button with strict confirmation', async () => {
    const sotanoBotId = '999111222333444555';
    const customJsonPath = path.join(tempDir, 'minigame-answers.json');
    const dictStore = new MinigameDictionaryStore({
      filePath: customJsonPath,
      initialDictionary: {
        trivia: {
          '¿Cuál es el planeta más grande del sistema solar?': 'Júpiter',
          '¿En qué año llegó el hombre a la Luna?': '1969',
        },
        emoji: {},
        pelicula: {},
        anime: {},
      },
    });
    // Persist editable JSON & add a new entry dynamically
    await dictStore.upsertEntry('trivia', '¿Cuál es el metal líquido a temperatura ambiente?', 'Mercurio');
    const savedJson = JSON.parse(await fs.readFile(customJsonPath, 'utf8')) as {
      trivia: Record<string, string>;
    };
    expect(savedJson.trivia['¿Cuál es el metal líquido a temperatura ambiente?']).toBe('Mercurio');

    const registry = createDefaultCommandRegistry();
    await repository.mergeDefaultCommands(registry.createDefaultCommands());
    await repository.updateState((s) => ({
      ...s,
      dryRun: false,
      settings: {
        ...s.settings,
        sotanoBotId,
        allowedBotIds: ['429457053791158281', sotanoBotId],
      },
      accounts: [makeAccount({ id: 'acc-triv', channelId: 'chan-triv' })],
      commands: s.commands.map((c) =>
        c.id === SOTANO_TRIVIA_COMMAND_ID ? { ...c, enabled: true } : c,
      ),
    }));
    await repository.setAccountToken('acc-triv', 'tok-triv');

    const sentChat: string[] = [];
    const clickedCustomIds: string[] = [];
    let engineRef: DiscordAccountEngine | null = null;

    const mockFetch = vi.fn(async (url: string, init?: { body?: string }) => {
      if (url === DISCORD_INTERACTIONS_URL && init?.body) {
        const body = JSON.parse(init.body) as { data: { custom_id: string }; message_id: string };
        clickedCustomIds.push(body.data.custom_id);
        // Simulate Discord MESSAGE_UPDATE confirming the trivia option button click
        setTimeout(() => {
          void engineRef?.handleDispatchEvent('MESSAGE_UPDATE', {
            id: body.message_id,
            channel_id: 'chan-triv',
            author: { id: sotanoBotId },
            content: '¡Correcto! Ganaste el punto de trivia.',
            embeds: [],
            components: [],
          });
        }, 10);
        return { ok: true, status: 204, text: async () => '' };
      }
      if (url.endsWith('/messages') && init?.body) {
        const body = JSON.parse(init.body) as { content: string };
        sentChat.push(body.content);
      }
      return { ok: true, status: 200, text: async () => JSON.stringify({ id: 'sent-1', channel_id: 'chan-triv', content: 'ok' }) };
    });

    const interactionHelper = new NetworkInteractionHelper({
      fetchFn: mockFetch,
      liveLogStore,
      diagnosticEngine,
      clickConfirmationTimeoutMs: 250,
    });
    interactionHelper.setSessionId('acc-triv', 'sess-triv-1');

    const engine = new DiscordAccountEngine({
      accountId: 'acc-triv',
      repository,
      liveLogStore,
      scheduleStateStore,
      commandRegistry: registry,
      interactionHelper,
      autoRepairManager: new HybridAutoRepairManager(),
      golemManager: new GolemManager(),
      extraLifeManager: new ExtraLifeManager(),
      missionManager: new NetworkMissionManager({ diagnosticEngine }),
      diagnosticEngine,
      minigameResponder: new MinigameAutoResponder({ dictionaryStore: dictStore }),
      fetchFn: mockFetch,
      typingDelayMsRange: [0, 0],
    });
    engineRef = engine;

    // A) Chat-based trivia (Markdown + unaccented question in embed.fields) -> answers immediately in chat
    await engine.handleDispatchEvent('MESSAGE_CREATE', {
      id: 'triv-chat-1',
      channel_id: 'chan-triv',
      guild_id: 'guild-triv',
      author: { id: sotanoBotId },
      content: '',
      embeds: [
        {
          title: '**Trivia — EL SÓTANO**',
          fields: [
            {
              name: 'Pregunta',
              value: '**¿Cual es el metal liquido a temperatura ambiente?**',
            },
          ],
        },
      ],
      components: [],
    });

    expect(sentChat).toEqual(['Mercurio']);

    // B) Button-based trivia -> finds matching label ("B) Júpiter"), clicks & confirms via HTTP 204 + MESSAGE_UPDATE
    await engine.handleDispatchEvent('MESSAGE_CREATE', {
      id: 'triv-btn-2',
      channel_id: 'chan-triv',
      guild_id: 'guild-triv',
      author: { id: sotanoBotId },
      content: '',
      embeds: [
        {
          title: '🧠 Trivia',
          description: '¿Cuál es el planeta más grande del sistema solar?',
        },
      ],
      components: [
        {
          type: 1,
          components: [
            { type: 2, style: 1, label: 'A) Marte', custom_id: 'sotano:trivia:opt_a', disabled: false },
            { type: 2, style: 1, label: 'B) Júpiter', custom_id: 'sotano:trivia:opt_b', disabled: false },
            { type: 2, style: 1, label: 'C) Saturno', custom_id: 'sotano:trivia:opt_c', disabled: false },
          ],
        },
      ],
    });

    expect(clickedCustomIds).toEqual(['sotano:trivia:opt_b']);
    expect(sentChat).toEqual(['Mercurio']); // Did not spam chat since button matched!
    expect(
      liveLogStore
        .getLogs()
        .some((l) => l.message === 'Botón "B) Júpiter" presionado y confirmado [HTTP 204]'),
    ).toBe(true);
  });

  it('4) registers/logs in users with HS256 JWT and persists per-user Discord accounts, encrypted tokens, and settings', async () => {
    const tokenTest = signJwt({ sub: 'u1', username: 'alice' }, 'test-secret', 3600);
    const verified = verifyJwt(tokenTest, 'test-secret');
    expect(verified?.sub).toBe('u1');
    expect(verified?.username).toBe('alice');
    expect(verifyJwt(tokenTest, 'wrong-secret')).toBeNull();

    const userAuthStore = new UserAuthStore({
      filePath: path.join(tempDir, 'users.json'),
      secretStore,
      jwtSecret: 'unit-test-jwt-secret',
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
      // Register Alice
      const regAlice = await app.inject({
        method: 'POST',
        url: '/api/auth/register',
        payload: { username: 'alice', password: 'password123', email: 'alice@example.com' },
      });
      expect(regAlice.statusCode).toBe(201);
      const aliceData = regAlice.json() as { token: string; user: { id: string; username: string } };
      expect(aliceData.token.split('.')).toHaveLength(3);

      // Alice adds a Discord account + encrypted token
      const addAcc = await app.inject({
        method: 'POST',
        url: '/api/accounts',
        headers: { Authorization: `Bearer ${aliceData.token}` },
        payload: {
          id: 'alice-discord-1',
          alias: 'Discord Alice',
          channelId: 'chan-alice-123',
          enabled: true,
          isDonor: false,
          pausedByCaptcha: false,
          commandOverrides: {},
          customCommands: [],
          token: 'ALICE_ENCRYPTED_TOKEN_XYZ',
        },
      });
      expect(addAcc.statusCode).toBe(201);

      // Register Bob (separate isolated profile)
      const regBob = await app.inject({
        method: 'POST',
        url: '/api/auth/register',
        payload: { username: 'bob', password: 'password456' },
      });
      expect(regBob.statusCode).toBe(201);
      const bobData = regBob.json() as { token: string; accounts: AccountProfile[] };
      expect(bobData.accounts).toHaveLength(0);

      // Invalid JWT rejected with 401
      const invalidReq = await app.inject({
        method: 'GET',
        url: '/api/state',
        headers: { Authorization: 'Bearer invalid.jwt.token' },
      });
      expect(invalidReq.statusCode).toBe(401);

      // Alice logs back in (e.g. new device) -> her Discord account & encrypted token are restored!
      const loginAlice = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { username: 'alice', password: 'password123' },
      });
      expect(loginAlice.statusCode).toBe(200);
      const restored = loginAlice.json() as {
        accounts: Array<{ id: string; channelId: string; hasToken: boolean }>;
      };
      expect(restored.accounts).toHaveLength(1);
      expect(restored.accounts[0]).toMatchObject({
        id: 'alice-discord-1',
        channelId: 'chan-alice-123',
        hasToken: true,
      });
      expect(await repository.getAccountToken('alice-discord-1')).toBe('ALICE_ENCRYPTED_TOKEN_XYZ');
    } finally {
      await app.close();
    }
  });
});
