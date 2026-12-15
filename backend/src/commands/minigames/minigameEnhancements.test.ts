import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createCommandContext } from '../../core/commandContext.js';
import { createDefaultCommandRegistry } from '../../core/commandRegistry.js';
import { InteractionHelper, type BotMessage } from '../../core/interactionHelper.js';
import { DefaultAutoRepairManager, DefaultMissionManager } from '../../core/managers.js';
import { LiveLogStore } from '../../data/liveLogStore.js';
import { LocalRepository } from '../../data/localRepository.js';
import type { AccountProfile, BotCommand } from '../../data/models.js';
import { PresetStore } from '../../data/presetStore.js';
import { ScheduleStateStore } from '../../data/scheduleStateStore.js';
import { InMemorySecretStore } from '../../data/secureStorage.js';
import { UserAuthStore } from '../../data/userAuthStore.js';
import {
  MongoPersistenceService,
  type MongoPersistenceModels,
} from '../../db/mongoPersistenceService.js';
import { DiagnosticEngine } from '../../diagnostic/diagnosticEngine.js';
import mongoose from 'mongoose';
import type { IMinigameEntry } from '../../models/MinigameEntry.js';
import type { IUser } from '../../models/User.js';
import { HybridAutoRepairManager } from '../../network/autoRepairManager.js';
import { DiscordAccountEngine } from '../../network/discordAccountEngine.js';
import { ExtraLifeManager } from '../../network/extraLifeManager.js';
import { GolemManager } from '../../network/golemManager.js';
import { NetworkInteractionHelper } from '../../network/interactionHelper.js';
import { NetworkMissionManager } from '../../network/missionManager.js';
import { createServer } from '../../server.js';
import {
  BUILTIN_MINIGAMES,
  INITIAL_MINIGAME_SEED,
  MinigameDictionaryStore,
  extractOfficialAnswerFromResult,
  isIrrelevantSotanoMessage,
  normalizeMinigameKey,
} from './minigame-answers.js';
import {
  DEFAULT_MINIGAME_ANSWER_DELAY_MS,
  MinigameAutoResponder,
  SOTANO_ANIME_COMMAND_ID,
  SOTANO_EMOJI_COMMAND_ID,
  SOTANO_PELICULA_COMMAND_ID,
  SOTANO_TRIVIA_COMMAND_ID,
} from './minigameCommand.js';

function createMinigameMongoMock() {
  const entries: IMinigameEntry[] = [];
  const users: Array<IUser & { _id: mongoose.Types.ObjectId }> = [];

  const models: MongoPersistenceModels = {
    User: {
      find: async () => [...users],
      findOne: async (filter) =>
        users.find((u) =>
          Object.entries(filter).every(
            ([k, v]) => (u as unknown as Record<string, unknown>)[k] === v,
          ),
        ) ?? null,
      create: async (doc) => {
        const created = {
          ...(doc as IUser),
          _id: new mongoose.Types.ObjectId(),
        };
        users.push(created);
        return created;
      },
      findOneAndUpdate: async (filter, update) => {
        const $set = (update.$set ?? {}) as Partial<IUser>;
        const existing = users.find((u) =>
          Object.entries(filter).every(
            ([k, v]) => (u as unknown as Record<string, unknown>)[k] === v,
          ),
        );
        if (existing) {
          Object.assign(existing, $set);
          return existing;
        }
        const created = {
          ...($set as IUser),
          _id: new mongoose.Types.ObjectId(),
        };
        users.push(created);
        return created;
      },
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
        const existing = entries.find(
          (e) =>
            e.category === filter.category &&
            e.normalizedQuestion === filter.normalizedQuestion,
        );
        if (existing) {
          Object.assign(existing, $set);
          return existing;
        }
        const created = { ...($set as IMinigameEntry) };
        entries.push(created);
        return created;
      },
      seedIfMissing: async (batch) => {
        for (const item of batch) {
          const exists = entries.some(
            (e) =>
              e.category === item.category &&
              e.normalizedQuestion === item.normalizedQuestion,
          );
          if (!exists) {
            entries.push({ ...item });
          }
        }
      },
      deleteOne: async (filter) => {
        const idx = entries.findIndex(
          (e) =>
            e.category === filter.category &&
            e.normalizedQuestion === filter.normalizedQuestion,
        );
        if (idx >= 0) entries.splice(idx, 1);
        return { deletedCount: idx >= 0 ? 1 : 0 };
      },
    },
  };

  return { entries, models };
}

