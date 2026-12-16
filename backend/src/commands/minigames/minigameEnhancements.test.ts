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
  parseSotanoCooldownMs,
} from './minigame-answers.js';
import {
  DEFAULT_SOTANO_COFRE_INTERVAL_SEC,
  SOTANO_COFRE_COMMAND_ID,
} from '../sotano-cofre/sotanoCofreCommand.js';
import {
  DEFAULT_SOTANO_WORK_INTERVAL_SEC,
  SOTANO_WORK_COMMAND_ID,
} from '../sotano-work/sotanoWorkCommand.js';
import { DEFAULT_GEMINI_TIMEOUT_MS } from '../../services/geminiSolver.js';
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
    expect(Object.keys(BUILTIN_MINIGAMES.trivia)).toHaveLength(26);
    expect(Object.keys(BUILTIN_MINIGAMES.pelicula)).toHaveLength(18);
    expect(Object.keys(BUILTIN_MINIGAMES.anime)).toHaveLength(16);
    expect(Object.keys(BUILTIN_MINIGAMES.emoji)).toHaveLength(10);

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

  it('6) deduplicates concurrent MESSAGE_CREATE / MESSAGE_UPDATE calls during async MongoDB lookups so answers are never sent twice', async () => {
    const { entries, models } = createMinigameMongoMock();
    entries.push({
      category: 'trivia',
      normalizedQuestion: normalizeMinigameKey('trivia', '¿Cuál es el río más largo de América?'),
      question: '¿Cuál es el río más largo de América?',
      answer: 'Amazonas',
      source: 'manual',
    });

    // Simulate realistic async Atlas latency (25ms) to expose any race condition before await resolves
    const originalFindOne = models.MinigameEntry.findOne!;
    models.MinigameEntry.findOne = async (filter) => {
      await new Promise((r) => setTimeout(r, 25));
      return originalFindOne(filter);
    };

    const mongoPersistence = new MongoPersistenceService({ enabled: true, models });
    const findSpy = vi.spyOn(mongoPersistence, 'findMinigameEntry');

    const repo = new LocalRepository({
      configFilePath: path.join(tempDir, 'state-dedup.json'),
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

    const responder = new MinigameAutoResponder({
      dictionaryStore: new MinigameDictionaryStore({
        filePath: path.join(tempDir, 'minigames-dedup.json'),
        initialDictionary: { trivia: {}, emoji: {}, pelicula: {}, anime: {} },
      }),
      mongoPersistence,
      geminiSolver: async () => ({ answer: null }),
      answerDelayMs: 50,
    });

    const sent: string[] = [];
    const makeCtx = () =>
      createCommandContext({
        account,
        command: mgCommands[0]!,
        repository: repo,
        liveLogStore: new LiveLogStore(),
        diagnosticEngine: new DiagnosticEngine(),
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

    const incomingQuestion: BotMessage = {
      id: 'race-msg-999',
      channelId: account.channelId,
      authorId: '777000999',
      authorBot: true,
      content: '🌍 Trivia de Cultura General\nPregunta: ¿Cuál es el río más largo de América?',
      embeds: [],
    };

    // Fire 3 concurrent calls (simulating subscribeToMessageEvents + waitForNekotinaResponse + processIncomingMessage)
    const [r1, r2, r3] = await Promise.all([
      responder.handleMessageEvent('MESSAGE_CREATE', incomingQuestion, makeCtx()),
      responder.handleMessageEvent('MESSAGE_CREATE', incomingQuestion, makeCtx()),
      responder.handleMessageEvent('MESSAGE_CREATE', incomingQuestion, makeCtx()),
    ]);

    expect([r1, r2, r3].filter((r) => r.answered)).toHaveLength(1);
    expect([r1, r2, r3].filter((r) => r.skippedReason === 'duplicate-message')).toHaveLength(2);
    expect(findSpy).toHaveBeenCalledTimes(1);
    expect(sent).toEqual(['Amazonas']);

    // Follow-up MESSAGE_UPDATE for the same message ID must also be skipped
    const rUpdate = await responder.handleMessageEvent('MESSAGE_UPDATE', incomingQuestion, makeCtx());
    expect(rUpdate.answered).toBe(false);
    expect(rUpdate.skippedReason).toBe('duplicate-message');
    expect(sent).toEqual(['Amazonas']);
  });

  it('7) blocks the next command in the same channel while a previous command is awaiting a response / sending its minigame answer', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });

    const repo = new LocalRepository({
      configFilePath: path.join(tempDir, 'state-gate.json'),
      secretStore: new InMemorySecretStore(),
    });
    await repo.init();

    const account = makeAccount({ id: 'acc-gate', channelId: 'chan-gate-1' });
    await repo.setAccountToken(account.id, 'test-token-gate');

    const registry = createDefaultCommandRegistry();
    const triviaCmd = registry.get(SOTANO_TRIVIA_COMMAND_ID)!.defaultCommand();
    triviaCmd.enabled = true;
    triviaCmd.intervalSec = 300;

    const workCmd = registry.get('sotano-work')!.defaultCommand();
    workCmd.enabled = true;
    workCmd.intervalSec = 300;

    await repo.updateState((s) => ({
      ...s,
      dryRun: false,
      settings: {
        ...s.settings,
        sotanoBotId: '777000999',
        allowedBotIds: ['777000999'],
      },
      accounts: [account],
      commands: [triviaCmd, workCmd],
    }));

    const liveLogs = new LiveLogStore();
    const schedule = new ScheduleStateStore();
    const diagnostics = new DiagnosticEngine();
    const sentMessages: string[] = [];

    const responder = new MinigameAutoResponder({
      dictionaryStore: new MinigameDictionaryStore({
        filePath: path.join(tempDir, 'minigames-gate.json'),
        initialDictionary: { trivia: {}, emoji: {}, pelicula: {}, anime: {} },
      }),
      geminiSolver: async () => ({ answer: null }),
      answerDelayMs: 1_000,
    });

    const engine = new DiscordAccountEngine({
      accountId: account.id,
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
      typingDelayMsRange: [0, 0],
      dispatchCadenceMs: 5_000,
      fetchFn: async (url, init) => {
        if (url.endsWith('/messages')) {
          const body = JSON.parse(String(init?.body ?? '{}')) as { content?: string };
          if (body.content) sentMessages.push(body.content);
          return {
            ok: true,
            status: 200,
            text: async () => JSON.stringify({ id: `sent-${sentMessages.length}`, channel_id: account.channelId, content: body.content ?? '' }),
          };
        }
        return { ok: true, status: 204, text: async () => '' };
      },
    });

    // Stub connectGateway so unit test drives Gateway events directly without network sockets
    vi.spyOn(engine, 'connectGateway').mockResolvedValue(undefined);

    try {
      await engine.start();

      // At T=2s, *trivia fires first (stagger=2s). *work is scheduled for T=5s (stagger=5s).
      await vi.advanceTimersByTimeAsync(2_100);
      expect(sentMessages).toEqual(['*trivia']);
      expect(engine.isChannelAwaitingResponse(account.channelId)).toBe(true);

      // Advance to T=7s (past *work's T=5s timer AND the 5s dispatcher tick!) while SótanoBot hasn't answered yet
      await vi.advanceTimersByTimeAsync(5_000);
      expect(sentMessages).toEqual(['*trivia']); // *work MUST NOT interrupt *trivia!

      // Now SótanoBot sends the trivia question -> Farmea starts 1000ms answer delay
      const questionPromise = engine.handleDispatchEvent('MESSAGE_CREATE', {
        id: 'gate-trivia-q1',
        channel_id: account.channelId,
        author: { id: '777000999', bot: true },
        content: '🌍 Trivia de Cultura General\nPregunta: ¿Quién es el autor de La Odisea?',
        embeds: [],
      });

      // After 500ms (still inside 1000ms delay), neither Homero nor *work has been sent
      await vi.advanceTimersByTimeAsync(500);
      expect(sentMessages).toEqual(['*trivia']);
      expect(engine.isChannelAwaitingResponse(account.channelId)).toBe(true);

      // Finish the 1000ms delay -> "Homero" is sent!
      await vi.advanceTimersByTimeAsync(600);
      await questionPromise;
      expect(sentMessages).toEqual(['*trivia', 'Homero']);

      // SótanoBot confirms result -> releases post-answer settle window immediately
      await engine.handleDispatchEvent('MESSAGE_CREATE', {
        id: 'gate-trivia-res1',
        channel_id: account.channelId,
        author: { id: '777000999', bot: true },
        content: '🎉 ¡Correcto! Era Homero (+2,500 Sotcoins).',
        embeds: [],
      });
      expect(engine.isChannelAwaitingResponse(account.channelId)).toBe(false);

      // Next 5-second dispatcher tick now dispatches *work cleanly AFTER *trivia + Homero finished!
      await vi.advanceTimersByTimeAsync(5_000);
      expect(sentMessages).toEqual(['*trivia', 'Homero', '*work']);
    } finally {
      await engine.stop();
    }
  });

  it('8) auto-learns Frieren on MESSAGE_UPDATE "⏰ Tiempo agotado. Era Frieren." without sending any chat reply, tracks processedQuestionIds, and runs *anime through fast 8s Gemini', async () => {
    const { entries, models } = createMinigameMongoMock();
    const mongoPersistence = new MongoPersistenceService({ enabled: true, models });

    const repo = new LocalRepository({
      configFilePath: path.join(tempDir, 'state-frieren.json'),
      secretStore: new InMemorySecretStore(),
    });
    await repo.init();
    const account = makeAccount({ id: 'acc-frieren', channelId: 'chan-frieren' });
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
      filePath: path.join(tempDir, 'minigames-frieren.json'),
      initialDictionary: { trivia: {}, emoji: {}, pelicula: {}, anime: {} },
    });

    const geminiCalls: Array<{ category: string; question: string; timeoutMs?: number }> = [];
    const geminiMock = vi.fn().mockImplementation(async (params) => {
      geminiCalls.push({
        category: params.category,
        question: params.question,
        timeoutMs: params.timeoutMs,
      });
      // First question (Frieren) returns null to test timeout auto-learning; second (Haikyuu) returns fast answer
      if (params.question.toLowerCase().includes('voleibol')) {
        return { answer: 'Haikyuu' };
      }
      return { answer: null, error: 'Gemini timeout (8s)' };
    });

    const responder = new MinigameAutoResponder({
      dictionaryStore: dictStore,
      mongoPersistence,
      geminiSolver: geminiMock,
      answerDelayMs: 10,
    });

    const sent: string[] = [];
    const makeCtx = () =>
      createCommandContext({
        account,
        command: mgCommands[3]!, // sotano-anime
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

    expect(DEFAULT_GEMINI_TIMEOUT_MS).toBe(8_000);

    // 1. Unknown *anime question arrives (Frieren) -> Gemini called with 8s timeout, fails cleanly
    const frierenQuestionMsg: BotMessage = {
      id: 'anime-frieren-msg-1',
      channelId: account.channelId,
      authorId: '777000999',
      authorBot: true,
      content: '',
      embeds: [
        {
          title: '📺 Adivina el Anime',
          description:
            '🔎 Pista: Una maga elfa inmortal viaja tras la muerte de sus antiguos compañeros héroes para comprender a los humanos.\n⏳ Escribe tu respuesta (20s)',
        },
      ],
    };

    const rCreate = await responder.handleMessageEvent('MESSAGE_CREATE', frierenQuestionMsg, makeCtx());
    expect(rCreate.answered).toBe(false);
    expect(geminiCalls).toHaveLength(1);
    expect(geminiCalls[0]).toMatchObject({
      category: 'anime',
      timeoutMs: 8_000,
    });
    expect(sent).toHaveLength(0);

    // 2. Repeated MESSAGE_UPDATE of the SAME question ID (without result yet) is ignored by processedQuestionIds
    const rEditSame = await responder.handleMessageEvent(
      'MESSAGE_UPDATE',
      {
        ...frierenQuestionMsg,
        embeds: [
          {
            title: '📺 Adivina el Anime',
            description:
              '🔎 Pista: Una maga elfa inmortal viaja tras la muerte de sus antiguos compañeros héroes para comprender a los humanos.\n⏳ Quedan 10s',
          },
        ],
      },
      makeCtx(),
    );
    expect(rEditSame.answered).toBe(false);
    expect(rEditSame.skippedReason).toBe('duplicate-message');
    expect(geminiCalls).toHaveLength(1);
    expect(sent).toHaveLength(0);

    // 3. SótanoBot edits the message (`MESSAGE_UPDATE`) with `⏰ Tiempo agotado. Era Frieren.`
    // Must save Frieren in MongoDB (`source: "auto-learned"`) and NEVER send any message to Discord!
    const rTimeoutEdit = await responder.handleMessageEvent(
      'MESSAGE_UPDATE',
      {
        id: 'anime-frieren-msg-1',
        channelId: account.channelId,
        authorId: '777000999',
        authorBot: true,
        content: '⏰ Tiempo agotado. Era Frieren.',
        embeds: [
          {
            title: '📺 Adivina el Anime',
            description:
              '🔎 Pista: Una maga elfa inmortal viaja tras la muerte de sus antiguos compañeros héroes para comprender a los humanos.\n⏰ Tiempo agotado. Era Frieren.',
          },
        ],
      },
      makeCtx(),
    );
    await mongoPersistence.flush();

    expect(rTimeoutEdit.answered).toBe(false);
    expect(rTimeoutEdit.skippedReason).toBe('result-message');
    expect(rTimeoutEdit.learnedAnswer).toBe('Frieren');
    expect(sent).toHaveLength(0); // NEVER replied on a finished MESSAGE_UPDATE!

    const savedFrieren = entries.find(
      (e) => e.category === 'anime' && e.answer === 'Frieren' && e.source === 'auto-learned',
    );
    expect(savedFrieren).toBeDefined();

    // 4. Finished result banners without Era (¡Excelente, ¡Acertaste, ¡Correcto, Incorrecto, Fallaste)
    // must ALSO return immediately without sending any chat reply
    for (const finishedText of [
      '🎉 ¡Excelente @Yonier!',
      '✅ ¡Acertaste la respuesta!',
      '🎉 ¡Correcto!',
      '❌ Incorrecto.',
      '❌ Fallaste.',
    ]) {
      const rFin = await responder.handleMessageEvent(
        'MESSAGE_UPDATE',
        {
          id: `fin-${finishedText}`,
          channelId: account.channelId,
          authorId: '777000999',
          authorBot: true,
          content: finishedText,
          embeds: [],
        },
        makeCtx(),
      );
      expect(rFin.answered).toBe(false);
      expect(rFin.skippedReason).toBe('result-message');
    }
    expect(sent).toHaveLength(0);

    // 5. New *anime question (Haikyuu) flows fast through Gemini (8s timeout) and replies cleanly
    const rHaikyuu = await responder.handleMessageEvent(
      'MESSAGE_CREATE',
      {
        id: 'anime-haikyuu-msg-2',
        channelId: account.channelId,
        authorId: '777000999',
        authorBot: true,
        content:
          '📺 Adivina el Anime\n🔎 Pista: Un estudiante bajito apasionado por el voleibol entra al equipo de Karasuno.\n⏳ Escribe tu respuesta (20s)',
        embeds: [],
      },
      makeCtx(),
    );
    expect(rHaikyuu.answered).toBe(true);
    expect(rHaikyuu.answer).toBe('Haikyuu');
    expect(rHaikyuu.answerSource).toBe('gemini');
    expect(sent).toEqual(['Haikyuu']);
  });

  it('9) defaults *work and *cofre to 305s and reprograms nextRunAt in memory & MongoDB on SótanoBot cooldown "debes esperar 4m 34s"', async () => {
    expect(DEFAULT_SOTANO_WORK_INTERVAL_SEC).toBe(305);
    expect(DEFAULT_SOTANO_COFRE_INTERVAL_SEC).toBe(305);

    const parsedCooldownMs = parseSotanoCooldownMs(
      '⏳ @Yonier, debes esperar 4m 34s para volver a usar este comando',
    );
    expect(parsedCooldownMs).toBe((4 * 60 + 34 + 3) * 1000); // 277,000ms

    const { models } = createMinigameMongoMock();
    const persistedSchedules: Array<{ filter: Record<string, unknown>; update: Record<string, unknown> }> = [];
    models.AccountProfile.updateOne = async (filter, update) => {
      persistedSchedules.push({ filter, update });
      return { matchedCount: 1 };
    };

    const mongoPersistence = new MongoPersistenceService({ enabled: true, models });
    const schedule = new ScheduleStateStore();
    const detachSchedule = mongoPersistence.attachScheduleListener(schedule);

    const repo = new LocalRepository({
      configFilePath: path.join(tempDir, 'state-cooldown.json'),
      secretStore: new InMemorySecretStore(),
    });
    await repo.init();

    const account = makeAccount({ id: 'acc-cd', channelId: 'chan-cd-1' });
    const registry = createDefaultCommandRegistry();
    const workCmd = registry.get(SOTANO_WORK_COMMAND_ID)!.defaultCommand();
    const cofreCmd = registry.get(SOTANO_COFRE_COMMAND_ID)!.defaultCommand();
    expect(workCmd.intervalSec).toBe(305);
    expect(cofreCmd.intervalSec).toBe(305);

    workCmd.enabled = true;
    cofreCmd.enabled = true;

    await repo.updateState((s) => ({
      ...s,
      dryRun: true,
      settings: {
        ...s.settings,
        sotanoBotId: '777000999',
        allowedBotIds: ['777000999'],
      },
      accounts: [account],
      commands: [workCmd, cofreCmd],
    }));

    const liveLogs = new LiveLogStore();
    const diagnostics = new DiagnosticEngine();
    const engine = new DiscordAccountEngine({
      accountId: account.id,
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
    });

    try {
      await engine.start();

      // Sub-5min interval overrides on *work / *cofre are lifted to 305s minimum
      expect(
        engine.resolveEffectiveIntervalSec(
          { ...account, commandOverrides: { 'sotano-work': { intervalSec: 60 } } },
          workCmd,
        ),
      ).toBe(305);
      expect(
        engine.resolveEffectiveIntervalSec(
          { ...account, commandOverrides: { 'sotano-cofre': { intervalSec: 120 } } },
          cofreCmd,
        ),
      ).toBe(305);

      // Simulate *work being sent (recorded as lastSentCommandByChannel)
      await engine.runCommandNow(SOTANO_WORK_COMMAND_ID);

      // SótanoBot responds with real cooldown: "⏳ @Yonier, debes esperar 4m 34s para volver a usar este comando"
      const beforeCooldown = Date.now();
      await engine.handleDispatchEvent('MESSAGE_CREATE', {
        id: 'sotano-cd-msg-1',
        channel_id: account.channelId,
        author: { id: '777000999', bot: true },
        content: '⏳ @Yonier, debes esperar 4m 34s para volver a usar este comando',
        embeds: [],
      });
      await mongoPersistence.flush();

      const updatedNextRunAt = schedule.getNextRun(account.id, SOTANO_WORK_COMMAND_ID);
      expect(updatedNextRunAt).not.toBeNull();
      const expectedMs = (4 * 60 + 34 + 3) * 1000;
      expect(updatedNextRunAt! - beforeCooldown).toBeGreaterThanOrEqual(expectedMs - 1_500);
      expect(updatedNextRunAt! - beforeCooldown).toBeLessThanOrEqual(expectedMs + 2_500);

      // Verify MongoDB persistence received the updated nextRunAt for sotano-work
      expect(
        persistedSchedules.some((call) => {
          const $set = (call.update.$set ?? {}) as Record<string, unknown>;
          return (
            call.filter.accountId === account.id &&
            call.filter['commands.commandId'] === SOTANO_WORK_COMMAND_ID &&
            $set['commands.$.nextRunAt'] === updatedNextRunAt
          );
        }),
      ).toBe(true);
    } finally {
      detachSchedule();
      await engine.stop();
    }
  });

  it('10) enforces exclusive 1-minigame-at-a-time per channel (blocks *trivia while *pelicula is active and releases immediately on result or 20s TTL)', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });

    const repo = new LocalRepository({
      configFilePath: path.join(tempDir, 'state-mg-lock.json'),
      secretStore: new InMemorySecretStore(),
    });
    await repo.init();

    const account = makeAccount({ id: 'acc-mg-lock', channelId: 'chan-mg-lock' });
    await repo.setAccountToken(account.id, 'tok-mg-lock');

    const registry = createDefaultCommandRegistry();
    const peliculaCmd = registry.get(SOTANO_PELICULA_COMMAND_ID)!.defaultCommand();
    peliculaCmd.enabled = true;
    peliculaCmd.intervalSec = 300;

    const triviaCmd = registry.get(SOTANO_TRIVIA_COMMAND_ID)!.defaultCommand();
    triviaCmd.enabled = true;
    triviaCmd.intervalSec = 300;

    await repo.updateState((s) => ({
      ...s,
      dryRun: false,
      settings: {
        ...s.settings,
        sotanoBotId: '777000999',
        allowedBotIds: ['777000999'],
      },
      accounts: [account],
      commands: [peliculaCmd, triviaCmd],
    }));

    const liveLogs = new LiveLogStore();
    const schedule = new ScheduleStateStore();
    const diagnostics = new DiagnosticEngine();
    const sentMessages: string[] = [];

    const responder = new MinigameAutoResponder({
      dictionaryStore: new MinigameDictionaryStore({
        filePath: path.join(tempDir, 'minigames-lock.json'),
        initialDictionary: { trivia: {}, emoji: {}, pelicula: {}, anime: {} },
      }),
      geminiSolver: async () => ({ answer: null }),
      answerDelayMs: 500,
    });

    const engine = new DiscordAccountEngine({
      accountId: account.id,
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
      typingDelayMsRange: [0, 0],
      dispatchCadenceMs: 5_000,
      fetchFn: async (url, init) => {
        if (url.endsWith('/messages')) {
          const body = JSON.parse(String(init?.body ?? '{}')) as { content?: string };
          if (body.content) sentMessages.push(body.content);
          return {
            ok: true,
            status: 200,
            text: async () =>
              JSON.stringify({
                id: `sent-${sentMessages.length}`,
                channel_id: account.channelId,
                content: body.content ?? '',
              }),
          };
        }
        return { ok: true, status: 204, text: async () => '' };
      },
    });
    vi.spyOn(engine, 'connectGateway').mockResolvedValue(undefined);

    try {
      await engine.start();

      // T=2s -> *pelicula fires first; activeMinigameByChannel is locked
      await vi.advanceTimersByTimeAsync(2_100);
      expect(sentMessages).toEqual(['*pelicula']);
      expect(engine.hasActiveMinigameInChannel(account.channelId)).toBe(true);

      // SótanoBot posts an unknown *pelicula clue (module settles as unknown, but SótanoBot's 20s round is STILL open!)
      await engine.handleDispatchEvent('MESSAGE_CREATE', {
        id: 'pel-open-1',
        channel_id: account.channelId,
        author: { id: '777000999', bot: true },
        content:
          '🎬 Adivina la Película\n🔎 Pista: Una película desconocida de prueba en el espacio profundo.\n⏳ Escribe tu respuesta (20s)',
        embeds: [],
      });

      // Even after *trivia's T=5s timer and another 5s dispatcher tick (T=12s), *trivia MUST NOT fire while *pelicula is active!
      await vi.advanceTimersByTimeAsync(10_000);
      expect(sentMessages).toEqual(['*pelicula']);
      expect(engine.hasActiveMinigameInChannel(account.channelId)).toBe(true);

      // SótanoBot closes *pelicula with a result -> releases activeMinigameByChannel IMMEDIATELY!
      await engine.handleDispatchEvent('MESSAGE_CREATE', {
        id: 'pel-res-1',
        channel_id: account.channelId,
        author: { id: '777000999', bot: true },
        content: '⏰ Tiempo agotado. La película era Interstellar.',
        embeds: [],
      });
      expect(engine.hasActiveMinigameInChannel(account.channelId)).toBe(false);

      // Next 5s dispatcher tick now sends *trivia cleanly!
      await vi.advanceTimersByTimeAsync(5_000);
      expect(sentMessages).toEqual(['*pelicula', '*trivia']);
    } finally {
      await engine.stop();
    }
  });

  it('11) discards late Gemini replies (>18s elapsed or after round already closed) without sending anything to Discord', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });

    const { entries, models } = createMinigameMongoMock();
    const mongoPersistence = new MongoPersistenceService({ enabled: true, models });

    const repo = new LocalRepository({
      configFilePath: path.join(tempDir, 'state-stale.json'),
      secretStore: new InMemorySecretStore(),
    });
    await repo.init();
    const account = makeAccount({ id: 'acc-stale', channelId: 'chan-stale' });
    const mgCommands = makeMinigameCommands();
    await repo.updateState((s) => ({
      ...s,
      dryRun: true,
      accounts: [account],
      commands: mgCommands,
    }));

    const sent: string[] = [];
    let resolveSlowGemini: ((val: { answer: string | null }) => void) | null = null;
    const responder = new MinigameAutoResponder({
      dictionaryStore: new MinigameDictionaryStore({
        filePath: path.join(tempDir, 'minigames-stale.json'),
        initialDictionary: { trivia: {}, emoji: {}, pelicula: {}, anime: {} },
      }),
      mongoPersistence,
      useBuiltinDictionary: false,
      answerDelayMs: 1_000,
      maxGeminiReplyWindowMs: 18_000,
      geminiSolver: () =>
        new Promise((resolve) => {
          resolveSlowGemini = resolve;
        }),
    });

    const makeCtx = () =>
      createCommandContext({
        account,
        command: mgCommands[2]!,
        repository: repo,
        liveLogStore: new LiveLogStore(),
        diagnosticEngine: new DiagnosticEngine(),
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

    // Case A: Gemini resolves AFTER 19 seconds (> 18s limit) -> discarded, NOT sent to Discord!
    const pLate = responder.handleMessageEvent(
      'MESSAGE_CREATE',
      {
        id: 'stale-q-1',
        channelId: account.channelId,
        authorId: '777000999',
        authorBot: true,
        content:
          '🎬 Adivina la Película\n🔎 Pista: Película misteriosa que tarda demasiado en Gemini.\n⏳ Escribe tu respuesta (20s)',
        embeds: [],
      },
      makeCtx(),
    );
    await vi.advanceTimersByTimeAsync(19_000);
    resolveSlowGemini!({ answer: 'Coco' });
    const rLate = await pLate;
    expect(rLate.answered).toBe(false);
    expect(rLate.skippedReason).toBe('stale-gemini');
    expect(sent).toHaveLength(0);

    // Case B: Round closes via SótanoBot result BEFORE Gemini resolves -> discarded, NOT sent to Discord!
    const pClosed = responder.handleMessageEvent(
      'MESSAGE_CREATE',
      {
        id: 'stale-q-2',
        channelId: account.channelId,
        authorId: '777000999',
        authorBot: true,
        content:
          '🎬 Adivina la Película\n🔎 Pista: Otra película cerrada antes de tiempo.\n⏳ Escribe tu respuesta (20s)',
        embeds: [],
      },
      makeCtx(),
    );
    await vi.advanceTimersByTimeAsync(2_000);
    // SótanoBot closes round with official answer while Gemini is still pending
    await responder.handleMessageEvent(
      'MESSAGE_CREATE',
      {
        id: 'stale-res-2',
        channelId: account.channelId,
        authorId: '777000999',
        authorBot: true,
        content: '❌ Incorrecto. La película era Matrix.',
        embeds: [],
      },
      makeCtx(),
    );
    resolveSlowGemini!({ answer: 'WrongLateGuess' });
    const rClosed = await pClosed;
    await mongoPersistence.flush();

    expect(rClosed.answered).toBe(false);
    expect(rClosed.skippedReason).toBe('stale-gemini');
    expect(sent).toHaveLength(0); // NEVER sent late guess to channel!
    // Official auto-learned answer ("Matrix") was preserved and NOT overwritten by Gemini's late guess
    expect(entries.some((e) => e.answer === 'Matrix' && e.source === 'auto-learned')).toBe(true);
    expect(entries.some((e) => e.answer === 'WrongLateGuess')).toBe(false);
  });

  it('12) auto-learns case-insensitive "❌ Incorrecto. La película era Coco." and includes all 5 new BUILTIN_MINIGAMES entries', async () => {
    // Verify case-insensitive extraction for "La película era Coco." and variants
    expect(extractOfficialAnswerFromResult('❌ Incorrecto. La película era Coco.')).toBe('Coco');
    expect(extractOfficialAnswerFromResult('❌ Fallaste. el anime ERA dragon ball.')).toBe(
      'dragon ball',
    );
    // Trivia question containing Spanish word "era" must NOT falsely match as a result
    expect(
      extractOfficialAnswerFromResult(
        '🌍 Trivia de Cultura General\nPregunta: ¿En qué era geológica vivieron los dinosaurios?',
      ),
    ).toBeNull();

    // Verify all 5 newly added BUILTIN_MINIGAMES entries
    expect(
      BUILTIN_MINIGAMES.anime[
        "Un joven sin poderes hereda el don 'One For All' para entrar a la academia de héroes U.A."
      ],
    ).toBe('Boku No Hero Academia');
    expect(
      BUILTIN_MINIGAMES.anime[
        'Guerreros buscan siete esferas mágicas que invocan a un dragón capaz de cumplir deseos.'
      ],
    ).toBe('Dragon Ball');
    expect(
      BUILTIN_MINIGAMES.pelicula[
        'Un hobbit hereda un anillo oscuro y debe viajar hasta un volcán para destruirlo.'
      ],
    ).toBe('El Senor De Los Anillos');
    expect(
      BUILTIN_MINIGAMES.pelicula[
        'Un niño mexicano amante de la música cruza accidentalmente a la Tierra de los Muertos en Día de Muertos.'
      ],
    ).toBe('Coco');
    expect(BUILTIN_MINIGAMES.emoji['🧱 🗡️ 🐎 💀']).toBe('Shingeki No Kyojin');
    expect(BUILTIN_MINIGAMES.emoji['📓 🍎 💀 🖊️']).toBe('Death Note');
    expect(BUILTIN_MINIGAMES.emoji['⚡ 👓 🧙‍♂️ 🧹']).toBe('Harry Potter');
    // Verify `# ` Discord heading prefix on emojis normalizes cleanly
    expect(normalizeMinigameKey('emoji', '# 📓 🍎 💀 🖊️')).toBe(
      normalizeMinigameKey('emoji', '📓 🍎 💀 🖊️'),
    );
    expect(normalizeMinigameKey('emoji', '# ⚡ 👓 🧙‍♂️ 🧹')).toBe(
      normalizeMinigameKey('emoji', '⚡ 👓 🧙‍♂️ 🧹'),
    );

    // End-to-end auto-learn in MongoDB for "❌ Incorrecto. La película era Coco."
    const { entries, models } = createMinigameMongoMock();
    const mongoPersistence = new MongoPersistenceService({ enabled: true, models });

    const repo = new LocalRepository({
      configFilePath: path.join(tempDir, 'state-coco.json'),
      secretStore: new InMemorySecretStore(),
    });
    await repo.init();
    const account = makeAccount({ id: 'acc-coco', channelId: 'chan-coco' });
    const mgCommands = makeMinigameCommands();
    await repo.updateState((s) => ({
      ...s,
      dryRun: true,
      accounts: [account],
      commands: mgCommands,
    }));

    const sent: string[] = [];
    const responder = new MinigameAutoResponder({
      dictionaryStore: new MinigameDictionaryStore({
        filePath: path.join(tempDir, 'minigames-coco.json'),
        initialDictionary: { trivia: {}, emoji: {}, pelicula: {}, anime: {} },
      }),
      mongoPersistence,
      useBuiltinDictionary: false,
      geminiSolver: async () => ({ answer: null }),
      answerDelayMs: 10,
    });

    const makeCtx = () =>
      createCommandContext({
        account,
        command: mgCommands[2]!,
        repository: repo,
        liveLogStore: new LiveLogStore(),
        diagnosticEngine: new DiagnosticEngine(),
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

    await responder.handleMessageEvent(
      'MESSAGE_CREATE',
      {
        id: 'coco-q-1',
        channelId: account.channelId,
        authorId: '777000999',
        authorBot: true,
        content:
          '🎬 Adivina la Película\n🔎 Pista: Un niño mexicano amante de la música cruza a la Tierra de los Muertos.\n⏳ Escribe tu respuesta (20s)',
        embeds: [],
      },
      makeCtx(),
    );

    const res = await responder.handleMessageEvent(
      'MESSAGE_CREATE',
      {
        id: 'coco-res-1',
        channelId: account.channelId,
        authorId: '777000999',
        authorBot: true,
        content: '❌ Incorrecto. La película era Coco.',
        embeds: [],
      },
      makeCtx(),
    );
    await mongoPersistence.flush();

    expect(res.answered).toBe(false);
    expect(res.skippedReason).toBe('result-message');
    expect(res.learnedAnswer).toBe('Coco');
    expect(sent).toHaveLength(0);
    expect(
      entries.some((e) => e.category === 'pelicula' && e.answer === 'Coco' && e.source === 'auto-learned'),
    ).toBe(true);
  });

  it('13) registers all SótanoBot casino/minigame defaults with safe cooldowns (305s / 3605s, disabled by default) and merges into existing MongoDB users without deleting prior settings', async () => {
    // 1. Verify all 4 new trivia entries exist without deleting previous ones
    expect(BUILTIN_MINIGAMES.trivia['¿Quién fue el primer presidente de los Estados Unidos?']).toBe(
      'George Washington',
    );
    expect(BUILTIN_MINIGAMES.trivia['¿Cuál es el mineral más duro conocido en la naturaleza?']).toBe(
      'Diamante',
    );
    expect(BUILTIN_MINIGAMES.trivia['¿Qué instrumento se usa para medir terremotos?']).toBe(
      'Sismógrafo',
    );
    expect(BUILTIN_MINIGAMES.trivia['¿En qué país está la Torre inclinada de Pisa?']).toBe('Italia');

    // 2. Verify all new & existing SótanoBot commands have exact cooldown defaults and start disabled
    const registry = createDefaultCommandRegistry();
    const defaults = registry.createDefaultCommands();
    const byId = new Map(defaults.map((c) => [c.id, c]));

    expect(byId.get('sotano-juegos')).toMatchObject({ commandText: '*juegos', enabled: false });
    expect(byId.get('sotano-buscaminas')).toMatchObject({
      commandText: '*buscaminas',
      intervalSec: 3605,
      enabled: false,
    });
    expect(byId.get('sotano-slots')).toMatchObject({
      commandText: '*slots 100',
      intervalSec: 305,
      enabled: false,
    });
    expect(byId.get('sotano-dados')).toMatchObject({
      commandText: '*dados 100',
      intervalSec: 305,
      enabled: false,
    });
    expect(byId.get('sotano-ppt')).toMatchObject({
      commandText: '*ppt piedra 100',
      intervalSec: 305,
      enabled: false,
    });
    for (const id of [
      'sotano-trivia',
      'sotano-anime',
      'sotano-pelicula',
      'sotano-emoji',
      'sotano-work',
      'sotano-cofre',
    ]) {
      expect(byId.get(id)?.intervalSec).toBe(305);
    }

    // 3. Non-destructive MongoDB merge: existing user keeps enabled *work + custom interval, gets new commands as enabled: false
    const { models } = createMinigameMongoMock();
    const existingWork = { ...byId.get('sotano-work')!, enabled: true, intervalSec: 315 };
    await models.User.create!({
      userId: 'usr-existing-merge',
      username: 'owner_merge',
      usernameLower: 'owner_merge',
      passwordHash: '$2a$10$dummyhash',
      role: 'admin',
      appState: {
        version: 1,
        updatedAt: new Date().toISOString(),
        dryRun: false,
        settings: {
          prefix: '!',
          targetBotId: '429457053791158281',
          sotanoBotId: '777000999',
          allowedBotIds: ['429457053791158281', '777000999'],
          typingDelayMinMs: 450,
          typingDelayMaxMs: 1250,
          commandJitterSec: 2,
          captchaSoundEnabled: true,
          browserNotificationsEnabled: true,
        },
        accounts: [],
        commands: [existingWork],
        golem: {
          enabled: false,
          channelId: '',
          checkIntervalMin: 15,
          mineGolemCommand: '!golem mine',
          fishGolemCommand: '!golem fish',
          collectThresholdCount: 20,
          collectThresholdPercent: 80,
          autoReactivate: true,
          keywords: ['golem'],
          buttonKeywords: ['recolectar'],
          buttonCustomIds: [],
          cooldownSec: 60,
          accountIds: [],
        },
        autoRepair: {
          enabled: false,
          commandText: '!repair',
          mineThreshold: 20,
          triggerKeywords: ['roto'],
          cooldownSec: 60,
          autoConfirmButton: true,
          buttonKeywords: ['reparar'],
          buttonCustomIds: [],
        },
        extraLife: {
          enabled: false,
          commandText: '!use vida',
          fallbackCommandText: '!use 602',
          autoBuy: false,
          buyCommandText: '!buy 602',
          triggerKeywords: ['vida extra'],
          cooldownSec: 60,
          autoConfirmButton: true,
          buttonKeywords: ['usar'],
          buttonCustomIds: [],
        },
        casino: {
          betAmount: 500,
          maxBet: 75000,
          stopLossLimit: 5000,
          cooldownBetweenGamesSec: 15,
          spaceman: { targetMultiplier: 1.5, cashoutButtonKeywords: ['retirar'], cashoutCustomId: '' },
          blackjack: {
            standOn: 17,
            hitKeywords: ['pedir'],
            standKeywords: ['plantarse'],
            hitCustomId: '',
            standCustomId: '',
            useBasicStrategy: true,
          },
          football: {
            choice: 'local',
            useCommandArg: false,
            buttonKeywords: { local: ['local'], visitante: ['visitante'], empate: ['empate'] },
          },
          ruleta: {
            betType: 'rojo',
            customArg: '',
            useButtons: true,
            buttonKeywords: { rojo: ['rojo'], negro: ['negro'], par: ['par'], impar: ['impar'] },
          },
        },
        sotanoEconomy: { autoDepositEnabled: true, keepWalletReserve: 1000 },
      },
      createdAt: new Date(),
      lastActivityAt: new Date(),
    });

    const mongoPersistence = new MongoPersistenceService({ enabled: true, models });
    const repo = new LocalRepository({
      configFilePath: path.join(tempDir, 'state-merge-safe.json'),
      secretStore: new InMemorySecretStore(),
    });
    await repo.init();
    const userAuthStore = new UserAuthStore({
      filePath: path.join(tempDir, 'users-merge-safe.json'),
      secretStore: repo.getSecretStore(),
    });
    await userAuthStore.init();
    const presetStore = new PresetStore({ filePath: path.join(tempDir, 'presets-merge-safe.json') });
    await presetStore.init();
    const dictStore = new MinigameDictionaryStore({
      filePath: path.join(tempDir, 'mg-merge-safe.json'),
      initialDictionary: { trivia: {}, emoji: {}, pelicula: {}, anime: {} },
    });

    await mongoPersistence.hydrateAll({
      repository: repo,
      userAuthStore,
      presetStore,
      minigameDictionaryStore: dictStore,
      scheduleStateStore: new ScheduleStateStore(),
      commandRegistry: registry,
    });

    const hydratedUser = userAuthStore.getUserRecordById('usr-existing-merge');
    expect(hydratedUser).not.toBeNull();
    // Existing *work setting is preserved intact
    const hydratedWork = hydratedUser!.state.commands.find((c) => c.id === 'sotano-work');
    expect(hydratedWork?.enabled).toBe(true);
    expect(hydratedWork?.intervalSec).toBe(315);
    // New commands were merged safely as enabled: false
    for (const newId of [
      'sotano-juegos',
      'sotano-buscaminas',
      'sotano-slots',
      'sotano-dados',
      'sotano-ppt',
    ]) {
      const mergedCmd = hydratedUser!.state.commands.find((c) => c.id === newId);
      expect(mergedCmd).toBeDefined();
      expect(mergedCmd?.enabled).toBe(false);
    }
  });
});
