import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { validateCasinoBet } from '../core/casinoUtils.js';
import {
  createCommandContext,
  type CommandContext,
  type LiveMessageEvent,
} from '../core/commandContext.js';
import { createDefaultCommandRegistry } from '../core/commandRegistry.js';
import {
  InteractionHelper,
  type BotMessage,
  type DiscordButtonComponent,
} from '../core/interactionHelper.js';
import { DefaultAutoRepairManager, DefaultMissionManager } from '../core/managers.js';
import { CasinoSessionStatsStore } from '../data/casinoStatsStore.js';
import { LiveLogStore } from '../data/liveLogStore.js';
import { LocalRepository } from '../data/localRepository.js';
import {
  CASINO_MAX_BET,
  CASINO_MIN_BET,
  type AccountProfile,
  type BotCommand,
} from '../data/models.js';
import { InMemorySecretStore } from '../data/secureStorage.js';
import { DiagnosticEngine } from '../diagnostic/diagnosticEngine.js';
import {
  DISCORD_INTERACTIONS_URL,
  NetworkInteractionHelper,
} from '../network/interactionHelper.js';
import {
  BlackjackCommandModule,
  decideBlackjackAction,
  extractBlackjackRawText,
  parseBlackjackHand,
} from './blackjack/blackjackCommand.js';
import { FootballCommandModule } from './football/footballCommand.js';
import { RuletaCommandModule } from './ruleta/ruletaCommand.js';
import {
  SpacemanCommandModule,
  parseSpacemanMultiplier,
} from './spaceman/spacemanCommand.js';

function makeAccount(overrides: Partial<AccountProfile> = {}): AccountProfile {
  return {
    id: 'acc-casino',
    alias: 'Jugador 1',
    channelId: 'chan-casino-1',
    enabled: true,
    isDonor: false,
    pausedByCaptcha: false,
    commandOverrides: {},
    customCommands: [],
    ...overrides,
  };
}

