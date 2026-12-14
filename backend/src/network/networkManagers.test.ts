import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createCommandContext, type CommandContext } from '../core/commandContext.js';
import {
  InteractionHelper as CoreInteractionHelper,
  type BotMessage,
  type DiscordButtonComponent,
} from '../core/interactionHelper.js';
import { LiveLogStore } from '../data/liveLogStore.js';
import { LocalRepository } from '../data/localRepository.js';
import type { AccountProfile, BotCommand } from '../data/models.js';
import { InMemorySecretStore } from '../data/secureStorage.js';
import { DiagnosticEngine } from '../diagnostic/diagnosticEngine.js';
import { HybridAutoRepairManager } from './autoRepairManager.js';
import { ExtraLifeManager, detectExtraLifeLoss } from './extraLifeManager.js';
import { GolemManager, parseGolemStatus, shouldCollectGolem } from './golemManager.js';
import {
  DISCORD_INTERACTIONS_URL,
  NetworkInteractionHelper,
  generateSnowflakeNonce,
} from './interactionHelper.js';
import {
  NetworkMissionManager,
  detectRealCaptcha,
  isKnownInteractionFlow,
  type CaptchaAlert,
} from './missionManager.js';

function makeAccount(overrides: Partial<AccountProfile> = {}): AccountProfile {
  return {
    id: 'acc-1',
    alias: 'Cuenta Principal',
    channelId: '100000000000000001',
    enabled: true,
    isDonor: true,
    pausedByCaptcha: false,
    commandOverrides: {},
    customCommands: [],
    ...overrides,
  };
}

function makeDummyCommand(id = 'mine', commandText = '!mine 10'): BotCommand {
  return {
    id,
    name: id,
    commandText,
    botTarget: commandText.trim().startsWith('*') ? 'Sotano' : 'Nekotina',
    intervalSec: 60,
    enabled: true,
    autoConfirmButton: true,
    buttonKeywords: [],
    buttonCustomIds: [],
    chainAfterId: null,
    chainDelayMinSec: 0,
    chainDelayMaxSec: 0,
  };
}

describe('NetworkInteractionHelper', () => {
  it('stores session_id per account, extracts buttons recursively from Components v1 & v2, and POSTs interaction with Snowflake nonce', async () => {
    const fetchSpy = vi.fn(async () => ({
      ok: true,
      status: 204,
      text: async () => '',
    }));

    const helper = new NetworkInteractionHelper({ fetchFn: fetchSpy });
    helper.setSessionId('acc-1', 'sess_ready_123456');
    expect(helper.getSessionId('acc-1')).toBe('sess_ready_123456');

    // Components v1 (ActionRow type 1) + Components v2 (Container type 17 + Section type 9 with accessory)
    const msg: BotMessage = {
      id: '999000111222',
      channelId: '100000000000000001',
      guildId: '200000000000000002',
      authorId: '429457053791158281',
      content: 'Panel interactivo',
      components: [
        {
          type: 1,
          components: [
            {
              type: 2,
              style: 3,
              label: 'V1 Confirm',
              custom_id: 'v1:confirm',
              disabled: false,
            },
          ],
        },
        {
          type: 17, // Components v2 Container
          components: [
            {
              type: 9, // Components v2 Section
              accessory: {
                type: 2,
                style: 1,
                custom_id: 'v2:section-accessory',
                disabled: false,
                emoji: { name: 'petexplore' },
              },
              components: [],
            },
            {
              type: 1,
              components: [
                {
                  type: 2,
                  style: 2,
                  label: 'Nested Disabled',
                  custom_id: 'v2:nested-disabled',
                  disabled: true,
                },
              ],
            },
          ],
        },
      ],
    };

    const buttons = helper.extractButtons(msg);
    expect(buttons).toHaveLength(3);
    expect(buttons.map((b) => b.custom_id)).toEqual([
      'v1:confirm',
      'v2:section-accessory',
      'v2:nested-disabled',
    ]);
    expect(buttons[1]?.emoji?.name).toBe('petexplore');
    expect(buttons[2]?.disabled).toBe(true);

    const nonce = generateSnowflakeNonce();
    expect(nonce).toMatch(/^\d{17,20}$/);

    const result = await helper.sendButtonClick({
      accountId: 'acc-1',
      token: 'mock-auth-token',
      message: msg,
      button: buttons[1]!,
    });

    expect(result.ok).toBe(true);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [url, init] = fetchSpy.mock.calls[0] as unknown as [
      string,
      { method: string; headers: Record<string, string>; body: string },
    ];
    expect(url).toBe(DISCORD_INTERACTIONS_URL);
    expect(init.method).toBe('POST');
    expect(init.headers.Authorization).toBe('mock-auth-token');

    const sentBody = JSON.parse(init.body) as {
      type: number;
      nonce: string;
      session_id: string;
      data: { component_type: number; custom_id: string };
    };
    expect(sentBody.type).toBe(3);
    expect(sentBody.nonce).toMatch(/^\d{17,20}$/);
    expect(sentBody.session_id).toBe('sess_ready_123456');
    expect(sentBody.data).toEqual({
      component_type: 2,
      custom_id: 'v2:section-accessory',
    });
  });
});

