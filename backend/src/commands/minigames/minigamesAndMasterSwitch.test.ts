import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createCommandContext, type LiveMessageEvent } from '../../core/commandContext.js';
import { createDefaultCommandRegistry } from '../../core/commandRegistry.js';
import { InteractionHelper, type BotMessage } from '../../core/interactionHelper.js';
import { DefaultAutoRepairManager, DefaultMissionManager } from '../../core/managers.js';
import { LiveLogStore } from '../../data/liveLogStore.js';
import { LocalRepository } from '../../data/localRepository.js';
import {
  BotCommandSchema,
  inferBotTarget,
  type AccountProfile,
  type BotCommand,
} from '../../data/models.js';
import { ScheduleStateStore } from '../../data/scheduleStateStore.js';
import { InMemorySecretStore } from '../../data/secureStorage.js';
import { DiagnosticEngine } from '../../diagnostic/diagnosticEngine.js';
import { HybridAutoRepairManager } from '../../network/autoRepairManager.js';
import { DiscordAccountEngine } from '../../network/discordAccountEngine.js';
import { EngineManager } from '../../network/engineManager.js';
import { ExtraLifeManager } from '../../network/extraLifeManager.js';
import { GolemManager } from '../../network/golemManager.js';
import { NetworkInteractionHelper } from '../../network/interactionHelper.js';
import { NetworkMissionManager } from '../../network/missionManager.js';
import { createServer } from '../../server.js';
import {
  MINIGAME_ANSWERS,
  detectMinigameType,
  findMinigameAnswer,
} from './minigame-answers.js';
import {
  MinigameAutoResponder,
  SOTANO_ANIME_COMMAND_ID,
  SOTANO_EMOJI_COMMAND_ID,
  SOTANO_PELICULA_COMMAND_ID,
  SOTANO_TRIVIA_COMMAND_ID,
  SotanoAnimeCommandModule,
  SotanoEmojiCommandModule,
  SotanoPeliculaCommandModule,
  SotanoTriviaCommandModule,
} from './minigameCommand.js';

function makeAccount(overrides: Partial<AccountProfile> = {}): AccountProfile {
  return {
    id: 'acc-mg',
    alias: 'Cuenta Minijuegos',
    channelId: 'chan-sotano-mg',
    enabled: true,
    isDonor: false,
    pausedByCaptcha: false,
    commandOverrides: {},
    customCommands: [],
    ...overrides,
  };
}

