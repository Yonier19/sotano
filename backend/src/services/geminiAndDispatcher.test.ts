import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import mongoose from 'mongoose';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  INITIAL_MINIGAME_SEED,
  MinigameDictionaryStore,
  extractOfficialAnswerFromResult,
  parseSotanoMinigameMessage,
} from '../commands/minigames/minigame-answers.js';
import {
  MinigameAutoResponder,
  SOTANO_ANIME_COMMAND_ID,
  SOTANO_EMOJI_COMMAND_ID,
  SOTANO_PELICULA_COMMAND_ID,
  SOTANO_TRIVIA_COMMAND_ID,
} from '../commands/minigames/minigameCommand.js';
import { createCommandContext, type CommandContext } from '../core/commandContext.js';
import { BaseCommandModule, type CommandExecutionResult } from '../core/commandModule.js';
import { CommandRegistry, createDefaultCommandRegistry } from '../core/commandRegistry.js';
import type { BotMessage, DiscordButtonComponent } from '../core/interactionHelper.js';
import { LiveLogStore } from '../data/liveLogStore.js';
import { LocalRepository } from '../data/localRepository.js';
import type { AccountProfile, BotCommand } from '../data/models.js';
import { PresetStore } from '../data/presetStore.js';
import { ScheduleStateStore } from '../data/scheduleStateStore.js';
import { InMemorySecretStore } from '../data/secureStorage.js';
import { UserAuthStore } from '../data/userAuthStore.js';
import {
  MongoPersistenceService,
  type MongoPersistenceModels,
} from '../db/mongoPersistenceService.js';
import { DiagnosticEngine } from '../diagnostic/diagnosticEngine.js';
import type { IMinigameEntry } from '../models/index.js';
import { HybridAutoRepairManager } from '../network/autoRepairManager.js';
import { DiscordAccountEngine } from '../network/discordAccountEngine.js';
import { ExtraLifeManager } from '../network/extraLifeManager.js';
import { GolemManager } from '../network/golemManager.js';
import { NetworkInteractionHelper } from '../network/interactionHelper.js';
import { NetworkMissionManager } from '../network/missionManager.js';
import {
  GEMINI_MINIGAME_MODEL,
  buildGeminiMinigamePrompt,
  solveMinigameWithGemini,
  solveMinigameWithGeminiDetailed,
} from './geminiSolver.js';

function createMinigameMongoMock() {
  const entries: Array<IMinigameEntry & { _id: mongoose.Types.ObjectId }> = [];

  const models: MongoPersistenceModels = {
    User: {
      find: async () => [],
      findOne: async () => null,
      findOneAndUpdate: async () => null,
      updateOne: async () => ({ matchedCount: 0 }),
    },
    AccountProfile: {
      find: async () => [],
      findOneAndUpdate: async () => null,
      updateOne: async () => ({ matchedCount: 0 }),
      deleteMany: async () => ({ deletedCount: 0 }),
    },
    Preset: {
      find: async () => [],
      findOneAndUpdate: async () => null,
    },
    MinigameEntry: {
      find: async (filter = {}) =>
        entries.filter((e) =>
          Object.entries(filter).every(
            ([k, v]) => (e as unknown as Record<string, unknown>)[k] === v,
          ),
        ),
      findOne: async (filter) =>
        entries.find((e) =>
          Object.entries(filter).every(
            ([k, v]) => (e as unknown as Record<string, unknown>)[k] === v,
          ),
        ) ?? null,
      findOneAndUpdate: async (filter, update) => {
        const $set = (update.$set ?? {}) as Partial<IMinigameEntry>;
        let existing = entries.find((e) =>
          Object.entries(filter).every(
            ([k, v]) => (e as unknown as Record<string, unknown>)[k] === v,
          ),
        );
        if (!existing) {
          existing = {
            _id: new mongoose.Types.ObjectId(),
            ...($set as IMinigameEntry),
          };
          entries.push(existing);
        } else {
          Object.assign(existing, $set);
        }
        return existing;
      },
      deleteOne: async (filter) => {
        const idx = entries.findIndex((e) =>
          Object.entries(filter).every(
            ([k, v]) => (e as unknown as Record<string, unknown>)[k] === v,
          ),
        );
        if (idx >= 0) entries.splice(idx, 1);
        return { deletedCount: idx >= 0 ? 1 : 0 };
      },
    },
  };

  return { entries, models };
}

class FailingTestCommandModule extends BaseCommandModule {
  public readonly id = 'cmd-failing';
  public attempts = 0;

  defaultCommand(): BotCommand {
    return {
      id: this.id,
      name: 'Comando Inestable',
      commandText: '!unstable',
      botTarget: 'Nekotina',
      intervalSec: 5,
      enabled: true,
      autoConfirmButton: false,
      buttonKeywords: [],
      buttonCustomIds: [],
      chainAfterId: null,
      chainDelayMinSec: 0,
      chainDelayMaxSec: 0,
    };
  }