describe('Specialized Network Managers', () => {
  let tempDir: string;
  let repository: LocalRepository;
  let liveLogStore: LiveLogStore;
  let diagnosticEngine: DiagnosticEngine;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sotano-net-test-'));
    repository = new LocalRepository({
      configFilePath: path.join(tempDir, 'state.json'),
      secretStore: new InMemorySecretStore(),
    });
    await repository.init();
    await repository.upsertAccount(makeAccount());
    liveLogStore = new LiveLogStore();
    diagnosticEngine = new DiagnosticEngine();
  });

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  function makeTestContext(params: {
    command?: BotCommand;
    responses?: Array<BotMessage | null>;
    onClick?: (msg: BotMessage, btn: DiscordButtonComponent) => Promise<BotMessage | null>;
    autoRepairManager?: HybridAutoRepairManager;
    missionManager?: NetworkMissionManager;
  }): {
    context: CommandContext;
    sent: string[];
    clicked: DiscordButtonComponent[];
  } {
    const sent: string[] = [];
    const clicked: DiscordButtonComponent[] = [];
    const queue = [...(params.responses ?? [])];

    const interactionHelper = new CoreInteractionHelper(async (msg, btn) => {
      clicked.push(btn);
      return params.onClick ? params.onClick(msg, btn) : null;
    });

    const account = repository.currentState.accounts[0] ?? makeAccount();
    const context = createCommandContext({
      account,
      command: params.command ?? makeDummyCommand(),
      repository,
      liveLogStore,
      interactionHelper,
      autoRepairManager: params.autoRepairManager ?? new HybridAutoRepairManager(),
      missionManager:
        params.missionManager ?? new NetworkMissionManager({ diagnosticEngine }),
      sendMessage: async (content) => {
        sent.push(content);
        return null;
      },
      waitForNekotinaResponse: async () => queue.shift() ?? null,
    });

    return { context, sent, clicked };
  }

  describe('HybridAutoRepairManager', () => {
    it('clicks enabled nk:repair-menu:, ignores nk:repair-refresh:, and resets mine count', async () => {
      await repository.updateState((s) => ({
        ...s,
        autoRepair: {
          ...s.autoRepair,
          enabled: true,
          commandText: '!repair',
          mineThreshold: 15,
          cooldownSec: 30,
        },
      }));

      let clock = 1_000_000;
      const manager = new HybridAutoRepairManager({ nowFn: () => clock });
      for (let i = 0; i < 15; i += 1) {
        manager.incrementMineCount('acc-1');
      }
      expect(manager.getMineCount('acc-1')).toBe(15);

      const { context, sent, clicked } = makeTestContext({
        autoRepairManager: manager,
        responses: [
          {
            id: 'rep-1',
            channelId: '100000000000000001',
            content: 'Menú de reparación',
            components: [
              {
                type: 1,
                components: [
                  {
                    type: 2,
                    style: 2,
                    label: 'Actualizar',
                    custom_id: 'nk:repair-refresh:123',
                    disabled: false,
                  },
                  {
                    type: 2,
                    style: 3,
                    label: 'Reparar todo',
                    custom_id: 'nk:repair-menu:pickaxe',
                    disabled: false,
                  },
                ],
              },
            ],
          },
        ],
      });

      const res = await manager.onMineCompleted(context, 15, null);
      expect(res.triggered).toBe(true);
      expect(res.reason).toBe('hybrid-threshold');
      expect(res.repaired).toBe(true);
      expect(res.clickedCustomId).toBe('nk:repair-menu:pickaxe');
      expect(manager.getMineCount('acc-1')).toBe(0);
      expect(sent).toEqual(['!repair']);
      expect(clicked.map((b) => b.custom_id)).toEqual(['nk:repair-menu:pickaxe']);
    });

    it('stops with anti-loop guard and logs reason when nk:repair-menu: is disabled === true', async () => {
      await repository.updateState((s) => ({
        ...s,
        autoRepair: {
          ...s.autoRepair,
          enabled: true,
          commandText: '!repair',
          mineThreshold: 15,
          triggerKeywords: ['desgaste'],
          cooldownSec: 60,
        },
      }));

      let clock = 2_000_000;
      const manager = new HybridAutoRepairManager({ nowFn: () => clock });

      const { context, sent, clicked } = makeTestContext({
        autoRepairManager: manager,
        responses: [
          {
            id: 'rep-disabled',
            channelId: '100000000000000001',
            content: 'No tienes monedas suficientes para reparar.',
            components: [
              {
                type: 1,
                components: [
                  {
                    type: 2,
                    style: 2,
                    custom_id: 'nk:repair-refresh:999',
                    disabled: false,
                  },
                  {
                    type: 2,
                    style: 3,
                    custom_id: 'nk:repair-menu:pickaxe',
                    disabled: true,
                  },
                ],
              },
            ],
          },
        ],
      });

      const wearMsg: BotMessage = {
        id: 'mine-wear',
        channelId: '100000000000000001',
        content: 'Tu pico tiene mucho desgaste.',
      };

      const first = await manager.onMineCompleted(context, 4, wearMsg);
      expect(first.triggered).toBe(true);
      expect(first.repaired).toBe(false);
      expect(first.stoppedByDisabledButton).toBe(true);
      expect(first.stoppedByLoopGuard).toBe(true);
      expect(first.disabledReason).toContain('No tienes monedas suficientes');
      expect(clicked).toHaveLength(0); // Never clicked nk:repair-refresh: or disabled repair button
      expect(sent).toEqual(['!repair']);

      // Immediate second call is blocked by anti-loop guard
      const second = await manager.onMineCompleted(context, 5, wearMsg);
      expect(second.triggered).toBe(false);
      expect(second.stoppedByLoopGuard).toBe(true);
      expect(sent).toEqual(['!repair']);
    });
  });

  describe('GolemManager', () => {
    it('parses golem progress, collects at >=20 or >=80%, and reactivates inactive golems', async () => {
      await repository.updateState((s) => ({
        ...s,
        golem: {
          ...s.golem,
          enabled: true,
          checkIntervalMin: 30,
          mineGolemCommand: '!use m m',
          fishGolemCommand: '!use m p',
          collectThresholdCount: 20,
          collectThresholdPercent: 80,
          autoReactivate: true,
        },
      }));

      const parsedHigh = parseGolemStatus('Gólem Minero activo: 24/30 minerales (80%)');
      expect(parsedHigh.collectedCount).toBe(24);
      expect(parsedHigh.progressPercent).toBe(80);
      expect(shouldCollectGolem(parsedHigh, repository.currentState.golem)).toBe(true);

      const parsedLow = parseGolemStatus('Gólem Pescador activo: 5/30 peces (17%)');
      expect(shouldCollectGolem(parsedLow, repository.currentState.golem)).toBe(false);

      const manager = new GolemManager();
      const { context, sent, clicked } = makeTestContext({
        responses: [
          {
            id: 'gol-mine',
            channelId: '100000000000000001',
            content: 'Gólem Minero: 22/25 objetos (88%) - Terminado',
            components: [
              {
                type: 1,
                components: [
                  { type: 2, style: 3, label: 'Recoger', custom_id: 'nk:golem:collect', disabled: false },
                  { type: 2, style: 1, label: 'Reactivar', custom_id: 'nk:golem:reactivate', disabled: false },
                ],
              },
            ],
          },
          {
            id: 'gol-fish',
            channelId: '100000000000000001',
            content: 'Gólem Pescador activo: 6/30 (20%)',
            components: [],
          },
        ],
      });

      const results = await manager.checkDueGolems(context);
      expect(results).toHaveLength(2);
      expect(sent).toEqual(['!use m m', '!use m p']);
      expect(results[0]?.collected).toBe(true);
      expect(results[0]?.reactivated).toBe(true);
      expect(results[1]?.collected).toBe(false);
      expect(clicked.map((b) => b.custom_id)).toEqual([
        'nk:golem:collect',
        'nk:golem:reactivate',
      ]);
    });
  });

  describe('ExtraLifeManager', () => {
    it('detects extra-life loss on MESSAGE_UPDATE (edited embeds), runs !use vida / !use 602 / !buy 602, and enforces anti-loop guard', async () => {
      await repository.updateState((s) => ({
        ...s,
        extraLife: {
          ...s.extraLife,
          enabled: true,
          commandText: '!use vida',
          fallbackCommandText: '!use 602',
          autoBuy: true,
          buyCommandText: '!buy 602',
          cooldownSec: 60,
        },
      }));

      const editedEmbedMsg: BotMessage = {
        id: 'evt-edit-1',
        channelId: '100000000000000001',
        content: '',
        embeds: [
          {
            title: 'Resultado del combate',
            description: '¡Cuidado! Has perdido tu vida extra en la batalla.',
          },
        ],
      };
      expect(detectExtraLifeLoss(editedEmbedMsg)).toBe(true);

      let clock = 5_000_000;
      const manager = new ExtraLifeManager({ nowFn: () => clock });
      const { context, sent } = makeTestContext({
        responses: [
          { id: 'r1', channelId: '100000000000000001', content: 'No tienes ese objeto en tu inventario.' },
          { id: 'r2', channelId: '100000000000000001', content: 'No tienes vidas extra.' },
          { id: 'r3', channelId: '100000000000000001', content: 'Compraste 1 Vida Extra.' },
          { id: 'r4', channelId: '100000000000000001', content: 'Vida extra equipada.' },
        ],
      });

      const first = await manager.handleMessageEvent('MESSAGE_UPDATE', editedEmbedMsg, context);
      expect(first.detected).toBe(true);
      expect(first.handled).toBe(true);
      expect(first.boughtExtraLife).toBe(true);
      expect(sent).toEqual(['!use vida', '!use 602', '!buy 602', '!use 602']);

      // Re-receiving another edit for the same message is ignored
      const dup = await manager.handleMessageEvent('MESSAGE_UPDATE', editedEmbedMsg, context);
      expect(dup.handled).toBe(false);
      expect(dup.skippedReason).toBe('duplicate-message');

      // Different message within cooldown is blocked by anti-loop guard
      const burst = await manager.handleMessageEvent(
        'MESSAGE_CREATE',
        { ...editedEmbedMsg, id: 'evt-new-2' },
        context,
      );
      expect(burst.handled).toBe(false);
      expect(burst.skippedReason).toBe('loop-guard');
    });
  });

  describe('NetworkMissionManager', () => {
    it('excludes known flows (petview., nk.pet-zones-menu., nk:pet-zone-send:, nk:repair-menu:, nk:repair-refresh:) from UNHANDLED', async () => {
      expect(isKnownInteractionFlow('nk:repair-menu:pickaxe')).toBe(true);
      expect(isKnownInteractionFlow('nk:repair-refresh:123')).toBe(true);
      expect(isKnownInteractionFlow('petview.stats')).toBe(true);
      expect(isKnownInteractionFlow('nk.pet-zones-menu.999')).toBe(true);
      expect(isKnownInteractionFlow('nk:pet-zone-send:ex_2')).toBe(true);
      expect(isKnownInteractionFlow('nk:unknown-beta-button:42')).toBe(false);

      const manager = new NetworkMissionManager({ diagnosticEngine });
      const { context } = makeTestContext({ missionManager: manager });

      const msg: BotMessage = {
        id: 'flow-msg',
        channelId: '100000000000000001',
        content: 'Panel mixto',
        components: [
          {
            type: 1,
            components: [
              { type: 2, custom_id: 'nk:repair-menu:1', disabled: false },
              { type: 2, custom_id: 'nk:repair-refresh:1', disabled: false },
              { type: 2, custom_id: 'petview.ex_1', disabled: false },
              { type: 2, custom_id: 'nk.pet-zones-menu.1', disabled: false },
              { type: 2, custom_id: 'nk:pet-zone-send:ex_1', disabled: false },
              { type: 2, custom_id: 'nk:brand-new-unhandled:7', label: 'Nuevo', disabled: false },
            ],
          },
        ],
      };

      const inspection = await manager.inspectMessage(msg, context);
      expect(inspection.captchaDetected).toBe(false);
      expect(inspection.unhandledCustomIds).toEqual(['nk:brand-new-unhandled:7']);
      expect(diagnosticEngine.size).toBe(1);
    });

    it('filters false-positive captchas and pauses account + emits priority alert on real captcha', async () => {
      const falsePos1: BotMessage = {
        id: 'fp-1',
        channelId: '100000000000000001',
        content: '¡Verificación completada! Has superado el captcha exitosamente.',
      };
      const falsePos2: BotMessage = {
        id: 'fp-2',
        channelId: '100000000000000001',
        content: 'Tienda del servidor: aquí puedes comprar sin captcha.',
      };
      expect(detectRealCaptcha(falsePos1).isCaptcha).toBe(false);
      expect(detectRealCaptcha(falsePos1).isFalsePositive).toBe(true);
      expect(detectRealCaptcha(falsePos2).isCaptcha).toBe(false);

      const realCaptchaMsg: BotMessage = {
        id: 'cap-real-1',
        channelId: '100000000000000001',
        embeds: [
          {
            title: 'Verificación humana requerida',
            description: 'Resuelve el captcha y escribe el código de la imagen para continuar.',
          },
        ],
        content: '',
      };
      expect(detectRealCaptcha(realCaptchaMsg).isCaptcha).toBe(true);

      const manager = new NetworkMissionManager({ diagnosticEngine });
      const alerts: CaptchaAlert[] = [];
      manager.on('captcha', (alert) => alerts.push(alert));

      const { context } = makeTestContext({ missionManager: manager });
      const res = await manager.inspectMessage(realCaptchaMsg, context);

      expect(res.captchaDetected).toBe(true);
      expect(alerts).toHaveLength(1);
      expect(alerts[0]?.accountId).toBe('acc-1');
      expect(repository.currentState.accounts[0]?.pausedByCaptcha).toBe(true);
    });
  });
});