describe('Casino — EL SÓTANO (Spaceman, Blackjack, Football, Ruleta)', () => {
  let tempDir: string;
  let repository: LocalRepository;
  let liveLogStore: LiveLogStore;
  let diagnosticEngine: DiagnosticEngine;
  let casinoStatsStore: CasinoSessionStatsStore;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sotano-casino-test-'));
    repository = new LocalRepository({
      configFilePath: path.join(tempDir, 'state.json'),
      secretStore: new InMemorySecretStore(),
    });
    await repository.init();
    await repository.upsertAccount(makeAccount());
    liveLogStore = new LiveLogStore();
    diagnosticEngine = new DiagnosticEngine();
    casinoStatsStore = new CasinoSessionStatsStore();
  });

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  function createHarness(params: {
    command: BotCommand;
    responses?: Array<BotMessage | null>;
    onSend?: (content: string, emit: (event: LiveMessageEvent) => void) => void;
    onClick?: (
      msg: BotMessage,
      btn: DiscordButtonComponent,
      emit: (event: LiveMessageEvent) => void,
    ) => Promise<BotMessage | null>;
  }): {
    context: CommandContext;
    sent: string[];
    clicked: DiscordButtonComponent[];
    emit: (event: LiveMessageEvent) => void;
  } {
    const sent: string[] = [];
    const clicked: DiscordButtonComponent[] = [];
    const listeners = new Set<(event: LiveMessageEvent) => void>();
    const responseQueue = [...(params.responses ?? [])];

    const emit = (event: LiveMessageEvent) => {
      for (const listener of Array.from(listeners)) {
        listener(event);
      }
    };

    const interactionHelper = new InteractionHelper(async (msg, btn) => {
      clicked.push(btn);
      if (params.onClick) {
        return params.onClick(msg, btn, emit);
      }
      return null;
    });

    const context = createCommandContext({
      account: repository.currentState.accounts[0] ?? makeAccount(),
      command: params.command,
      repository,
      liveLogStore,
      diagnosticEngine,
      casinoStatsStore,
      interactionHelper,
      autoRepairManager: new DefaultAutoRepairManager(),
      missionManager: new DefaultMissionManager(),
      sendMessage: async (content) => {
        sent.push(content);
        if (params.onSend) {
          queueMicrotask(() => params.onSend!(content, emit));
        }
        return null;
      },
      waitForNekotinaResponse: async () => responseQueue.shift() ?? null,
      subscribeToMessageEvents: (handler) => {
        listeners.add(handler);
        return () => listeners.delete(handler);
      },
    });

    return { context, sent, clicked, emit };
  }

  it('validates casino bet range strictly between 10 and 75,000 Sotcoins and resolves all 4 modules in CommandRegistry', () => {
    const baseCfg = repository.currentState.casino;
    expect(validateCasinoBet(baseCfg, CASINO_MIN_BET - 1).valid).toBe(false);
    expect(validateCasinoBet(baseCfg, CASINO_MIN_BET).valid).toBe(true);
    expect(validateCasinoBet(baseCfg, CASINO_MAX_BET).valid).toBe(true);
    expect(validateCasinoBet(baseCfg, CASINO_MAX_BET + 1).valid).toBe(false);

    const registry = createDefaultCommandRegistry();
    expect(registry.resolve('spaceman').id).toBe('spaceman');
    expect(registry.resolve('blackjack').id).toBe('blackjack');
    expect(registry.resolve('football').id).toBe('football');
    expect(registry.resolve('ruleta').id).toBe('ruleta');
  });

  it('Spaceman cashes out immediately on MESSAGE_UPDATE when multiplier >= targetMultiplier and detects RETIRO EXITOSO', async () => {
    await repository.updateState((s) => ({
      ...s,
      casino: {
        ...s.casino,
        betAmount: 500,
        cooldownBetweenGamesSec: 0,
        spaceman: {
          targetMultiplier: 1.5,
          cashoutButtonKeywords: ['retirar', 'cobrar', 'saltar', 'cashout'],
          cashoutCustomId: '',
        },
      },
    }));

    expect(parseSpacemanMultiplier('Multiplicador actual: **1.62x**')).toBe(1.62);

    const module = new SpacemanCommandModule({ roundTimeoutMs: 2_000 });
    const harness = createHarness({
      command: module.defaultCommand(),
      onSend: (_content, emit) => {
        const baseMsg: BotMessage = {
          id: 'sp-1',
          channelId: 'chan-casino-1',
          content: '',
          embeds: [{ title: 'Spaceman', description: 'Volando... **1.12x**' }],
          components: [
            {
              type: 1,
              components: [
                { type: 2, style: 3, label: 'Retirar', custom_id: 'sotano:sp:retirar', disabled: false },
              ],
            },
          ],
        };
        emit({ type: 'MESSAGE_CREATE', message: baseMsg });
        setTimeout(() => {
          emit({
            type: 'MESSAGE_UPDATE',
            message: {
              ...baseMsg,
              embeds: [{ title: 'Spaceman', description: 'Volando... **1.38x**' }],
            },
          });
        }, 5);
        setTimeout(() => {
          emit({
            type: 'MESSAGE_UPDATE',
            message: {
              ...baseMsg,
              embeds: [{ title: 'Spaceman', description: 'Volando... **1.60x**' }],
            },
          });
        }, 10);
      },
      onClick: async (msg, _btn, emit) => {
        setTimeout(() => {
          emit({
            type: 'MESSAGE_UPDATE',
            message: {
              ...msg,
              embeds: [{ title: 'Spaceman', description: 'RETIRO EXITOSO en 1.60x!' }],
              components: [],
            },
          });
        }, 5);
        return null;
      },
    });

    const result = await module.execute(harness.context);
    expect(result.status).toBe('ok');
    expect(result.clickedCustomId).toBe('sotano:sp:retirar');
    expect(harness.sent).toEqual(['*spaceman 500']);
    expect(harness.clicked).toHaveLength(1);

    const summary = casinoStatsStore.getSummary();
    expect(summary.gamesPlayed).toBe(1);
    expect(summary.wins).toBe(1);
    expect(summary.netBalance).toBe(300); // 500 * 1.60 - 500
  });

  it('Spaceman detects ¡CRASH! before targetMultiplier and records loss', async () => {
    await repository.updateState((s) => ({
      ...s,
      casino: {
        ...s.casino,
        betAmount: 250,
        cooldownBetweenGamesSec: 0,
        spaceman: {
          ...s.casino.spaceman,
          targetMultiplier: 2.0,
        },
      },
    }));

    const module = new SpacemanCommandModule({ roundTimeoutMs: 2_000 });
    const harness = createHarness({
      command: module.defaultCommand(),
      onSend: (_content, emit) => {
        const msg: BotMessage = {
          id: 'sp-crash',
          channelId: 'chan-casino-1',
          content: '',
          embeds: [{ title: 'Spaceman', description: 'Multiplicador: 1.21x' }],
          components: [
            {
              type: 1,
              components: [
                { type: 2, style: 3, label: 'Retirar', custom_id: 'sp:cashout', disabled: false },
              ],
            },
          ],
        };
        emit({ type: 'MESSAGE_CREATE', message: msg });
        setTimeout(() => {
          emit({
            type: 'MESSAGE_UPDATE',
            message: {
              ...msg,
              embeds: [{ title: 'Spaceman', description: '¡CRASH! en 1.34x' }],
              components: [],
            },
          });
        }, 5);
      },
    });

    const result = await module.execute(harness.context);
    expect(result.status).toBe('ok');
    expect(result.message).toContain('CRASH');
    expect(harness.clicked).toHaveLength(0);

    const summary = casinoStatsStore.getSummary();
    expect(summary.losses).toBe(1);
    expect(summary.netBalance).toBe(-250);
  });

  it('Blackjack hits and stands based on hand parsing and basic strategy across MESSAGE_UPDATE events', async () => {
    await repository.updateState((s) => ({
      ...s,
      casino: {
        ...s.casino,
        betAmount: 400,
        cooldownBetweenGamesSec: 0,
        blackjack: {
          standOn: 17,
          hitKeywords: ['pedir', 'carta', 'hit'],
          standKeywords: ['plantarse', 'quedarse', 'stand'],
          hitCustomId: '',
          standCustomId: '',
          useBasicStrategy: true,
        },
      },
    }));

    // Verify helper parsing & decision logic directly
    const hand12vs10 = parseBlackjackHand('Tu mano: 7♠ 5♥ (12)\nCrupier: K♦ (10)');
    expect(hand12vs10.playerTotal).toBe(12);
    expect(hand12vs10.dealerUpcard).toBe(10);
    expect(decideBlackjackAction(hand12vs10, repository.currentState.casino.blackjack)).toBe('hit');

    const hand18vs10 = parseBlackjackHand('Tu mano: 7♠ 5♥ 6♣ (18)\nCrupier: K♦ (10)');
    expect(decideBlackjackAction(hand18vs10, repository.currentState.casino.blackjack)).toBe('stand');

    const module = new BlackjackCommandModule({
      roundTimeoutMs: 2_000,
      clickDelayRangeMs: [0, 0],
    });
    const harness = createHarness({
      command: module.defaultCommand(),
      onSend: (_content, emit) => {
        emit({
          type: 'MESSAGE_CREATE',
          message: {
            id: 'bj-1',
            channelId: 'chan-casino-1',
            content: '',
            embeds: [
              {
                title: 'Blackjack',
                description: 'Tu mano: 7♠ 5♥ (12)\nCrupier: K♦ (10)',
              },
            ],
            components: [
              {
                type: 1,
                components: [
                  { type: 2, style: 1, label: 'Pedir', custom_id: 'bj:hit', disabled: false },
                  { type: 2, style: 2, label: 'Plantarse', custom_id: 'bj:stand', disabled: false },
                ],
              },
            ],
          },
        });
      },
      onClick: async (msg, btn, emit) => {
        if (btn.custom_id === 'bj:hit') {
          setTimeout(() => {
            emit({
              type: 'MESSAGE_UPDATE',
              message: {
                ...msg,
                embeds: [
                  {
                    title: 'Blackjack',
                    description: 'Tu mano: 7♠ 5♥ 6♣ (18)\nCrupier: K♦ (10)',
                  },
                ],
              },
            });
          }, 5);
        } else if (btn.custom_id === 'bj:stand') {
          setTimeout(() => {
            emit({
              type: 'MESSAGE_UPDATE',
              message: {
                ...msg,
                embeds: [
                  {
                    title: 'Blackjack',
                    description: 'Tu mano: 7♠ 5♥ 6♣ (18)\nCrupier: K♦ 7♣ (17)\n¡Ganaste!',
                  },
                ],
                components: [
                  {
                    type: 1,
                    components: [
                      { type: 2, style: 1, label: 'Pedir', custom_id: 'bj:hit', disabled: true },
                      { type: 2, style: 2, label: 'Plantarse', custom_id: 'bj:stand', disabled: true },
                    ],
                  },
                ],
              },
            });
          }, 5);
        }
        return null;
      },
    });

    const result = await module.execute(harness.context);
    expect(result.status).toBe('ok');
    expect(harness.sent).toEqual(['*blackjack 400']);
    expect(harness.clicked.map((b) => b.custom_id)).toEqual(['bj:hit', 'bj:stand']);
    expect(casinoStatsStore.getSummary().wins).toBe(1);
    expect(casinoStatsStore.getSummary().netBalance).toBe(400);
  });

  it('Football Studio & Ruleta click matching choice buttons and Ruleta supports argument mode', async () => {
    await repository.updateState((s) => ({
      ...s,
      casino: {
        ...s.casino,
        betAmount: 200,
        cooldownBetweenGamesSec: 0,
        football: {
          ...s.casino.football,
          choice: 'visitante',
          useCommandArg: false,
        },
        ruleta: {
          ...s.casino.ruleta,
          betType: 'rojo',
          useButtons: true,
        },
      },
    }));

    const footballMod = new FootballCommandModule();
    const fbRun = createHarness({
      command: footballMod.defaultCommand(),
      responses: [
        {
          id: 'fb-1',
          channelId: 'chan-casino-1',
          content: 'Elige resultado:',
          components: [
            {
              type: 1,
              components: [
                { type: 2, style: 1, label: 'Local', custom_id: 'fb:local', disabled: false },
                { type: 2, style: 4, label: 'Visitante', custom_id: 'fb:visitante', disabled: false },
                { type: 2, style: 2, label: 'Empate', custom_id: 'fb:empate', disabled: false },
              ],
            },
          ],
        },
      ],
      onClick: async (msg) => ({
        ...msg,
        content: '¡Ganaste! Visitante sacó K vs 8.',
        components: [],
      }),
    });

    const fbRes = await footballMod.execute(fbRun.context);
    expect(fbRes.status).toBe('ok');
    expect(fbRes.clickedCustomId).toBe('fb:visitante');
    expect(fbRun.sent).toEqual(['*football 200']);

    // Ruleta with buttons
    const ruletaMod = new RuletaCommandModule();
    const rulBtnRun = createHarness({
      command: ruletaMod.defaultCommand(),
      responses: [
        {
          id: 'rul-1',
          channelId: 'chan-casino-1',
          content: 'Apuesta en la ruleta:',
          components: [
            {
              type: 1,
              components: [
                { type: 2, style: 4, label: 'Rojo', custom_id: 'rul:rojo', disabled: false },
                { type: 2, style: 2, label: 'Negro', custom_id: 'rul:negro', disabled: false },
              ],
            },
          ],
        },
      ],
      onClick: async (msg) => ({
        ...msg,
        content: 'Salió 14 Rojo — ¡Ganaste!',
        components: [],
      }),
    });

    const rulBtnRes = await ruletaMod.execute(rulBtnRun.context);
    expect(rulBtnRes.status).toBe('ok');
    expect(rulBtnRes.clickedCustomId).toBe('rul:rojo');

    // Ruleta without buttons (argument mode)
    await repository.updateState((s) => ({
      ...s,
      casino: {
        ...s.casino,
        ruleta: {
          ...s.casino.ruleta,
          betType: 'custom',
          customArg: '17',
          useButtons: false,
        },
      },
    }));

    const rulArgRun = createHarness({
      command: ruletaMod.defaultCommand(),
      responses: [{ id: 'rul-2', channelId: 'chan-casino-1', content: 'Salió 22 Negro. Perdiste.' }],
    });
    const rulArgRes = await ruletaMod.execute(rulArgRun.context);
    expect(rulArgRes.status).toBe('ok');
    expect(rulArgRun.sent).toEqual(['*ruleta 200 17']);
  });

  it('Inspector mode logs all unknown casino buttons (label, emoji, custom_id, style, disabled) into DiagnosticEngine (Terminal 3)', async () => {
    await repository.updateState((s) => ({
      ...s,
      casino: {
        ...s.casino,
        betAmount: 100,
        cooldownBetweenGamesSec: 0,
        football: {
          ...s.casino.football,
          choice: 'local',
          useCommandArg: false,
        },
      },
    }));

    const footballMod = new FootballCommandModule();
    const run = createHarness({
      command: footballMod.defaultCommand(),
      responses: [
        {
          id: 'fb-unknown',
          channelId: 'chan-casino-1',
          embeds: [{ title: 'Football Studio', description: 'Selecciona equipo' }],
          content: '',
          components: [
            {
              type: 1,
              components: [
                {
                  type: 2,
                  style: 1,
                  label: 'Equipo Azul',
                  emoji: { name: '⚽' },
                  custom_id: 'sotano:fb:azul',
                  disabled: false,
                },
                {
                  type: 2,
                  style: 4,
                  label: 'Equipo Rojo',
                  custom_id: 'sotano:fb:rojo',
                  disabled: true,
                },
              ],
            },
          ],
        },
      ],
    });

    const result = await footballMod.execute(run.context);
    expect(result.status).toBe('error');
    expect(diagnosticEngine.size).toBe(1);

    const terminal3 = diagnosticEngine.generateTerminal3Report();
    expect(terminal3).toContain('casino:football');
    expect(terminal3).toContain('sotano:fb:azul');
    expect(terminal3).toContain('Equipo Azul');
    expect(terminal3).toContain('disabled=true');
  });

  it('Blackjack parses embed fields with Markdown, handles soft hand 7/17, and prioritizes hitCustomId/standCustomId', async () => {
    const fieldEmbedMsg: BotMessage = {
      id: 'bj-fields-1',
      channelId: 'chan-casino-1',
      guildId: 'guild-sotano-999',
      authorId: '112233445566778899',
      content: '',
      embeds: [
        {
          title: '**Blackjack — EL SÓTANO**',
          fields: [
            { name: '**🃏 Tu mano**', value: '`A♠` `6♥` — **Puntos: `7/17`**' },
            { name: '**🎩 Crupier**', value: '`9♦` `?` (**9**)' },
          ],
        },
      ],
      components: [
        {
          type: 1,
          components: [
            { type: 2, style: 1, label: 'Acción A', custom_id: 'sotano:bj:custom_hit', disabled: false },
            { type: 2, style: 2, label: 'Acción B', custom_id: 'sotano:bj:custom_stand', disabled: false },
          ],
        },
      ],
    };

    const rawText = extractBlackjackRawText(fieldEmbedMsg);
    expect(rawText).toContain('**🃏 Tu mano**: `A♠` `6♥` — **Puntos: `7/17`**');

    const parsedSoft = parseBlackjackHand(fieldEmbedMsg);
    expect(parsedSoft.playerTotal).toBe(17);
    expect(parsedSoft.isSoft).toBe(true);
    expect(parsedSoft.dealerUpcard).toBe(9);

    // Basic strategy: soft 17 hits!
    await repository.updateState((s) => ({
      ...s,
      casino: {
        ...s.casino,
        betAmount: 300,
        cooldownBetweenGamesSec: 0,
        blackjack: {
          standOn: 17,
          hitKeywords: ['pedir'],
          standKeywords: ['plantarse'],
          hitCustomId: 'sotano:bj:custom_hit',
          standCustomId: 'sotano:bj:custom_stand',
          useBasicStrategy: true,
        },
      },
    }));

    expect(decideBlackjackAction(parsedSoft, repository.currentState.casino.blackjack)).toBe('hit');

    const module = new BlackjackCommandModule({
      roundTimeoutMs: 2_000,
      clickDelayRangeMs: [0, 0],
    });

    const harness = createHarness({
      command: module.defaultCommand(),
      onSend: (_content, emit) => {
        emit({ type: 'MESSAGE_CREATE', message: fieldEmbedMsg });
      },
      onClick: async (msg, btn, emit) => {
        if (btn.custom_id === 'sotano:bj:custom_hit') {
          setTimeout(() => {
            emit({
              type: 'MESSAGE_UPDATE',
              message: {
                id: msg.id,
                channelId: msg.channelId,
                content: '',
                embeds: [
                  {
                    title: '**Blackjack — EL SÓTANO**',
                    fields: [
                      { name: '**Tu mano**', value: 'Total: **20**' },
                      { name: '**Crupier**', value: '**9**' },
                    ],
                  },
                ],
                components: fieldEmbedMsg.components,
              },
            });
          }, 5);
        } else if (btn.custom_id === 'sotano:bj:custom_stand') {
          setTimeout(() => {
            emit({
              type: 'MESSAGE_UPDATE',
              message: {
                id: msg.id,
                channelId: msg.channelId,
                content: '',
                embeds: [{ description: '¡Ganaste! Crupier sacó 18.' }],
                components: [],
              },
            });
          }, 5);
        }
        return null;
      },
    });

    const result = await module.execute(harness.context);
    expect(result.status).toBe('ok');
    expect(harness.clicked.map((b) => b.custom_id)).toEqual([
      'sotano:bj:custom_hit',
      'sotano:bj:custom_stand',
    ]);
  });

  it('NetworkInteractionHelper uses SótanoBotAPP application_id and logs non-204/200 HTTP errors to LiveLogStore', async () => {
    const sotanoAppId = '987654321098765432';
    const sotanoGuildId = '555666777888999000';

    const okFetch = vi.fn(async () => ({
      ok: true,
      status: 204,
      text: async () => '',
    }));

    const helperOk = new NetworkInteractionHelper({
      fetchFn: okFetch,
      liveLogStore,
      diagnosticEngine,
    });
    helperOk.setSessionId('acc-casino', 'sess_sotano_bj');

    const sotanoMsg: BotMessage = {
      id: 'msg-sotano-bj',
      channelId: 'chan-casino-1',
      guildId: sotanoGuildId,
      applicationId: sotanoAppId,
      authorId: sotanoAppId,
      content: 'Blackjack',
      components: [],
    };

    await helperOk.sendButtonClick({
      accountId: 'acc-casino',
      token: 'mock-token',
      message: sotanoMsg,
      button: { type: 2, style: 1, label: 'Pedir', custom_id: 'sotano:bj:hit', disabled: false },
    });

    expect(okFetch).toHaveBeenCalledTimes(1);
    const [url, init] = okFetch.mock.calls[0] as unknown as [string, { body: string }];
    expect(url).toBe(DISCORD_INTERACTIONS_URL);
    const body = JSON.parse(init.body) as { application_id?: string; guild_id?: string };
    expect(body.application_id).toBe(sotanoAppId);
    expect(body.guild_id).toBe(sotanoGuildId);
    // Must NEVER be hardcoded to Nekotina's ID
    expect(body.application_id).not.toBe('429457053791158281');

    // Non-204/200 response logs error to LiveLogStore and DiagnosticEngine
    const failFetch = vi.fn(async () => ({
      ok: false,
      status: 400,
      text: async () => '{"message":"Invalid Form Body","code":50035}',
    }));

    const helperFail = new NetworkInteractionHelper({
      fetchFn: failFetch,
      liveLogStore,
      diagnosticEngine,
    });
    helperFail.setSessionId('acc-casino', 'sess_sotano_bj');

    await expect(
      helperFail.sendButtonClick({
        accountId: 'acc-casino',
        token: 'mock-token',
        message: sotanoMsg,
        button: { type: 2, style: 1, label: 'Pedir', custom_id: 'sotano:bj:hit', disabled: false },
      }),
    ).rejects.toThrow(/HTTP 400/);

    const errorLogs = liveLogStore.getLogs().filter((l) => l.level === 'error');
    expect(errorLogs.length).toBeGreaterThanOrEqual(1);
    expect(errorLogs[errorLogs.length - 1]?.message).toContain('HTTP 400');
    expect(errorLogs[errorLogs.length - 1]?.message).toContain('Invalid Form Body');
  });

  it('Blackjack logs raw embed text and full button list to Terminal 3 and LiveLogStore when buttons are unrecognized', async () => {
    await repository.updateState((s) => ({
      ...s,
      casino: {
        ...s.casino,
        betAmount: 150,
        cooldownBetweenGamesSec: 0,
        blackjack: {
          standOn: 17,
          hitKeywords: ['pedir'],
          standKeywords: ['plantarse'],
          hitCustomId: '',
          standCustomId: '',
          useBasicStrategy: true,
        },
      },
    }));

    const module = new BlackjackCommandModule({
      roundTimeoutMs: 2_000,
      clickDelayRangeMs: [0, 0],
    });

    const harness = createHarness({
      command: module.defaultCommand(),
      onSend: (_content, emit) => {
        emit({
          type: 'MESSAGE_CREATE',
          message: {
            id: 'bj-unrecognized-1',
            channelId: 'chan-casino-1',
            content: '',
            embeds: [
              {
                title: 'Mesa Blackjack',
                fields: [{ name: 'Tu mano', value: '**14**' }],
              },
            ],
            components: [
              {
                type: 1,
                components: [
                  {
                    type: 2,
                    style: 1,
                    label: 'Otra carta ya',
                    emoji: { name: '🃏' },
                    custom_id: 'mystery:bj:draw_card',
                    disabled: false,
                  },
                  {
                    type: 2,
                    style: 4,
                    label: 'Parar',
                    custom_id: 'mystery:bj:stop_turn',
                    disabled: false,
                  },
                ],
              },
            ],
          },
        });
      },
    });

    const result = await module.execute(harness.context);
    expect(result.status).toBe('error');
    expect(diagnosticEngine.size).toBe(1);

    const terminal3 = diagnosticEngine.generateTerminal3Report();
    expect(terminal3).toContain('casino:blackjack');
    expect(terminal3).toContain('Mesa Blackjack');
    expect(terminal3).toContain('mystery:bj:draw_card');
    expect(terminal3).toContain('Otra carta ya');
    expect(terminal3).toContain('mystery:bj:stop_turn');

    const errorLogs = liveLogStore.getLogs().filter((l) => l.level === 'error');
    expect(errorLogs.some((l) => l.message.includes('mystery:bj:draw_card'))).toBe(true);
  });
});