  async execute(): Promise<CommandExecutionResult> {
    this.attempts += 1;
    throw new Error(`Simulated Discord HTTP 500 failure #${this.attempts}`);
  }
}

class HealthyTestCommandModule extends BaseCommandModule {
  public readonly id = 'cmd-healthy';
  public executions = 0;

  defaultCommand(): BotCommand {
    return {
      id: this.id,
      name: 'Comando Saludable',
      commandText: '!work',
      botTarget: 'Nekotina',
      intervalSec: 5,
      enabled: true,
      autoConfirmButton: false,
      buttonKeywords: [],
      buttonCustomIds: [],
      chainAfterId: null,
      chainDelayMinSec: 0,
      chainDelayMaxSec: 0,
    };
  }

  async execute(context: CommandContext): Promise<CommandExecutionResult> {
    this.executions += 1;
    await context.sendMessage('!work', context.account.channelId);
    return { status: 'ok', message: `Executed #${this.executions}` };
  }
}

describe('Gemini Minigame Fallback & Resilient 5-Second Continuous Dispatcher', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'farmea-gemini-5s-'));
  });

  afterEach(async () => {
    vi.useRealTimers();
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it('1) builds strict Gemini prompts, uses gemini-2.5-flash, snaps to button options, and handles timeouts/errors safely', async () => {
    const promptWithOpts = buildGeminiMinigamePrompt({
      category: 'trivia',
      question: '¿Cuál es el símbolo químico del oro?',
      options: ['Ag', 'Au', 'Fe', 'Cu'],
    });
    expect(promptWithOpts).toContain('ÚNICAMENTE');
    expect(promptWithOpts).toContain('- Au');

    const generateContent = vi.fn().mockResolvedValue({
      text: '  "Au." \nExplicación innecesaria',
    });

    const answer = await solveMinigameWithGemini({
      category: 'trivia',
      question: '¿Cuál es el símbolo químico del oro?',
      options: ['Ag', 'Au', 'Fe', 'Cu'],
      client: { models: { generateContent } as never },
    });

    expect(answer).toBe('Au');
    expect(generateContent).toHaveBeenCalledTimes(1);
    expect(generateContent).toHaveBeenCalledWith(
      expect.objectContaining({
        model: GEMINI_MINIGAME_MODEL,
      }),
    );

    // Timeout returns null cleanly without throwing
    const slowGenerate = vi.fn(
      () => new Promise((resolve) => setTimeout(() => resolve({ text: 'Tarde' }), 2000)),
    );
    const timeoutRes = await solveMinigameWithGeminiDetailed({
      category: 'anime',
      question: '¿Quién es el protagonista de One Piece?',
      timeoutMs: 500,
      client: { models: { generateContent: slowGenerate } as never },
    });
    expect(timeoutRes.answer).toBeNull();
    expect(timeoutRes.error).toMatch(/timeout/i);
  });

  it('2) solves unknown minigame with Gemini, replies/clicks, caches in MongoDB (source: "gemini"), and answers 2nd appearance directly from MongoDB without calling Gemini again', async () => {
    const { entries, models } = createMinigameMongoMock();
    const mongoPersistence = new MongoPersistenceService({
      enabled: true,
      models,
    });

    const repo = new LocalRepository({
      configFilePath: path.join(tempDir, 'state.json'),
      secretStore: new InMemorySecretStore(),
    });
    await repo.init();

    const account: AccountProfile = {
      id: 'acc-gemini-1',
      alias: 'GeminiRunner',
      channelId: '111222333444555666',
      enabled: true,
      isDonor: false,
      pausedByCaptcha: false,
      commandOverrides: {},
      customCommands: [],
    };
    const triviaCmd: BotCommand = {
      id: SOTANO_TRIVIA_COMMAND_ID,
      name: 'Trivia',
      commandText: '*trivia',
      botTarget: 'Sotano',
      intervalSec: 300,
      enabled: true,
      autoConfirmButton: false,
      buttonKeywords: [],
      buttonCustomIds: [],
      chainAfterId: null,
      chainDelayMinSec: 0,
      chainDelayMaxSec: 0,
    };

    await repo.updateState((s) => ({
      ...s,
      dryRun: true,
      accounts: [account],
      commands: [triviaCmd],
    }));

    const liveLogs = new LiveLogStore();
    const schedule = new ScheduleStateStore();
    const diagnostics = new DiagnosticEngine();
    const sentMessages: string[] = [];
    const clickedButtons: string[] = [];

    const dictStore1 = new MinigameDictionaryStore({
      filePath: path.join(tempDir, 'minigames-1.json'),
      initialDictionary: { trivia: {}, emoji: {}, pelicula: {}, anime: {} },
    });

    const geminiMock = vi.fn().mockResolvedValue({ answer: 'Tokio' });

    const responder1 = new MinigameAutoResponder({
      dictionaryStore: dictStore1,
      mongoPersistence,
      geminiSolver: geminiMock,
    });

    const makeCtx = () =>
      createCommandContext({
        account,
        command: triviaCmd,
        repository: repo,
        liveLogStore: liveLogs,
        scheduleStateStore: schedule,
        diagnosticEngine: diagnostics,
        minigameResponder: responder1,
        interactionHelper: {
          findEnabledButtons: (msg: BotMessage) => {
            const buttons: DiscordButtonComponent[] = [];
            for (const row of msg.components ?? []) {
              for (const comp of row.components ?? []) {
                if (comp.type === 2 && !comp.disabled) buttons.push(comp);
              }
            }
            return buttons;
          },
          clickButton: async (_msg: BotMessage, btn: DiscordButtonComponent) => {
            clickedButtons.push(btn.label ?? btn.custom_id ?? '');
            return {
              clicked: true,
              confirmed: true,
              statusCode: 204,
              customId: btn.custom_id ?? 'btn',
              label: btn.label,
              attempts: 1,
            };
          },
          clickFirstMatchingButton: async () => ({
            clicked: false,
            confirmed: false,
            statusCode: null,
            customId: null,
            attempts: 0,
          }),
          clickButtonWithConfirmation: async () => ({
            clicked: false,
            confirmed: false,
            statusCode: null,
            customId: null,
            attempts: 0,
          }),
        },
        sendMessage: async (content) => {
          sentMessages.push(content);
          return null;
        },
        waitForNekotinaResponse: async () => null,
      });

    // 1st appearance: unknown trivia question with option buttons -> Gemini solves & caches in MongoDB
    const msg1: BotMessage = {
      id: 'msg-trivia-1',
      channelId: account.channelId,
      authorId: '987654321098765432',
      content: '',
      embeds: [
        {
          title: 'Trivia — EL SÓTANO',
          description: '¿Cuál es la capital de Japón?',
        },
      ],
      components: [
        {
          type: 1,
          components: [
            { type: 2, label: 'Seúl', custom_id: 'opt_1' },
            { type: 2, label: 'Tokio', custom_id: 'opt_2' },
            { type: 2, label: 'Pekín', custom_id: 'opt_3' },
          ],
        },
      ],
      timestamp: Date.now(),
    };

    const res1 = await responder1.handleMessageEvent('MESSAGE_CREATE', msg1, makeCtx());
    await mongoPersistence.flush();

    expect(res1.answered).toBe(true);
    expect(res1.answer).toBe('Tokio');
    expect(res1.answeredVia).toBe('button');
    expect(res1.answerSource).toBe('gemini');
    expect(geminiMock).toHaveBeenCalledTimes(1);
    expect(geminiMock).toHaveBeenCalledWith(
      expect.objectContaining({
        category: 'trivia',
        question: '¿Cuál es la capital de Japón?',
        options: ['Seúl', 'Tokio', 'Pekín'],
      }),
    );
    expect(clickedButtons).toEqual(['Tokio']);

    // Verify saved in MongoDB with source: "gemini" and logged in LiveLogStore
    expect(entries).toHaveLength(1);
    expect(entries[0]!.category).toBe('trivia');
    expect(entries[0]!.answer).toBe('Tokio');
    expect(entries[0]!.source).toBe('gemini');
    expect(
      liveLogs
        .getLogs()
        .some((l) => l.message.includes('🤖 Gemini resolvió y guardó [trivia]: "Tokio"')),
    ).toBe(true);

    // 2nd appearance on a fresh responder with EMPTY local cache -> MUST answer from MongoDB WITHOUT calling Gemini again!
    const emptyDictStore2 = new MinigameDictionaryStore({
      filePath: path.join(tempDir, 'minigames-2.json'),
      initialDictionary: { trivia: {}, emoji: {}, pelicula: {}, anime: {} },
    });
    const responder2 = new MinigameAutoResponder({
      dictionaryStore: emptyDictStore2,
      mongoPersistence,
      geminiSolver: geminiMock,
    });

    const msg2: BotMessage = {
      id: 'msg-trivia-2',
      channelId: account.channelId,
      authorId: '987654321098765432',
      content: '',
      embeds: [
        {
          title: 'Trivia — EL SÓTANO',
          description: '¿Cuál es la capital de Japón?',
        },
      ],
      components: [],
      timestamp: Date.now(),
    };

    const res2 = await responder2.handleMessageEvent('MESSAGE_CREATE', msg2, makeCtx());
    expect(res2.answered).toBe(true);
    expect(res2.answer).toBe('Tokio');
    expect(res2.answeredVia).toBe('chat');
    expect(res2.answerSource).toBe('mongodb');
    expect(sentMessages).toEqual(['Tokio']);
    expect(geminiMock).toHaveBeenCalledTimes(1); // NEVER called a 2nd time!

    // 3rd case: when Gemini fails / API key absent, preserves manual unknownQuestion event fallback
    const failingGeminiMock = vi.fn().mockResolvedValue({ answer: null, error: 'Quota exceeded' });
    const responder3 = new MinigameAutoResponder({
      dictionaryStore: emptyDictStore2,
      mongoPersistence,
      geminiSolver: failingGeminiMock,
    });
    const unknownEvents: unknown[] = [];
    responder3.on('unknownQuestion', (ev) => unknownEvents.push(ev));

    const msgUnknown: BotMessage = {
      id: 'msg-trivia-3',
      channelId: account.channelId,
      authorId: '987654321098765432',
      content: '',
      embeds: [
        {
          title: 'Trivia — EL SÓTANO',
          description: '¿En qué año se inauguró la Torre Eiffel?',
        },
      ],
      timestamp: Date.now(),
    };

    const res3 = await responder3.handleMessageEvent('MESSAGE_CREATE', msgUnknown, makeCtx());
    expect(res3.answered).toBe(false);
    expect(unknownEvents).toHaveLength(1);
  });

  it('3) keeps the 5-second continuous command dispatcher running uninterrupted even when commands throw exceptions', async () => {
    vi.useFakeTimers();

    const repo = new LocalRepository({
      configFilePath: path.join(tempDir, 'state-5s.json'),
      secretStore: new InMemorySecretStore(),
    });
    await repo.init();

    const failingModule = new FailingTestCommandModule();
    const healthyModule = new HealthyTestCommandModule();
    const registry = new CommandRegistry();
    registry.register(failingModule);
    registry.register(healthyModule);

    await repo.updateState((s) => ({
      ...s,
      dryRun: true,
      accounts: [
        {
          id: 'acc-5s-1',
          alias: 'ResilientBot',
          channelId: '777888999000111222',
          enabled: true,
          isDonor: false,
          pausedByCaptcha: false,
          commandOverrides: {},
          customCommands: [],
        },
      ],
      commands: [failingModule.defaultCommand(), healthyModule.defaultCommand()],
    }));

    const liveLogs = new LiveLogStore();
    const schedule = new ScheduleStateStore();
    const diagnostics = new DiagnosticEngine();

    const engine = new DiscordAccountEngine({
      accountId: 'acc-5s-1',
      repository: repo,
      liveLogStore: liveLogs,
      scheduleStateStore: schedule,
      commandRegistry: registry,
      interactionHelper: new NetworkInteractionHelper({
        dryRun: () => true,
        liveLogStore: liveLogs,
        diagnosticEngine: diagnostics,
      }),
      autoRepairManager: new HybridAutoRepairManager(),
      golemManager: new GolemManager(),
      extraLifeManager: new ExtraLifeManager(),
      missionManager: new NetworkMissionManager({ diagnosticEngine: diagnostics }),
      diagnosticEngine: diagnostics,
      dispatchCadenceMs: 5_000,
    });

    try {
      await engine.start();
      expect(engine.isDispatcherActive()).toBe(true);

      // Advance 2.1s -> cmd-failing fires and THROWS an exception
      await vi.advanceTimersByTimeAsync(2_100);
      expect(failingModule.attempts).toBe(1);
      expect(diagnostics.size).toBeGreaterThanOrEqual(1);
      expect(engine.isDispatcherActive()).toBe(true);

      // Advance 5.0s -> 5-second continuous dispatcher MUST NOT stop and dispatches cmd-healthy!
      await vi.advanceTimersByTimeAsync(5_000);
      expect(healthyModule.executions).toBeGreaterThanOrEqual(1);
      expect(engine.isDispatcherActive()).toBe(true);

      // Advance another 10.0s -> both commands keep cycling cleanly every 5s despite repeated failures
      await vi.advanceTimersByTimeAsync(10_000);
      expect(failingModule.attempts).toBeGreaterThanOrEqual(2);
      expect(healthyModule.executions).toBeGreaterThanOrEqual(2);
      expect(engine.isDispatcherActive()).toBe(true);
    } finally {
      await engine.stop();
      expect(engine.isDispatcherActive()).toBe(false);
    }
  });

  it('4) parses exact SótanoBot headers for all 4 categories, extracts passive Era <respuesta> results, and auto-learns/auto-corrects Hunter X Hunter in MongoDB', async () => {
    // A) Exact SótanoBot prompt parsing across all 4 categories
    const peliculaMsg: BotMessage = {
      id: 'm-pel-1',
      channelId: 'chan-sotano-1',
      authorId: '987654321',
      content: '',
      embeds: [
        {
          title: '🎬 Adivina la Película',
          description:
            '🔎 Pista: Un ex-marine parapléjico controla un cuerpo biológico azul en el planeta Pandora.\n⏳ Escribe tu respuesta (20s)',
        },
      ],
      timestamp: Date.now(),
    };
    expect(parseSotanoMinigameMessage(peliculaMsg)).toEqual({
      category: 'pelicula',
      question:
        'Un ex-marine parapléjico controla un cuerpo biológico azul en el planeta Pandora.',
    });

    const animeMsg: BotMessage = {
      id: 'm-ani-1',
      channelId: 'chan-sotano-1',
      authorId: '987654321',
      content:
        '📺 **Adivina el Anime**\n🔎 **Pista:** Un niño sale de su isla para hacer el examen de Cazador y encontrar a su padre.\n⏳ Escribe tu respuesta',
      embeds: [],
      timestamp: Date.now(),
    };
    expect(parseSotanoMinigameMessage(animeMsg)).toEqual({
      category: 'anime',
      question: 'Un niño sale de su isla para hacer el examen de Cazador y encontrar a su padre.',
    });

    const triviaMsg: BotMessage = {
      id: 'm-tri-1',
      channelId: 'chan-sotano-1',
      authorId: '987654321',
      content: '',
      embeds: [
        {
          title: '🌍 Trivia de Cultura General',
          description: 'Pregunta: ¿Quién pintó La última cena?\n⏳ Escribe tu respuesta',
        },
      ],
      timestamp: Date.now(),
    };
    expect(parseSotanoMinigameMessage(triviaMsg)).toEqual({
      category: 'trivia',
      question: '¿Quién pintó La última cena?',
    });

    const emojiMsg: BotMessage = {
      id: 'm-emo-1',
      channelId: 'chan-sotano-1',
      authorId: '987654321',
      content: '🕵️ Adivina por Emojis\n🦖 🏝️ 🧬 🚙\n⏳ Escribe tu respuesta',
      embeds: [],
      timestamp: Date.now(),
    };
    expect(parseSotanoMinigameMessage(emojiMsg)).toEqual({
      category: 'emoji',
      question: '🦖 🏝️ 🧬 🚙',
    });

    // B) Official result extraction (`Era <respuesta>.` and `Era <respuesta> (+...)`)
    expect(extractOfficialAnswerFromResult('❌ Incorrecto. Era Leonardo Da Vinci.')).toBe(
      'Leonardo Da Vinci',
    );
    expect(extractOfficialAnswerFromResult('❌ Fallaste. Era Hunter X Hunter.')).toBe(
      'Hunter X Hunter',
    );
    expect(extractOfficialAnswerFromResult('⏰ Tiempo agotado. Era Cowboy Bebop.')).toBe(
      'Cowboy Bebop',
    );
    expect(
      extractOfficialAnswerFromResult(
        '🎉 ¡Excelente @Yonier! Era Jurassic Park (+5,211 Sotcoins).',
      ),
    ).toBe('Jurassic Park');

    // C) End-to-end passive auto-learning & auto-correction with `❌ Fallaste. Era Hunter X Hunter.`
    const { entries, models } = createMinigameMongoMock();
    const mongoPersistence = new MongoPersistenceService({ enabled: true, models });

    const repo = new LocalRepository({
      configFilePath: path.join(tempDir, 'state-passive.json'),
      secretStore: new InMemorySecretStore(),
    });
    await repo.init();

    const account: AccountProfile = {
      id: 'acc-passive-1',
      alias: 'PassiveLearner',
      channelId: 'chan-passive-1',
      enabled: true,
      isDonor: false,
      pausedByCaptcha: false,
      commandOverrides: {},
      customCommands: [],
    };
    const makeMgCmd = (id: string, commandText: string): BotCommand => ({
      id,
      name: id,
      commandText,
      botTarget: 'Sotano',
      intervalSec: 300,
      enabled: true,
      autoConfirmButton: false,
      buttonKeywords: [],
      buttonCustomIds: [],
      chainAfterId: null,
      chainDelayMinSec: 0,
      chainDelayMaxSec: 0,
    });
    const mgCommands = [
      makeMgCmd(SOTANO_TRIVIA_COMMAND_ID, '*trivia'),
      makeMgCmd(SOTANO_EMOJI_COMMAND_ID, '*emoji'),
      makeMgCmd(SOTANO_PELICULA_COMMAND_ID, '*pelicula'),
      makeMgCmd(SOTANO_ANIME_COMMAND_ID, '*anime'),
    ];
    await repo.updateState((s) => ({
      ...s,
      dryRun: true,
      accounts: [account],
      commands: mgCommands,
    }));

    const liveLogs = new LiveLogStore();
    const schedule = new ScheduleStateStore();
    const diagnostics = new DiagnosticEngine();
    const sentMessages: string[] = [];

    const dictStore = new MinigameDictionaryStore({
      filePath: path.join(tempDir, 'minigames-passive.json'),
      initialDictionary: { trivia: {}, emoji: {}, pelicula: {}, anime: {} },
    });

    // Simulate Gemini guessing wrong on the first try ("Naruto"), then SótanoBot corrects it!
    // Disable built-in dictionary here to specifically exercise the Gemini-wrong -> passive auto-learn path.
    const wrongGeminiMock = vi.fn().mockResolvedValue({ answer: 'Naruto' });
    const responder = new MinigameAutoResponder({
      dictionaryStore: dictStore,
      mongoPersistence,
      geminiSolver: wrongGeminiMock,
      useBuiltinDictionary: false,
    });

    const makeCtx = () =>
      createCommandContext({
        account,
        command: mgCommands[3]!,
        repository: repo,
        liveLogStore: liveLogs,
        scheduleStateStore: schedule,
        diagnosticEngine: diagnostics,
        minigameResponder: responder,
        interactionHelper: new NetworkInteractionHelper({
          dryRun: () => true,
          liveLogStore: liveLogs,
          diagnosticEngine: diagnostics,
        }),
        sendMessage: async (content) => {
          sentMessages.push(content);
          return null;
        },
        waitForNekotinaResponse: async () => null,
      });

    // 1) Anime question arrives -> Gemini guesses "Naruto" and caches it
    const unknownAnimeQuestion: BotMessage = {
      id: 'm-hxh-q1',
      channelId: 'chan-passive-1',
      authorId: '987654321',
      content: '',
      embeds: [
        {
          title: '📺 Adivina el Anime',
          description:
            '🔎 Pista: Un niño sale de su isla para hacer el examen de Cazador y encontrar a su padre.\n⏳ Escribe tu respuesta',
        },
      ],
      timestamp: Date.now(),
    };
    const r1 = await responder.handleMessageEvent('MESSAGE_CREATE', unknownAnimeQuestion, makeCtx());
    await mongoPersistence.flush();
    expect(r1.answer).toBe('Naruto');
    expect(responder.getLastQuestionForChannel('chan-passive-1')?.category).toBe('anime');

    // 2) SótanoBot replies with official answer -> passive auto-correction overwrites MongoDB + cache!
    const failResultMsg: BotMessage = {
      id: 'm-hxh-res1',
      channelId: 'chan-passive-1',
      authorId: '987654321',
      content: '❌ Fallaste. Era Hunter X Hunter.',
      embeds: [],
      timestamp: Date.now(),
    };
    const rResult = await responder.handleMessageEvent('MESSAGE_CREATE', failResultMsg, makeCtx());
    await mongoPersistence.flush();

    expect(rResult.skippedReason).toBe('result-message');
    expect(rResult.learnedAnswer).toBe('Hunter X Hunter');
    expect(entries).toHaveLength(1);
    expect(entries[0]!.answer).toBe('Hunter X Hunter');
    expect(entries[0]!.source).toBe('auto-learned');
    expect(
      liveLogs
        .getLogs()
        .some((l) => l.message.includes('🧠 Aprendido automáticamente [anime]: "Hunter X Hunter"')),
    ).toBe(true);

    // 3) Next time the same question arrives -> responds "Hunter X Hunter" from cache/MongoDB WITHOUT calling Gemini!
    const repeatAnimeQuestion: BotMessage = {
      ...unknownAnimeQuestion,
      id: 'm-hxh-q2',
    };
    const r2 = await responder.handleMessageEvent('MESSAGE_CREATE', repeatAnimeQuestion, makeCtx());
    expect(r2.answered).toBe(true);
    expect(r2.answer).toBe('Hunter X Hunter');
    expect(wrongGeminiMock).toHaveBeenCalledTimes(1); // Not called again!
    expect(sentMessages).toEqual(['Naruto', 'Hunter X Hunter']);
  });

  it('5) preloads all 29 official seed entries (BUILTIN_MINIGAMES) into MongoDB on startup without duplicating existing documents', async () => {
    const { entries, models } = createMinigameMongoMock();
    const mongoPersistence = new MongoPersistenceService({ enabled: true, models });

    const repo = new LocalRepository({
      configFilePath: path.join(tempDir, 'state-seed.json'),
      secretStore: new InMemorySecretStore(),
    });
    await repo.init();
    const registry = createDefaultCommandRegistry();
    const userAuthStore = new UserAuthStore({
      filePath: path.join(tempDir, 'users-seed.json'),
      secretStore: repo.getSecretStore(),
    });
    await userAuthStore.init();
    const presetStore = new PresetStore({ filePath: path.join(tempDir, 'presets-seed.json') });
    await presetStore.init();
    const dictStore = new MinigameDictionaryStore({
      filePath: path.join(tempDir, 'minigames-seed.json'),
      initialDictionary: { trivia: {}, emoji: {}, pelicula: {}, anime: {} },
    });
    const schedule = new ScheduleStateStore();

    expect(INITIAL_MINIGAME_SEED).toHaveLength(70);

    // Boot #1 -> inserts all 70 seed entries
    const boot1 = await mongoPersistence.hydrateAll({
      repository: repo,
      userAuthStore,
      presetStore,
      minigameDictionaryStore: dictStore,
      scheduleStateStore: schedule,
      commandRegistry: registry,
    });
    await mongoPersistence.flush();

    expect(boot1.minigamesLoaded).toBe(70);
    expect(entries).toHaveLength(70);
    expect(dictStore.getCategory('pelicula')[INITIAL_MINIGAME_SEED[0]!.question]).toBe('Avatar');
    expect(dictStore.getCategory('trivia')['¿Quién compuso la Novena Sinfonía?']).toBe(
      'Ludwig van Beethoven',
    );
    expect(dictStore.getCategory('trivia')['¿Cuál es el país más poblado del mundo actualmente?']).toBe(
      'India',
    );
    expect(dictStore.getCategory('trivia')['¿Qué órgano del cuerpo humano produce la insulina?']).toBe(
      'Páncreas',
    );
    expect(dictStore.getCategory('trivia')['¿Cuál es el océano más grande de la Tierra?']).toBe(
      'Océano Pacífico',
    );
    expect(dictStore.getCategory('trivia')['¿Quién fue el primer presidente de los Estados Unidos?']).toBe(
      'George Washington',
    );
    expect(dictStore.getCategory('trivia')['¿En qué país está la Torre inclinada de Pisa?']).toBe(
      'Italia',
    );
    expect(dictStore.getCategory('trivia')['¿Quién es el autor de La Odisea?']).toBe('Homero');
    expect(dictStore.getCategory('trivia')['¿Quién pintó el Guernica?']).toBe('Pablo Picasso');
    expect(dictStore.getCategory('emoji')['🦖 🏝️ 🧬 🚙']).toBe('Jurassic Park');
    expect(dictStore.getCategory('emoji')['🏐 🐦‍⬛ 🧡 🤾‍♂️']).toBe('Haikyuu');
    expect(dictStore.getCategory('emoji')['🎸 💀 🌼 🇲🇽']).toBe('Coco');
    expect(dictStore.getCategory('emoji')['🧱 🗡️ 🐎 💀']).toBe('Shingeki No Kyojin');
    expect(dictStore.getCategory('emoji')['📓 🍎 💀 🖊️']).toBe('Death Note');
    expect(dictStore.getCategory('emoji')['⚡ 👓 🧙‍♂️ 🧹']).toBe('Harry Potter');
    expect(dictStore.getCategory('emoji')['🐼 🥟 🥋 🐉']).toBe('Kung Fu Panda');
    expect(dictStore.getCategory('emoji')['🧪 🪨 🚀 🥬']).toBe('Dr. Stone');
    expect(dictStore.getCategory('emoji')['🐠 🌊 🦈 🦷']).toBe('Buscando a Nemo');
    expect(
      dictStore.getCategory('anime')[
        "Un joven sin poderes hereda el don 'One For All' para entrar a la academia de héroes U.A."
      ],
    ).toBe('Boku No Hero Academia');

    // Boot #2 -> must NOT create duplicates (still exactly 70 entries!)
    const boot2 = await mongoPersistence.hydrateAll({
      repository: repo,
      userAuthStore,
      presetStore,
      minigameDictionaryStore: dictStore,
      scheduleStateStore: schedule,
      commandRegistry: registry,
    });
    await mongoPersistence.flush();

    expect(boot2.minigamesLoaded).toBe(70);
    expect(entries).toHaveLength(70);
  });

  it('6) E2E through DiscordAccountEngine: answers plain-text SótanoBot trivia "🌍 Trivia de Cultura General\\nPregunta: ¿Quién pintó La última cena?" instantaneously via REST without 5s wait or typing delay, and solves+caches unknown question with Gemini without race conditions', async () => {
    const { entries, models } = createMinigameMongoMock();
    const mongoPersistence = new MongoPersistenceService({ enabled: true, models });

    const repo = new LocalRepository({
      configFilePath: path.join(tempDir, 'state-e2e.json'),
      secretStore: new InMemorySecretStore(),
    });
    await repo.init();
    const registry = createDefaultCommandRegistry();
    await repo.mergeDefaultCommands(registry.createDefaultCommands());

    const userAuthStore = new UserAuthStore({
      filePath: path.join(tempDir, 'users-e2e.json'),
      secretStore: repo.getSecretStore(),
    });
    await userAuthStore.init();
    const presetStore = new PresetStore({ filePath: path.join(tempDir, 'presets-e2e.json') });
    await presetStore.init();
    const dictStore = new MinigameDictionaryStore({
      filePath: path.join(tempDir, 'minigames-e2e.json'),
      initialDictionary: { trivia: {}, emoji: {}, pelicula: {}, anime: {} },
    });
    const schedule = new ScheduleStateStore();

    // Hydrate the 12 official seed entries into MongoDB & hot cache
    await mongoPersistence.hydrateAll({
      repository: repo,
      userAuthStore,
      presetStore,
      minigameDictionaryStore: dictStore,
      scheduleStateStore: schedule,
      commandRegistry: registry,
    });

    await repo.updateState((s) => ({
      ...s,
      dryRun: false,
      settings: {
        ...s.settings,
        sotanoBotId: '', // Deliberately empty to verify author filter accepts plain-text SótanoBot!
      },
      accounts: [
        {
          id: 'acc-e2e-1',
          alias: 'E2ERunner',
          channelId: 'chan-e2e-trivia',
          enabled: true,
          isDonor: false,
          pausedByCaptcha: false,
          commandOverrides: {},
          customCommands: [],
        },
      ],
      commands: s.commands.map((c) =>
        c.id === SOTANO_TRIVIA_COMMAND_ID ? { ...c, enabled: true } : { ...c, enabled: false },
      ),
    }));
    await repo.setAccountToken('acc-e2e-1', 'FAKE_DISCORD_TOKEN_E2E');

    const postedPayloads: Array<{ url: string; content?: string; elapsedMs: number }> = [];
    const startedAt = Date.now();
    const fakeFetch = vi.fn(async (url: string, init?: { body?: string }) => {
      const parsed = init?.body ? (JSON.parse(init.body) as { content?: string }) : {};
      postedPayloads.push({
        url,
        content: parsed.content,
        elapsedMs: Date.now() - startedAt,
      });
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ id: `sent-${postedPayloads.length}`, channel_id: 'chan-e2e-trivia', content: parsed.content ?? '' }),
      };
    });

    const geminiMock = vi.fn(async () => {
      await new Promise((r) => setTimeout(r, 40));
      return { answer: 'Mercurio' };
    });
    const responder = new MinigameAutoResponder({
      dictionaryStore: dictStore,
      mongoPersistence,
      geminiSolver: geminiMock,
    });
    const unknownEvents: unknown[] = [];
    responder.on('unknownQuestion', (ev) => unknownEvents.push(ev));

    const liveLogs = new LiveLogStore();
    const diagnostics = new DiagnosticEngine();
    const engine = new DiscordAccountEngine({
      accountId: 'acc-e2e-1',
      repository: repo,
      liveLogStore: liveLogs,
      scheduleStateStore: schedule,
      commandRegistry: registry,
      interactionHelper: new NetworkInteractionHelper({
        dryRun: () => false,
        liveLogStore: liveLogs,
        diagnosticEngine: diagnostics,
      }),
      autoRepairManager: new HybridAutoRepairManager(),
      golemManager: new GolemManager(),
      extraLifeManager: new ExtraLifeManager(),
      missionManager: new NetworkMissionManager({ diagnosticEngine: diagnostics }),
      diagnosticEngine: diagnostics,
      minigameResponder: responder,
      fetchFn: fakeFetch,
      // Deliberately huge typing delay (5s) to PROVE minigame replies bypass typing delay completely!
      typingDelayMsRange: [5_000, 5_000],
      dispatchCadenceMs: 5_000,
    });

    // 1) Exact plain-text SótanoBot trivia message (NO embed, NO sotanoBotId configured)
    const t0 = Date.now();
    await engine.handleDispatchEvent('MESSAGE_CREATE', {
      id: 'msg-sotano-seed-1',
      channel_id: 'chan-e2e-trivia',
      author: { id: '777777777777777777', bot: true, username: 'SótanoBot' },
      content: '🌍 Trivia de Cultura General\nPregunta: ¿Quién pintó La última cena?',
      embeds: [],
      components: [],
    });
    const seedLatencyMs = Date.now() - t0;

    // Must wait the intentional 1000ms collector delay, while still bypassing the 5s dispatcher wait AND 5s /typing delay!
    expect(seedLatencyMs).toBeGreaterThanOrEqual(950);
    expect(seedLatencyMs).toBeLessThan(2_500);
    const messagePosts = postedPayloads.filter((p) => p.url.endsWith('/messages'));
    expect(messagePosts.map((p) => p.content)).toEqual(['Leonardo Da Vinci']);
    expect(postedPayloads.some((p) => p.url.endsWith('/typing'))).toBe(false);
    expect(geminiMock).not.toHaveBeenCalled();

    // 2) Unknown question arrives -> Gemini solves instantly, sends via REST immediately, caches in MongoDB, ZERO false unknown events!
    const t1 = Date.now();
    await engine.handleDispatchEvent('MESSAGE_CREATE', {
      id: 'msg-sotano-unknown-1',
      channel_id: 'chan-e2e-trivia',
      author: { id: '777777777777777777', bot: true, username: 'SótanoBot' },
      content: '',
      embeds: [
        {
          title: '🌍 Trivia de Cultura General',
          fields: [
            {
              name: 'Pregunta:',
              value: '¿Cuál es el único metal que es líquido a temperatura ambiente?',
            },
          ],
        },
      ],
      components: [],
    });
    await mongoPersistence.flush();
    const geminiLatencyMs = Date.now() - t1;

    expect(geminiLatencyMs).toBeGreaterThanOrEqual(950);
    expect(geminiLatencyMs).toBeLessThan(2_500);
    expect(geminiMock).toHaveBeenCalledTimes(1);
    expect(unknownEvents).toHaveLength(0);

    const allMessagePosts = postedPayloads.filter((p) => p.url.endsWith('/messages'));
    expect(allMessagePosts.map((p) => p.content)).toEqual(['Leonardo Da Vinci', 'Mercurio']);
    expect(entries.some((e) => e.answer === 'Mercurio' && e.source === 'gemini')).toBe(true);
  }, 10_000);
});
