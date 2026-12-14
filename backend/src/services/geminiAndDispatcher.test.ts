import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import mongoose from 'mongoose';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MinigameDictionaryStore } from '../commands/minigames/minigame-answers.js';
import {
  MinigameAutoResponder,
  SOTANO_TRIVIA_COMMAND_ID,
} from '../commands/minigames/minigameCommand.js';
import { createCommandContext, type CommandContext } from '../core/commandContext.js';
import { BaseCommandModule, type CommandExecutionResult } from '../core/commandModule.js';
import { CommandRegistry } from '../core/commandRegistry.js';
import type { BotMessage, DiscordButtonComponent } from '../core/interactionHelper.js';
import { LiveLogStore } from '../data/liveLogStore.js';
import { LocalRepository } from '../data/localRepository.js';
import type { AccountProfile, BotCommand } from '../data/models.js';
import { ScheduleStateStore } from '../data/scheduleStateStore.js';
import { InMemorySecretStore } from '../data/secureStorage.js';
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
});