describe('Minijuegos Estáticos (*trivia, *emoji, *pelicula, *anime) & Interruptores Maestros', () => {
  let tempDir: string;
  let repository: LocalRepository;
  let liveLogStore: LiveLogStore;
  let scheduleStateStore: ScheduleStateStore;
  let diagnosticEngine: DiagnosticEngine;
  let engineManager: EngineManager | null = null;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sotano-mg-master-test-'));
    repository = new LocalRepository({
      configFilePath: path.join(tempDir, 'state.json'),
      secretStore: new InMemorySecretStore(),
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

  it('1) static dictionary matches exact trivia, emoji (with/without spaces), pelicula, and anime prompts', () => {
    expect(Object.keys(MINIGAME_ANSWERS.trivia).length).toBeGreaterThanOrEqual(20);
    expect(Object.keys(MINIGAME_ANSWERS.emoji).length).toBeGreaterThanOrEqual(20);
    expect(Object.keys(MINIGAME_ANSWERS.pelicula).length).toBeGreaterThanOrEqual(15);
    expect(Object.keys(MINIGAME_ANSWERS.anime).length).toBeGreaterThanOrEqual(15);

    const triviaMsg: BotMessage = {
      id: 'mg-t1',
      channelId: 'chan-sotano-mg',
      content: '',
      embeds: [
        {
          title: '🧠 Trivia — EL SÓTANO',
          description: '**¿Cuál es el planeta más grande del sistema solar?**\nTienes 20 segundos.',
        },
      ],
    };
    expect(detectMinigameType(triviaMsg)).toBe('trivia');
    expect(findMinigameAnswer(triviaMsg)?.answer).toBe('Júpiter');

    const emojiMsg: BotMessage = {
      id: 'mg-e1',
      channelId: 'chan-sotano-mg',
      content: '',
      embeds: [
        {
          title: '😀 Adivina por Emoji',
          description: '🦁 👑 — Tienes 20s para responder',
        },
      ],
    };
    expect(detectMinigameType(emojiMsg)).toBe('emoji');
    expect(findMinigameAnswer(emojiMsg)?.answer).toBe('El Rey León');

    const peliculaMsg: BotMessage = {
      id: 'mg-p1',
      channelId: 'chan-sotano-mg',
      content: '',
      embeds: [
        {
          title: '🎬 Adivina la Película',
          description:
            'Un programador descubre que el mundo real es una simulación controlada por máquinas',
        },
      ],
    };
    expect(detectMinigameType(peliculaMsg)).toBe('pelicula');
    expect(findMinigameAnswer(peliculaMsg)?.answer).toBe('Matrix');

    const animeMsg: BotMessage = {
      id: 'mg-a1',
      channelId: 'chan-sotano-mg',
      content: '',
      embeds: [
        {
          title: '⛩️ Adivina el Anime',
          description:
            'Un estudiante encuentra un cuaderno que mata a cualquier persona cuyo nombre escriba en él',
        },
      ],
    };
    expect(detectMinigameType(animeMsg)).toBe('anime');
    expect(findMinigameAnswer(animeMsg)?.answer).toBe('Death Note');
  });

  it('2) responds immediately on MESSAGE_CREATE and MESSAGE_UPDATE without duplicates and logs unknown questions to DiagnosticEngine (Terminal 3)', async () => {
    const sotanoBotId = '777888999000111222';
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
      accounts: [makeAccount()],
      commands: s.commands.map((c) =>
        [
          SOTANO_TRIVIA_COMMAND_ID,
          SOTANO_EMOJI_COMMAND_ID,
          SOTANO_PELICULA_COMMAND_ID,
          SOTANO_ANIME_COMMAND_ID,
        ].includes(c.id)
          ? { ...c, enabled: true }
          : c,
      ),
    }));
    await repository.setAccountToken('acc-mg', 'mock-token');

    const sentMessages: Array<{ channelId: string; content: string }> = [];
    const mockFetch = vi.fn(async (url: string, init?: { body?: string }) => {
      if (url.endsWith('/messages') && init?.body) {
        const parsed = JSON.parse(init.body) as { content: string };
        const channelMatch = url.match(/channels\/([^/]+)\/messages/);
        sentMessages.push({
          channelId: channelMatch?.[1] ?? '',
          content: parsed.content,
        });
      }
      return { ok: true, status: 200, text: async () => JSON.stringify({ id: 'sent-ans', channel_id: 'chan-sotano-mg', content: 'ok' }) };
    });

    const responder = new MinigameAutoResponder();
    const engine = new DiscordAccountEngine({
      accountId: 'acc-mg',
      repository,
      liveLogStore,
      scheduleStateStore,
      commandRegistry: registry,
      interactionHelper: new NetworkInteractionHelper({ fetchFn: mockFetch }),
      autoRepairManager: new HybridAutoRepairManager(),
      golemManager: new GolemManager(),
      extraLifeManager: new ExtraLifeManager(),
      missionManager: new NetworkMissionManager({ diagnosticEngine }),
      diagnosticEngine,
      minigameResponder: responder,
      fetchFn: mockFetch,
      typingDelayMsRange: [0, 0],
    });

    // A) Known trivia question arrives on MESSAGE_CREATE
    await engine.handleDispatchEvent('MESSAGE_CREATE', {
      id: 'sotano-trivia-msg-1',
      channel_id: 'chan-sotano-mg',
      author: { id: sotanoBotId },
      content: '',
      embeds: [
        {
          title: 'Trivia',
          description: '¿Cuál es la capital de Japón?',
        },
      ],
    });

    // Same message edited via MESSAGE_UPDATE must NOT send a duplicate answer
    await engine.handleDispatchEvent('MESSAGE_UPDATE', {
      id: 'sotano-trivia-msg-1',
      channel_id: 'chan-sotano-mg',
      author: { id: sotanoBotId },
      content: '',
      embeds: [
        {
          title: 'Trivia (15s restantes)',
          description: '¿Cuál es la capital de Japón?',
        },
      ],
    });

    expect(sentMessages).toEqual([{ channelId: 'chan-sotano-mg', content: 'Tokio' }]);

    // B) Known emoji clue arrives via MESSAGE_UPDATE
    await engine.handleDispatchEvent('MESSAGE_UPDATE', {
      id: 'sotano-emoji-msg-2',
      channel_id: 'chan-sotano-mg',
      author: { id: sotanoBotId },
      content: '',
      embeds: [
        {
          title: 'Adivina el Emoji',
          description: '🚢 ❄️ 💔',
        },
      ],
    });
    expect(sentMessages).toHaveLength(2);
    expect(sentMessages[1]?.content).toBe('Titanic');

    // C) Unknown question from SótanoBotAPP is logged to DiagnosticEngine (Terminal 3)
    await engine.handleDispatchEvent('MESSAGE_CREATE', {
      id: 'sotano-trivia-unknown-3',
      channel_id: 'chan-sotano-mg',
      author: { id: sotanoBotId },
      content: '',
      embeds: [
        {
          title: 'Trivia — EL SÓTANO',
          description: '¿En qué año se fundó la Universidad de Salamanca?',
        },
      ],
    });

    expect(sentMessages).toHaveLength(2); // No guessed answer sent
    expect(diagnosticEngine.size).toBe(1);
    const terminal3 = diagnosticEngine.generateTerminal3Report();
    expect(terminal3).toContain('minigames:trivia');
    expect(terminal3).toContain('Universidad de Salamanca');
  });

  it('3) active command modules (*trivia, *emoji, *pelicula, *anime) subscribe to live events and answer within timeout', async () => {
    const triviaMod = new SotanoTriviaCommandModule({ roundTimeoutMs: 2_000 });
    const emojiMod = new SotanoEmojiCommandModule({ roundTimeoutMs: 2_000 });
    const peliculaMod = new SotanoPeliculaCommandModule({ roundTimeoutMs: 2_000 });
    const animeMod = new SotanoAnimeCommandModule({ roundTimeoutMs: 2_000 });

    expect(triviaMod.defaultCommand().botTarget).toBe('Sotano');
    expect(emojiMod.defaultCommand().botTarget).toBe('Sotano');
    expect(peliculaMod.defaultCommand().botTarget).toBe('Sotano');
    expect(animeMod.defaultCommand().botTarget).toBe('Sotano');

    const sent: string[] = [];
    const listeners = new Set<(event: LiveMessageEvent) => void>();
    const context = createCommandContext({
      account: makeAccount(),
      command: animeMod.defaultCommand(),
      repository,
      liveLogStore,
      diagnosticEngine,
      interactionHelper: new InteractionHelper(),
      autoRepairManager: new DefaultAutoRepairManager(),
      missionManager: new DefaultMissionManager(),
      sendMessage: async (content) => {
        sent.push(content);
        if (content === '*anime') {
          queueMicrotask(() => {
            for (const listener of listeners) {
              listener({
                type: 'MESSAGE_CREATE',
                message: {
                  id: 'active-anime-1',
                  channelId: 'chan-sotano-mg',
                  content: '',
                  embeds: [
                    {
                      title: 'Anime',
                      description: 'Un héroe calvo derrota a cualquier enemigo de un solo golpe',
                    },
                  ],
                },
              });
            }
          });
        }
        return null;
      },
      waitForNekotinaResponse: async () => null,
      subscribeToMessageEvents: (handler) => {
        listeners.add(handler);
        return () => listeners.delete(handler);
      },
    });

    const result = await animeMod.execute(context);
    expect(result.status).toBe('ok');
    expect(result.metadata?.answered).toBe(true);
    expect(result.metadata?.answer).toBe('One Punch Man');
    expect(sent).toEqual(['*anime', 'One Punch Man']);
  });

  it('4) categorizes botTarget automatically for all registered and custom commands', () => {
    const registry = createDefaultCommandRegistry();
    const defaults = registry.createDefaultCommands();

    for (const cmd of defaults) {
      expect(cmd.botTarget === 'Nekotina' || cmd.botTarget === 'Sotano').toBe(true);
    }

    const byId = new Map<string, BotCommand>(defaults.map((c) => [c.id, c]));
    expect(byId.get('mine')?.botTarget).toBe('Nekotina');
    expect(byId.get('neko-chop')?.botTarget).toBe('Nekotina');
    expect(byId.get('spaceman')?.botTarget).toBe('Sotano');
    expect(byId.get('sotano-work')?.botTarget).toBe('Sotano');
    expect(byId.get('sotano-trivia')?.botTarget).toBe('Sotano');
    expect(byId.get('sotano-emoji')?.botTarget).toBe('Sotano');
    expect(byId.get('sotano-pelicula')?.botTarget).toBe('Sotano');
    expect(byId.get('sotano-anime')?.botTarget).toBe('Sotano');

    // Legacy command payload without explicit botTarget infers properly via BotCommandSchema
    const legacySotano = BotCommandSchema.parse({
      id: 'custom-star',
      name: 'Trabajo custom',
      commandText: '*work',
      intervalSec: 300,
    });
    expect(legacySotano.botTarget).toBe('Sotano');

    const legacyNeko = BotCommandSchema.parse({
      id: 'custom-bang',
      name: 'Custom Neko',
      commandText: '!custom',
      intervalSec: 120,
    });
    expect(legacyNeko.botTarget).toBe('Nekotina');
    expect(inferBotTarget({ id: 'ruleta', commandText: '*ruleta' })).toBe('Sotano');
  });

  it('5) POST /api/commands/toggle-bot toggles all commands of target bot and immediately recalculates DiscordAccountEngine dueTimes', async () => {
    const registry = createDefaultCommandRegistry();
    await repository.mergeDefaultCommands(registry.createDefaultCommands());

    // Start with mine (Nekotina) enabled and sotano-work (Sotano) enabled + an override
    await repository.updateState((s) => ({
      ...s,
      dryRun: true,
      accounts: [
        makeAccount({
          id: 'acc-master',
          commandOverrides: {
            'sotano-work': { enabled: true, intervalSec: 45 },
          },
        }),
      ],
      commands: s.commands.map((c) => {
        if (c.id === 'mine') return { ...c, enabled: true, intervalSec: 60 };
        if (c.id === 'sotano-work') return { ...c, enabled: true, intervalSec: 120 };
        return { ...c, enabled: false };
      }),
    }));

    engineManager = new EngineManager({
      repository,
      liveLogStore,
      scheduleStateStore,
      commandRegistry: registry,
      diagnosticEngine,
    });

    await engineManager.startService();

    // Both mine and sotano-work should have active dueTimes initially
    expect(scheduleStateStore.getNextRun('acc-master', 'mine')).not.toBeNull();
    expect(scheduleStateStore.getNextRun('acc-master', 'sotano-work')).not.toBeNull();

    const app = await createServer({
      repository,
      liveLogStore,
      scheduleStateStore,
      commandRegistry: registry,
      diagnosticEngine,
      engineManager,
      serveFrontendStatic: false,
    });

    try {
      const regRes = await app.inject({
        method: 'POST',
        url: '/api/auth/register',
        payload: { username: 'master_admin', password: 'password123' },
      });
      const authHeaders = {
        Authorization: `Bearer ${(regRes.json() as { token: string }).token}`,
      };

      // Turn OFF Sotano Master Switch
      const offRes = await app.inject({
        method: 'POST',
        url: '/api/commands/toggle-bot',
        headers: authHeaders,
        payload: { botTarget: 'Sotano', enabled: false },
      });
      expect(offRes.statusCode).toBe(200);
      const offBody = offRes.json() as {
        ok: boolean;
        botTarget: string;
        enabled: boolean;
        updatedCount: number;
      };
      expect(offBody.ok).toBe(true);
      expect(offBody.botTarget).toBe('Sotano');
      expect(offBody.enabled).toBe(false);
      expect(offBody.updatedCount).toBeGreaterThanOrEqual(15);

      // All Sotano commands (including override) are disabled and dueTime cleared immediately
      const stateAfterOff = repository.currentState;
      const sotanoCmdsAfterOff = stateAfterOff.commands.filter((c) => c.botTarget === 'Sotano');
      expect(sotanoCmdsAfterOff.every((c) => c.enabled === false)).toBe(true);
      expect(stateAfterOff.accounts[0]?.commandOverrides['sotano-work']?.enabled).toBe(false);
      expect(scheduleStateStore.getNextRun('acc-master', 'sotano-work')).toBeNull();

      // Nekotina commands remain untouched!
      expect(stateAfterOff.commands.find((c) => c.id === 'mine')?.enabled).toBe(true);
      expect(scheduleStateStore.getNextRun('acc-master', 'mine')).not.toBeNull();

      // Turn ON Sotano Master Switch -> immediately recalculates dueTimes for Sotano commands
      const beforeOn = Date.now();
      const onRes = await app.inject({
        method: 'POST',
        url: '/api/commands/toggle-bot',
        headers: authHeaders,
        payload: { botTarget: 'Sotano', enabled: true },
      });
      expect(onRes.statusCode).toBe(200);

      const stateAfterOn = repository.currentState;
      expect(
        stateAfterOn.commands
          .filter((c) => c.botTarget === 'Sotano')
          .every((c) => c.enabled === true),
      ).toBe(true);

      const nextSotanoWork = scheduleStateStore.getNextRun('acc-master', 'sotano-work');
      expect(nextSotanoWork).not.toBeNull();
      // Account override of 45s is lifted to the 305s minimum for *work -> rescheduled immediately at ~305s
      const deltaMs = nextSotanoWork! - beforeOn;
      expect(deltaMs).toBeGreaterThanOrEqual(303_000);
      expect(deltaMs).toBeLessThanOrEqual(307_000);

      // Turn OFF Nekotina Master Switch -> clears mine dueTime while keeping Sotano active
      const nekoOffRes = await app.inject({
        method: 'POST',
        url: '/api/commands/toggle-bot',
        headers: authHeaders,
        payload: { botTarget: 'Nekotina', enabled: false },
      });
      expect(nekoOffRes.statusCode).toBe(200);
      expect(
        repository.currentState.commands
          .filter((c) => c.botTarget === 'Nekotina')
          .every((c) => c.enabled === false),
      ).toBe(true);
      expect(scheduleStateStore.getNextRun('acc-master', 'mine')).toBeNull();
      expect(scheduleStateStore.getNextRun('acc-master', 'sotano-work')).not.toBeNull();
    } finally {
      await app.close();
    }
  });
});