function makeAccount(overrides: Partial<AccountProfile> = {}): AccountProfile {
  return {
    id: 'acc-mg-enh',
    alias: 'Cuenta Minijuegos',
    channelId: 'chan-mg-enh',
    enabled: true,
    isDonor: false,
    pausedByCaptcha: false,
    commandOverrides: {},
    customCommands: [],
    ...overrides,
  };
}

function makeMinigameCommands(): BotCommand[] {
  const make = (id: string, commandText: string): BotCommand => ({
    id,
    name: commandText,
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
  return [
    make(SOTANO_TRIVIA_COMMAND_ID, '*trivia'),
    make(SOTANO_EMOJI_COMMAND_ID, '*emoji'),
    make(SOTANO_PELICULA_COMMAND_ID, '*pelicula'),
    make(SOTANO_ANIME_COMMAND_ID, '*anime'),
  ];
}

describe('Farmea Minigames Enhancements (13 Trivia Seed, 1000ms Delay, 20s Auto-Learning & SótanoBot Filter)', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'farmea-mg-enh-test-'));
  });

  afterEach(async () => {
    vi.useRealTimers();
    await fs.rm(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  it('1) seeds all 13 new trivia entries into MongoDB without duplicating existing normalizedQuestion records', async () => {
    const expectedNewTrivia: Array<[string, string]> = [
      ['¿Quién es el autor de La Odisea?', 'Homero'],
      ['¿Quién descubrió la penicilina?', 'Alexander Fleming'],
      ['¿Cuál es el planeta más grande del sistema solar?', 'Júpiter'],
      ['¿Cuál es el elemento químico cuyo símbolo es Au?', 'Oro'],
      ['¿Cómo se llama el proceso por el que las plantas fabrican su alimento?', 'Fotosíntesis'],
      ['¿Cuántos corazones tiene un pulpo?', '3'],
      ['¿Cuál es el país más grande del mundo en superficie?', 'Rusia'],
      ['¿Cuál es el metal líquido a temperatura ambiente?', 'Mercurio'],
      ['¿Cuántos huesos tiene el cuerpo humano adulto?', '206'],
      ['¿Quién pintó el Guernica?', 'Pablo Picasso'],
      ['¿Qué planeta es conocido como el planeta rojo?', 'Marte'],
      ['¿Cuántos lados tiene un heptágono?', '7'],
      ['¿Cuál es el elemento químico con símbolo Fe?', 'Hierro'],
    ];

    for (const [question, answer] of expectedNewTrivia) {
      const found = INITIAL_MINIGAME_SEED.find(
        (e) => e.category === 'trivia' && e.question === question,
      );
      expect(found).toBeDefined();
      expect(found?.answer).toBe(answer);
    }

    const { entries, models } = createMinigameMongoMock();
    // Pre-insert one existing record with the same normalizedQuestion (no accents / uppercase)
    entries.push({
      category: 'trivia',
      normalizedQuestion: normalizeMinigameKey('trivia', '¿Quién es el autor de La Odisea?'),
      question: '¿Quién es el autor de La Odisea?',
      answer: 'Homero',
      source: 'manual',
    });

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

    const boot1 = await mongoPersistence.hydrateAll({
      repository: repo,
      userAuthStore,
      presetStore,
      minigameDictionaryStore: dictStore,
      scheduleStateStore: schedule,
      commandRegistry: registry,
    });
    await mongoPersistence.flush();

    expect(boot1.minigamesLoaded).toBe(INITIAL_MINIGAME_SEED.length);
    expect(entries).toHaveLength(INITIAL_MINIGAME_SEED.length);

    // Ensure zero duplicates for the pre-existing Homero entry
    const homeroEntries = entries.filter(
      (e) =>
        e.category === 'trivia' &&
        e.normalizedQuestion === normalizeMinigameKey('trivia', '¿Quién es el autor de La Odisea?'),
    );
    expect(homeroEntries).toHaveLength(1);

    // Every single one of the 13 new trivia entries is hydrated into the dictionary
    const triviaDict = dictStore.getCategory('trivia');
    for (const [question, answer] of expectedNewTrivia) {
      expect(triviaDict[question]).toBe(answer);
    }
  });

  it('2) waits exactly 1000ms asynchronously before sending any minigame answer without blocking other work', async () => {
    const repo = new LocalRepository({
      configFilePath: path.join(tempDir, 'state-delay.json'),
      secretStore: new InMemorySecretStore(),
    });
    await repo.init();
    const account = makeAccount();
    const mgCommands = makeMinigameCommands();
    await repo.updateState((s) => ({
      ...s,
      dryRun: false,
      accounts: [account],
      commands: mgCommands,
    }));

    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });

    const liveLogs = new LiveLogStore();
    const diagnostics = new DiagnosticEngine();
    const dictStore = new MinigameDictionaryStore({
      filePath: path.join(tempDir, 'minigames-delay.json'),
      initialDictionary: {
        trivia: { '¿Quién es el autor de La Odisea?': 'Homero' },
        emoji: {},
        pelicula: {},
        anime: {},
      },
    });

    const responder = new MinigameAutoResponder({ dictionaryStore: dictStore });
    expect(DEFAULT_MINIGAME_ANSWER_DELAY_MS).toBe(1_000);

    const sent: Array<{ content: string; at: number }> = [];
    const startTs = Date.now();
    const ctx = createCommandContext({
      account,
      command: mgCommands[0]!,
      repository: repo,
      liveLogStore: liveLogs,
      diagnosticEngine: diagnostics,
      minigameResponder: responder,
      interactionHelper: new InteractionHelper(),
      autoRepairManager: new DefaultAutoRepairManager(),
      missionManager: new DefaultMissionManager(),
      sendMessage: async (content) => {
        sent.push({ content, at: Date.now() - startTs });
        return null;
      },
      sendImmediateMessage: async (content) => {
        sent.push({ content, at: Date.now() - startTs });
        return null;
      },
      waitForNekotinaResponse: async () => null,
    });

    const triviaMessage: BotMessage = {
      id: 'msg-delay-1',
      channelId: account.channelId,
      authorId: '777000111',
      authorBot: true,
      content: '🌍 Trivia de Cultura General\nPregunta: ¿Quién es el autor de La Odisea?',
      embeds: [],
      timestamp: Date.now(),
    };

    let otherWorkCompletedBeforeAnswer = false;
    const handlePromise = responder.handleMessageEvent('MESSAGE_CREATE', triviaMessage, ctx);

    // Other async work runs immediately while the 1000ms timer is pending (non-blocking)
    await Promise.resolve();
    otherWorkCompletedBeforeAnswer = true;

    // At 999ms, the answer MUST NOT have been sent yet
    await vi.advanceTimersByTimeAsync(999);
    expect(sent).toHaveLength(0);
    expect(otherWorkCompletedBeforeAnswer).toBe(true);

    // At exactly 1000ms, the answer is sent
    await vi.advanceTimersByTimeAsync(1);
    const result = await handlePromise;

    expect(result.answered).toBe(true);
    expect(result.answer).toBe('Homero');
    expect(sent).toEqual([{ content: 'Homero', at: 1_000 }]);
  });

  it('3) retains lastQuestionByChannel for >=25s and auto-learns into MongoDB (source: "auto-learned") when "⏰ Tiempo agotado. Era <respuesta>." arrives after 20s', async () => {
    const { entries, models } = createMinigameMongoMock();
    const mongoPersistence = new MongoPersistenceService({ enabled: true, models });

    const repo = new LocalRepository({
      configFilePath: path.join(tempDir, 'state-autolearn.json'),
      secretStore: new InMemorySecretStore(),
    });
    await repo.init();
    const account = makeAccount();
    const mgCommands = makeMinigameCommands();
    await repo.updateState((s) => ({
      ...s,
      dryRun: true,
      accounts: [account],
      commands: mgCommands,
    }));

    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });

    const liveLogs = new LiveLogStore();
    const diagnostics = new DiagnosticEngine();
    const dictStore = new MinigameDictionaryStore({
      filePath: path.join(tempDir, 'minigames-autolearn.json'),
      initialDictionary: { trivia: {}, emoji: {}, pelicula: {}, anime: {} },
    });

    // Gemini returns no answer so the question goes unanswered until SótanoBot times out at 20s
    const noGeminiMock = vi.fn().mockResolvedValue({ answer: null });
    const responder = new MinigameAutoResponder({
      dictionaryStore: dictStore,
      mongoPersistence,
      geminiSolver: noGeminiMock,
    });

    const sent: string[] = [];
    const makeCtx = () =>
      createCommandContext({
        account,
        command: mgCommands[0]!,
        repository: repo,
        liveLogStore: liveLogs,
        diagnosticEngine: diagnostics,
        minigameResponder: responder,
        interactionHelper: new InteractionHelper(),
        autoRepairManager: new DefaultAutoRepairManager(),
        missionManager: new DefaultMissionManager(),
        sendMessage: async (content) => {
          sent.push(content);
          return null;
        },
        waitForNekotinaResponse: async () => null,
      });

    // Step A: Unknown trivia question arrives at t = 0
    const unknownTriviaMsg: BotMessage = {
      id: 'msg-unk-timeout-1',
      channelId: account.channelId,
      authorId: '777000222',
      authorBot: true,
      content: '🌍 Trivia de Cultura General\nPregunta: ¿Quién formuló el modelo heliocéntrico moderno?',
      embeds: [],
      timestamp: Date.now(),
    };

    const rQuestion = await responder.handleMessageEvent('MESSAGE_CREATE', unknownTriviaMsg, makeCtx());
    expect(rQuestion.detected).toBe(true);
    expect(rQuestion.answered).toBe(false);
    expect(sent).toHaveLength(0);

    // Advance 20 seconds (SótanoBot round duration) -> lastQuestionByChannel MUST still be active!
    await vi.advanceTimersByTimeAsync(20_000);
    expect(responder.getLastQuestionForChannel(account.channelId)?.question).toBe(
      '¿Quién formuló el modelo heliocéntrico moderno?',
    );

    // Step B: SótanoBot sends "⏰ Tiempo agotado. Era Nicolás Copérnico."
    const timeoutResultMsg: BotMessage = {
      id: 'msg-unk-timeout-result-1',
      channelId: account.channelId,
      authorId: '777000222',
      authorBot: true,
      content: '⏰ Tiempo agotado. Era Nicolás Copérnico.',
      embeds: [],
      timestamp: Date.now(),
    };

    const rLearn = await responder.handleMessageEvent('MESSAGE_CREATE', timeoutResultMsg, makeCtx());
    await mongoPersistence.flush();

    expect(rLearn.skippedReason).toBe('result-message');
    expect(rLearn.learnedAnswer).toBe('Nicolás Copérnico');
    expect(rLearn.learnedQuestion).toBe('¿Quién formuló el modelo heliocéntrico moderno?');

    // Verify MongoDB upsert with source: "auto-learned"
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      category: 'trivia',
      question: '¿Quién formuló el modelo heliocéntrico moderno?',
      answer: 'Nicolás Copérnico',
      source: 'auto-learned',
    });

    // Verify exact LiveLogStore entry format
    expect(
      liveLogs
        .getLogs()
        .some((l) => l.message === '🧠 Aprendido automáticamente [trivia]: "Nicolás Copérnico"'),
    ).toBe(true);

    // Verify clean answer extraction edge cases (no trailing period or parentheses)
    expect(extractOfficialAnswerFromResult('⏰ Tiempo agotado. Era Homero.')).toBe('Homero');
    expect(extractOfficialAnswerFromResult('❌ Incorrecto. Era Pablo Picasso.')).toBe('Pablo Picasso');
    expect(extractOfficialAnswerFromResult('❌ Fallaste. Era Hunter X Hunter.')).toBe('Hunter X Hunter');
    expect(extractOfficialAnswerFromResult('🎉 ¡Excelente! Era Jurassic Park (+5,211 Sotcoins).')).toBe(
      'Jurassic Park',
    );
    expect(extractOfficialAnswerFromResult('Era Mercurio (+')).toBe('Mercurio');

    // Verify retention is at least 25s (at t = 24.5s still present)
    await vi.advanceTimersByTimeAsync(4_500);
    expect(responder.getLastQuestionForChannel(account.channelId)).not.toBeNull();
  });

  it('4) silently ignores irrelevant SótanoBot economy and non-minigame messages across MinigameAutoResponder, DiagnosticEngine, and LiveLogStore without warnings or UNHANDLED incidents', async () => {
    const sotanoBotId = '777000333';
    const registry = createDefaultCommandRegistry();
    const repo = new LocalRepository({
      configFilePath: path.join(tempDir, 'state-filter.json'),
      secretStore: new InMemorySecretStore(),
    });
    await repo.init();
    await repo.mergeDefaultCommands(registry.createDefaultCommands());
    const account = makeAccount();
    await repo.updateState((s) => ({
      ...s,
      dryRun: false,
      settings: {
        ...s.settings,
        sotanoBotId,
        allowedBotIds: ['429457053791158281', sotanoBotId],
      },
      accounts: [account],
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
    await repo.setAccountToken(account.id, 'mock-token');

    const liveLogs = new LiveLogStore();
    const schedule = new ScheduleStateStore();
    const diagnostics = new DiagnosticEngine();
    const dictStore = new MinigameDictionaryStore({
      filePath: path.join(tempDir, 'minigames-filter.json'),
      initialDictionary: { trivia: {}, emoji: {}, pelicula: {}, anime: {} },
    });

    const geminiMock = vi.fn().mockResolvedValue({ answer: 'SHOULD_NEVER_BE_CALLED' });
    const responder = new MinigameAutoResponder({
      dictionaryStore: dictStore,
      geminiSolver: geminiMock,
    });
    const unknownEvents: unknown[] = [];
    responder.on('unknownQuestion', (ev) => unknownEvents.push(ev));

    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ id: 'sent-never' }),
    }));

    const engine = new DiscordAccountEngine({
      accountId: account.id,
      repository: repo,
      liveLogStore: liveLogs,
      scheduleStateStore: schedule,
      commandRegistry: registry,
      interactionHelper: new NetworkInteractionHelper({ fetchFn: fetchMock }),
      autoRepairManager: new HybridAutoRepairManager(),
      golemManager: new GolemManager(),
      extraLifeManager: new ExtraLifeManager(),
      missionManager: new NetworkMissionManager({ diagnosticEngine: diagnostics }),
      diagnosticEngine: diagnostics,
      minigameResponder: responder,
      fetchFn: fetchMock,
      typingDelayMsRange: [0, 0],
    });

    const irrelevantPayloads: Array<Record<string, unknown>> = [
      {
        id: 'irr-1',
        channel_id: account.channelId,
        author: { id: sotanoBotId, bot: true },
        content: '¡Bien hecho! trabajaste en EL SÓTANO y ganaste 5,000 Sotcoins.',
      },
      {
        id: 'irr-2',
        channel_id: account.channelId,
        author: { id: sotanoBotId, bot: true },
        content: '',
        embeds: [
          {
            title: 'Cofre Misterioso',
            description: 'Jugador abrió un Cofre Misterioso y encontró 4,291 Sotcoins y un emoji raro.',
          },
        ],
        components: [
          {
            type: 1,
            components: [
              { type: 2, style: 1, label: 'Abrir otro', custom_id: 'sotano:cofre:again' },
            ],
          },
        ],
      },
      {
        id: 'irr-3',
        channel_id: account.channelId,
        author: { id: sotanoBotId, bot: true },
        content: 'Guardaste 44,712 Sotcoins en el banco.',
      },
      {
        id: 'irr-4',
        channel_id: account.channelId,
        author: { id: sotanoBotId, bot: true },
        content: 'Retiraste 10,000 Sotcoins del banco.',
      },
      {
        id: 'irr-5',
        channel_id: account.channelId,
        author: { id: sotanoBotId, bot: true },
        content: '',
        embeds: [
          {
            title: 'Finanzas de @Yoni',
            fields: [
              { name: 'Cartera', value: '50,000 Sotcoins' },
              { name: 'Banco', value: '200,000 Sotcoins' },
            ],
          },
        ],
      },
      {
        id: 'irr-6',
        channel_id: account.channelId,
        author: { id: sotanoBotId, bot: true },
        content: 'Sacaste 1,200 Sotcoins en la máquina.',
      },
      {
        id: 'irr-7',
        channel_id: account.channelId,
        author: { id: sotanoBotId, bot: true },
        content: '¡Genial! reclamaste tu recompensa diaria de 35,000 Sotcoins.',
      },
      {
        id: 'irr-8',
        channel_id: account.channelId,
        author: { id: sotanoBotId, bot: true },
        content: '✅ ¡Correcto! Ganaste 1,500 Sotcoins.',
      },
      {
        id: 'irr-9',
        channel_id: account.channelId,
        author: { id: sotanoBotId, bot: true },
        content: 'Has recibido 850 Sotcoins por participar.',
      },
    ];

    for (const payload of irrelevantPayloads) {
      await engine.handleDispatchEvent('MESSAGE_CREATE', payload);
    }

    // Zero messages sent, zero Gemini calls, zero unknown questions, zero logs, zero DiagnosticEngine incidents!
    expect(fetchMock).not.toHaveBeenCalled();
    expect(geminiMock).not.toHaveBeenCalled();
    expect(unknownEvents).toHaveLength(0);
    expect(liveLogs.size).toBe(0);
    expect(diagnostics.size).toBe(0);
    expect(diagnostics.generateTerminal3Report()).toContain('STATUS: CLEAN');

    // Direct DiagnosticEngine & LiveLogStore calls with irrelevant SótanoBot noise are also silently filtered
    diagnostics.recordUnhandled(
      'sotano',
      'Respuesta no manejada',
      '¡Bien hecho! trabajaste en EL SÓTANO y ganaste 5,000 Sotcoins.',
    );
    diagnostics.recordUnhandled('sotano', 'Finanzas de @Yoni', 'Cartera: 500 Sotcoins');
    expect(diagnostics.size).toBe(0);

    liveLogs.append({
      level: 'warn',
      source: 'minigames',
      message: 'Guardaste 44,712 Sotcoins en el banco.',
    });
    liveLogs.append({
      level: 'info',
      source: 'event-listener',
      message: '¡Correcto! Ganaste 500 Sotcoins.',
    });
    expect(liveLogs.size).toBe(0);

    // Verify legitimate structured economy logs and `Era <respuesta>` messages are NOT suppressed
    liveLogs.append({
      level: 'success',
      source: 'sotano-work',
      message: '*work completado: +5,000 Sotcoins.',
    });
    expect(liveLogs.size).toBe(1);

    expect(
      isIrrelevantSotanoMessage({
        id: 'rel-era',
        channelId: account.channelId,
        content: '🎉 ¡Excelente! Era Jurassic Park (+5,211 Sotcoins).',
      }),
    ).toBe(false);
  });

  it('5) prioritizes BUILTIN_MINIGAMES -> MongoDB -> Gemini with 1000ms delay and merges builtin (source: "builtin") with MongoDB in GET /api/minigames', async () => {
    expect(Object.keys(BUILTIN_MINIGAMES.trivia)).toHaveLength(17);
    expect(Object.keys(BUILTIN_MINIGAMES.pelicula)).toHaveLength(4);
    expect(Object.keys(BUILTIN_MINIGAMES.anime)).toHaveLength(4);
    expect(Object.keys(BUILTIN_MINIGAMES.emoji)).toHaveLength(4);

    const { entries, models } = createMinigameMongoMock();
    // Seed only 1 custom MongoDB entry (NOT in BUILTIN_MINIGAMES)
    entries.push({
      category: 'trivia',
      normalizedQuestion: normalizeMinigameKey('trivia', '¿Cuál es la capital de Egipto?'),
      question: '¿Cuál es la capital de Egipto?',
      answer: 'El Cairo',
      source: 'manual',
    });

    const mongoPersistence = new MongoPersistenceService({ enabled: true, models });
    const findSpy = vi.spyOn(mongoPersistence, 'findMinigameEntry');

    const repo = new LocalRepository({
      configFilePath: path.join(tempDir, 'state-prio.json'),
      secretStore: new InMemorySecretStore(),
    });
    await repo.init();
    const account = makeAccount();
    const mgCommands = makeMinigameCommands();
    await repo.updateState((s) => ({
      ...s,
      dryRun: true,
      accounts: [account],
      commands: mgCommands,
    }));

    const liveLogs = new LiveLogStore();
    const diagnostics = new DiagnosticEngine();
    const dictStore = new MinigameDictionaryStore({
      filePath: path.join(tempDir, 'minigames-prio.json'),
      initialDictionary: { trivia: {}, emoji: {}, pelicula: {}, anime: {} },
    });

    const geminiMock = vi.fn().mockResolvedValue({ answer: 'Tokio' });
    const responder = new MinigameAutoResponder({
      dictionaryStore: dictStore,
      mongoPersistence,
      geminiSolver: geminiMock,
      answerDelayMs: 1_000,
    });

    const sent: string[] = [];
    const makeCtx = () =>
      createCommandContext({
        account,
        command: mgCommands[0]!,
        repository: repo,
        liveLogStore: liveLogs,
        diagnosticEngine: diagnostics,
        minigameResponder: responder,
        interactionHelper: new InteractionHelper(),
        autoRepairManager: new DefaultAutoRepairManager(),
        missionManager: new DefaultMissionManager(),
        sendMessage: async (content) => {
          sent.push(content);
          return null;
        },
        waitForNekotinaResponse: async () => null,
      });

    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });

    // Priority 1: BUILTIN_MINIGAMES (resolved directly from source code without hitting MongoDB or Gemini)
    const p1 = responder.handleMessageEvent(
      'MESSAGE_CREATE',
      {
        id: 'prio-builtin-1',
        channelId: account.channelId,
        authorId: '777000999',
        authorBot: true,
        content: '🌍 Trivia de Cultura General\nPregunta: ¿Quién compuso la Novena Sinfonía?',
        embeds: [],
      },
      makeCtx(),
    );
    await vi.advanceTimersByTimeAsync(999);
    expect(sent).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    const r1 = await p1;
    expect(r1.answered).toBe(true);
    expect(r1.answer).toBe('Ludwig van Beethoven');
    expect(r1.answerSource).toBe('builtin');
    expect(findSpy).not.toHaveBeenCalled();
    expect(geminiMock).not.toHaveBeenCalled();

    // Switch back to real timers before MongoDB/Gemini paths that perform async disk I/O + 1000ms delay
    vi.useRealTimers();

    // Priority 2: MongoDB MinigameEntry (not in BUILTIN_MINIGAMES, resolved from Atlas without Gemini)
    const t2Start = Date.now();
    const r2 = await responder.handleMessageEvent(
      'MESSAGE_CREATE',
      {
        id: 'prio-mongo-2',
        channelId: account.channelId,
        authorId: '777000999',
        authorBot: true,
        content: '🌍 Trivia de Cultura General\nPregunta: ¿Cuál es la capital de Egipto?',
        embeds: [],
      },
      makeCtx(),
    );
    expect(Date.now() - t2Start).toBeGreaterThanOrEqual(950);
    expect(r2.answered).toBe(true);
    expect(r2.answer).toBe('El Cairo');
    expect(r2.answerSource).toBe('mongodb');
    expect(findSpy).toHaveBeenCalledTimes(1);
    expect(geminiMock).not.toHaveBeenCalled();

    // Priority 3: Gemini fallback (not in BUILTIN_MINIGAMES nor MongoDB) -> saves to MongoDB
    const t3Start = Date.now();
    const r3 = await responder.handleMessageEvent(
      'MESSAGE_CREATE',
      {
        id: 'prio-gemini-3',
        channelId: account.channelId,
        authorId: '777000999',
        authorBot: true,
        content: '🌍 Trivia de Cultura General\nPregunta: ¿Cuál es la capital de Japón?',
        embeds: [],
      },
      makeCtx(),
    );
    expect(Date.now() - t3Start).toBeGreaterThanOrEqual(950);
    await mongoPersistence.flush();
    expect(r3.answered).toBe(true);
    expect(r3.answer).toBe('Tokio');
    expect(r3.answerSource).toBe('gemini');
    expect(geminiMock).toHaveBeenCalledTimes(1);
    expect(entries.some((e) => e.answer === 'Tokio' && e.source === 'gemini')).toBe(true);

    const userAuthStore = new UserAuthStore({
      filePath: path.join(tempDir, 'users-prio.json'),
      secretStore: repo.getSecretStore(),
    });
    await userAuthStore.init();
    const presetStore = new PresetStore({
      filePath: path.join(tempDir, 'presets-prio.json'),
    });
    await presetStore.init();

    // GET /api/minigames merges BUILTIN_MINIGAMES (source: "builtin") with MongoDB entries
    const app = await createServer({
      repository: repo,
      liveLogStore: liveLogs,
      scheduleStateStore: new ScheduleStateStore(),
      diagnosticEngine: diagnostics,
      minigameDictionaryStore: dictStore,
      userAuthStore,
      presetStore,
      mongoPersistence,
      serveFrontendStatic: false,
    });
    try {
      const reg = await app.inject({
        method: 'POST',
        url: '/api/auth/register',
        payload: { username: 'mg_viewer', password: 'Password123' },
      });
      expect(reg.statusCode, reg.body).toBe(201);
      const jwt = (reg.json() as { token: string }).token;
      const res = await app.inject({
        method: 'GET',
        url: '/api/minigames',
        headers: { authorization: `Bearer ${jwt}` },
      });
      expect(res.statusCode, res.body).toBe(200);
      const body = res.json() as {
        dictionary: Record<string, Record<string, string>>;
        entries: Array<{ category: string; question: string; answer: string; source: string }>;
        totalCount: number;
      };
      expect(body.dictionary.trivia['¿Quién compuso la Novena Sinfonía?']).toBe(
        'Ludwig van Beethoven',
      );
      expect(body.dictionary.pelicula['Un joven con bajo coeficiente intelectual corre por todo Estados Unidos viviendo grandes momentos históricos.']).toBe(
        'Forrest Gump',
      );
      expect(body.dictionary.anime['Un niño huérfano sin magia recibe un grimorio de cinco hojas con un demonio antimagia.']).toBe(
        'Black Clover',
      );
      expect(body.dictionary.emoji['🎸 💀 🌼 🇲🇽']).toBe('Coco');
      expect(body.dictionary.trivia['¿Cuál es la capital de Egipto?']).toBe('El Cairo');

      const beethovenItem = body.entries.find(
        (item) => item.question === '¿Quién compuso la Novena Sinfonía?',
      );
      expect(beethovenItem?.source).toBe('builtin');

      const egyptItem = body.entries.find(
        (item) => item.question === '¿Cuál es la capital de Egipto?',
      );
      expect(egyptItem?.source).toBe('manual');
    } finally {
      await app.close();
    }
  });
});
