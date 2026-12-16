import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LiveLogStore } from '../data/liveLogStore.js';
import { LocalRepository } from '../data/localRepository.js';
import type { AccountProfile, BotCommand } from '../data/models.js';
import { ScheduleStateStore } from '../data/scheduleStateStore.js';
import { InMemorySecretStore } from '../data/secureStorage.js';
import {
  PetCommandModule,
  isPetInfoButton,
  isPetZoneSendButton,
  selectPetZoneSendButton,
} from '../commands/pet/petCommand.js';
import { GenericCommandModule } from '../commands/generic/genericCommand.js';
import { createCommandContext, type CommandContext } from './commandContext.js';
import {
  InteractionHelper,
  type BotMessage,
  type DiscordButtonComponent,
} from './interactionHelper.js';
import { DefaultAutoRepairManager, DefaultMissionManager } from './managers.js';
import { CommandRegistry, createDefaultCommandRegistry } from './commandRegistry.js';

function makeAccount(overrides: Partial<AccountProfile> = {}): AccountProfile {
  return {
    id: 'acc-1',
    alias: 'Main',
    channelId: 'chan-default',
    enabled: true,
    isDonor: false,
    pausedByCaptcha: false,
    commandOverrides: {},
    customCommands: [],
    ...overrides,
  };
}

function makeCustomCommand(overrides: Partial<BotCommand> = {}): BotCommand {
  return {
    id: 'custom-daily',
    name: 'Daily Custom',
    commandText: '!daily',
    botTarget: 'Nekotina',
    intervalSec: 86400,
    enabled: true,
    autoConfirmButton: true,
    buttonKeywords: ['confirmar'],
    buttonCustomIds: [],
    chainAfterId: null,
    chainDelayMinSec: 0,
    chainDelayMaxSec: 0,
    ...overrides,
  };
}

describe('CommandRegistry & modular command system', () => {
  let tempDir: string;
  let repository: LocalRepository;
  let liveLogStore: LiveLogStore;
  let scheduleStateStore: ScheduleStateStore;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sotano-cmd-test-'));
    repository = new LocalRepository({
      configFilePath: path.join(tempDir, 'state.json'),
      secretStore: new InMemorySecretStore(),
    });
    await repository.init();
    liveLogStore = new LiveLogStore();
    scheduleStateStore = new ScheduleStateStore();
  });

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  function buildContext(params: {
    account?: AccountProfile;
    command: BotCommand;
    responses?: Array<BotMessage | null>;
    onClick?: (message: BotMessage, button: DiscordButtonComponent) => Promise<BotMessage | null>;
    onScheduleChain?: (accountId: string, targetCommandId: string, delaySec: number) => void;
    autoRepairManager?: DefaultAutoRepairManager;
    missionManager?: DefaultMissionManager;
    randomFn?: () => number;
  }): {
    context: CommandContext;
    sentMessages: Array<{ content: string; channelId: string }>;
    clickedButtons: DiscordButtonComponent[];
  } {
    const sentMessages: Array<{ content: string; channelId: string }> = [];
    const clickedButtons: DiscordButtonComponent[] = [];
    const responseQueue = [...(params.responses ?? [])];

    const interactionHelper = new InteractionHelper(async (msg, btn) => {
      clickedButtons.push(btn);
      if (params.onClick) {
        return params.onClick(msg, btn);
      }
      return null;
    });

    const context = createCommandContext({
      account: params.account ?? makeAccount(),
      command: params.command,
      repository,
      liveLogStore,
      scheduleStateStore,
      interactionHelper,
      autoRepairManager: params.autoRepairManager ?? new DefaultAutoRepairManager(),
      missionManager: params.missionManager ?? new DefaultMissionManager(),
      sendMessage: async (content, channelId) => {
        sentMessages.push({ content, channelId });
        return null;
      },
      waitForNekotinaResponse: async () => responseQueue.shift() ?? null,
      onScheduleChain: params.onScheduleChain,
      randomFn: params.randomFn,
    });

    return { context, sentMessages, clickedButtons };
  }

  it('registers built-in modules, resolves by id or command text, and creates default commands', () => {
    const registry = createDefaultCommandRegistry();

    expect(registry.list().map((m) => m.id)).toEqual([
      'mine',
      'fish',
      'collect',
      'claim',
      'work',
      'crime',
      'pet',
      'missions',
      'neko-buff-check',
      'neko-use-scroll',
      'neko-use-gusanito',
      'neko-use-linterna',
      'neko-use-vida',
      'neko-chop',
      'spaceman',
      'blackjack',
      'football',
      'ruleta',
      'sotano-juegos',
      'sotano-buscaminas',
      'sotano-slots',
      'sotano-dados',
      'sotano-ppt',
      'sotano-work',
      'sotano-daily',
      'sotano-cofre',
      'sotano-dep',
      'sotano-bal',
      'sotano-shop',
      'sotano-buy',
      'sotano-juego-solo',
      'sotano-juego-toggle',
      'sotano-carrera',
      'sotano-carrera-premio',
      'sotano-puertas',
      'sotano-supervivencia',
      'sotano-trivia',
      'sotano-emoji',
      'sotano-pelicula',
      'sotano-anime',
    ]);

    expect(registry.resolve('mine').id).toBe('mine');
    expect(registry.resolve('fish').id).toBe('fish');
    expect(registry.resolve('work').id).toBe('work');

    // Matches by commandText even when custom ID is used
    const renamedWork = makeCustomCommand({ id: 'my-work-slot', commandText: '!w' });
    expect(registry.resolve(renamedWork).id).toBe('work');

    // Default commands factory checks
    const defaults = registry.createDefaultCommands();
    const byId = new Map(defaults.map((c) => [c.id, c]));

    expect(byId.get('mine')?.commandText).toBe('!mine 10');
    expect(byId.get('fish')?.commandText).toBe('!fish 10');
    expect(byId.get('fish')?.chainAfterId).toBe('mine');
    expect(byId.get('fish')?.chainDelayMinSec).toBe(4);
    expect(byId.get('fish')?.chainDelayMaxSec).toBe(9);
    expect(byId.get('collect')?.commandText).toBe('!collect');
    expect(byId.get('claim')?.commandText).toBe('!claim');
    expect(byId.get('claim')?.intervalSec).toBe(43200);
    expect(byId.get('claim')?.enabled).toBe(false);
    expect(byId.get('work')?.commandText).toBe('!w');
    expect(byId.get('work')?.intervalSec).toBe(3600);
    expect(byId.get('crime')?.commandText).toBe('!crime');
    expect(byId.get('crime')?.intervalSec).toBe(63);
    expect(byId.get('pet')?.commandText).toBe('!pet');
    expect(byId.get('missions')?.commandText).toBe('!misiones');
  });

  it('falls back to GenericCommandModule for custom web commands and supports autoConfirmButton & cooldown', async () => {
    const registry = createDefaultCommandRegistry();
    const customCmd = makeCustomCommand();

    const resolved = registry.resolve(customCmd);
    expect(resolved).toBeInstanceOf(GenericCommandModule);
    expect(resolved.id).toBe('generic');
    expect(registry.resolve('unknown-command-id').id).toBe('generic');

    const { context, sentMessages, clickedButtons } = buildContext({
      command: customCmd,
      responses: [
        {
          id: 'msg-1',
          channelId: 'chan-default',
          content: '¿Deseas reclamar tu recompensa diaria?',
          components: [
            {
              components: [
                { style: 2, label: 'Cancelar', custom_id: 'daily:cancel', disabled: false },
                { style: 3, label: 'Confirmar', custom_id: 'daily:confirm', disabled: false },
              ],
            },
          ],
        },
      ],
    });

    const result = await resolved.execute(context);
    expect(result.status).toBe('ok');
    expect(result.clickedCustomId).toBe('daily:confirm');
    expect(sentMessages).toEqual([{ content: '!daily', channelId: 'chan-default' }]);
    expect(clickedButtons).toHaveLength(1);

    // Cooldown detection on generic command
    const cooldownRun = buildContext({
      command: customCmd,
      responses: [
        {
          id: 'msg-2',
          channelId: 'chan-default',
          content: 'Debes esperar 1m 30s para volver a usar este comando.',
        },
      ],
    });
    const cdResult = await resolved.execute(cooldownRun.context);
    expect(cdResult.status).toBe('cooldown');
    expect(cdResult.cooldownRemainingSec).toBe(90);
  });

  it('chains mine -> fish (4-9s), increments per-account mine count, and triggers reactive AutoRepair', async () => {
    const registry = createDefaultCommandRegistry();
    const defaults = registry.createDefaultCommands();

    await repository.saveState({
      ...repository.currentState,
      commands: defaults,
      autoRepair: {
        enabled: true,
        commandText: '!reparar pico',
        triggerKeywords: ['pico está roto', 'durabilidad baja'],
        cooldownSec: 10,
        autoConfirmButton: false,
        buttonKeywords: [],
        buttonCustomIds: [],
      },
    });

    const mineModule = registry.resolve('mine');
    const mineCmd = defaults.find((c) => c.id === 'mine')!;
    const autoRepair = new DefaultAutoRepairManager();
    const scheduledChains: Array<{ accountId: string; targetCommandId: string; delaySec: number }> =
      [];

    const account = makeAccount({
      id: 'acc-miner',
      commandOverrides: {
        mine: { channelId: 'chan-mine-override' },
      },
    });

    const { context, sentMessages } = buildContext({
      account,
      command: mineCmd,
      autoRepairManager: autoRepair,
      randomFn: () => 0.5, // 4 + 0.5 * (9 - 4) = 6.5s
      responses: [
        {
          id: 'msg-mine',
          channelId: 'chan-mine-override',
          content: '¡Minaste 10 veces! Aviso: tu pico está roto.',
        },
        {
          id: 'msg-repair',
          channelId: 'chan-mine-override',
          content: 'Tu pico fue reparado.',
        },
      ],
      onScheduleChain: (accountId, targetCommandId, delaySec) => {
        scheduledChains.push({ accountId, targetCommandId, delaySec });
      },
    });

    const result = await mineModule.execute(context);
    expect(result.status).toBe('ok');
    expect(result.chainedCommandId).toBe('fish');
    expect(autoRepair.getMineCount('acc-miner')).toBe(1);
    expect(result.metadata?.autoRepairTriggered).toBe(true);
    expect(result.metadata?.autoRepairReason).toBe('reactive');

    // Verified override channel used and both !mine 10 and !reparar pico were sent
    expect(sentMessages).toEqual([
      { content: '!mine 10', channelId: 'chan-mine-override' },
      { content: '!reparar pico', channelId: 'chan-mine-override' },
    ]);

    // Chained fish scheduled within 4-9s and reflected in ScheduleStateStore
    expect(scheduledChains).toHaveLength(1);
    expect(scheduledChains[0]).toEqual({
      accountId: 'acc-miner',
      targetCommandId: 'fish',
      delaySec: 6.5,
    });
    expect(scheduleStateStore.getNextRun('acc-miner', 'fish')).not.toBeNull();
  });

  it('respects isDonor in claim and selects green (style === 3) enabled button in crime', async () => {
    const registry = createDefaultCommandRegistry();
    const claimModule = registry.resolve('claim');
    const claimCmd = claimModule.defaultCommand();

    // Non-donor account skips !claim
    const nonDonor = buildContext({
      account: makeAccount({ isDonor: false }),
      command: claimCmd,
    });
    const skipped = await claimModule.execute(nonDonor.context);
    expect(skipped.status).toBe('skipped');
    expect(nonDonor.sentMessages).toHaveLength(0);

    // Donor account executes !claim
    const donor = buildContext({
      account: makeAccount({ isDonor: true }),
      command: claimCmd,
      responses: [{ id: 'm-claim', channelId: 'chan-default', content: 'Recompensa reclamada.' }],
    });
    const claimed = await claimModule.execute(donor.context);
    expect(claimed.status).toBe('ok');
    expect(donor.sentMessages).toEqual([{ content: '!claim', channelId: 'chan-default' }]);

    // Crime selects enabled green button (style === 3)
    const crimeModule = registry.resolve('crime');
    const crimeCmd = crimeModule.defaultCommand();
    const crimeRun = buildContext({
      command: crimeCmd,
      responses: [
        {
          id: 'm-crime',
          channelId: 'chan-default',
          content: 'Elige tu objetivo:',
          components: [
            {
              components: [
                { style: 4, label: 'Riesgoso', custom_id: 'crime:red', disabled: false },
                { style: 3, label: 'Deshabilitado', custom_id: 'crime:green-off', disabled: true },
                { style: 3, label: 'Seguro', custom_id: 'crime:green-ok', disabled: false },
              ],
            },
          ],
        },
      ],
    });
    const crimeRes = await crimeModule.execute(crimeRun.context);
    expect(crimeRes.status).toBe('ok');
    expect(crimeRes.clickedCustomId).toBe('crime:green-ok');
  });

  it('detects nk:pet-zone-send: buttons without label, chooses zone ex_1..ex_4, and ignores petview. buttons', async () => {
    // Direct unit checks on helper predicates
    const infoBtn: DiscordButtonComponent = {
      style: 2,
      custom_id: 'nk:petview.ex_1',
      disabled: false,
      emoji: { name: 'petexplore' },
    };
    const disabledSendBtn: DiscordButtonComponent = {
      style: 3,
      custom_id: 'nk:pet-zone-send:ex_1',
      disabled: true,
    };
    const labellessSendEx2: DiscordButtonComponent = {
      style: 3,
      custom_id: 'nk:pet-zone-send:ex_2',
      disabled: false,
      // label intentionally omitted!
    };
    const labellessEmojiSend: DiscordButtonComponent = {
      style: 3,
      custom_id: 'nk:custom-zone:ex_3',
      disabled: false,
      emoji: { name: 'petexplore' },
    };

    expect(isPetInfoButton(infoBtn)).toBe(true);
    expect(isPetZoneSendButton(infoBtn)).toBe(false);
    expect(isPetZoneSendButton(disabledSendBtn)).toBe(false);
    expect(isPetZoneSendButton(labellessSendEx2)).toBe(true);
    expect(isPetZoneSendButton(labellessEmojiSend)).toBe(true);

    // Selecting preferred zone ex_3 picks the emoji-based labelless button; default picks ex_2 over disabled ex_1
    const allButtons = [infoBtn, disabledSendBtn, labellessSendEx2, labellessEmojiSend];
    expect(selectPetZoneSendButton(allButtons)?.custom_id).toBe('nk:pet-zone-send:ex_2');
    expect(selectPetZoneSendButton(allButtons, 'ex_3')?.custom_id).toBe('nk:custom-zone:ex_3');

    // End-to-end execution through PetCommandModule: opens nk.pet-zones-menu. then clicks nk:pet-zone-send:ex_4 without label
    const petModule = new PetCommandModule();
    const petCmd: BotCommand = {
      ...petModule.defaultCommand(),
      buttonCustomIds: ['ex_4'],
    };

    const initialPetMsg: BotMessage = {
      id: 'pet-1',
      channelId: 'chan-default',
      content: 'Estado de tu mascota',
      components: [
        {
          components: [
            { style: 2, custom_id: 'petview.stats', label: 'Info', disabled: false },
            { style: 1, custom_id: 'nk.pet-zones-menu.12345', label: 'Zonas', disabled: false },
          ],
        },
      ],
    };

    const zonesMenuMsg: BotMessage = {
      id: 'pet-2',
      channelId: 'chan-default',
      content: 'Selecciona una zona de expedición:',
      components: [
        {
          components: [
            { style: 2, custom_id: 'nk:petview.ex_4', disabled: false },
            { style: 3, custom_id: 'nk:pet-zone-send:ex_1', disabled: false },
            { style: 3, custom_id: 'nk:pet-zone-send:ex_4', disabled: false },
          ],
        },
      ],
    };

    const petRun = buildContext({
      command: petCmd,
      responses: [initialPetMsg],
      onClick: async (_msg, btn) => {
        if (btn.custom_id?.includes('nk.pet-zones-menu.')) {
          return zonesMenuMsg;
        }
        return null;
      },
    });

    const petResult = await petModule.execute(petRun.context);
    expect(petResult.status).toBe('ok');
    expect(petResult.clickedCustomId).toBe('nk:pet-zone-send:ex_4');
    expect(petRun.clickedButtons.map((b) => b.custom_id)).toEqual([
      'nk.pet-zones-menu.12345',
      'nk:pet-zone-send:ex_4',
    ]);
  });

  it('clicks claim buttons in missions and delegates parsing/queueing to MissionManager', async () => {
    const registry = createDefaultCommandRegistry();
    const missionsModule = registry.resolve('missions');
    const missionsCmd = missionsModule.defaultCommand();
    const missionManager = new DefaultMissionManager();
    const spy = vi.spyOn(missionManager, 'parseAndEnqueue');

    const initialMsg: BotMessage = {
      id: 'mis-1',
      channelId: 'chan-default',
      content: 'Misiones diarias:\n1. Minar 10 veces (10/10)\n2. Pescar 5 veces (2/5)',
      components: [
        {
          components: [
            { style: 3, label: 'Reclamar', custom_id: 'nk:mission-claim:1', disabled: false },
          ],
        },
      ],
    };

    const updatedMsg: BotMessage = {
      id: 'mis-2',
      channelId: 'chan-default',
      content: 'Misiones diarias:\n1. Minar 10 veces (10/10) ✅\n2. Pescar 5 veces (2/5)',
      components: [],
    };

    const run = buildContext({
      command: missionsCmd,
      missionManager,
      responses: [initialMsg],
      onClick: async () => updatedMsg,
    });

    const result = await missionsModule.execute(run.context);
    expect(result.status).toBe('ok');
    expect(result.clickedCustomId).toBe('nk:mission-claim:1');
    expect(spy).toHaveBeenCalledTimes(1);
    expect(missionManager.getQueue('acc-1')).toHaveLength(1);
    expect(missionManager.getQueue('acc-1')[0]?.raw).toContain('Pescar 5 veces');

    // Registry allows registering/unregistering isolated modules cleanly
    const customRegistry = new CommandRegistry();
    expect(customRegistry.has('mine')).toBe(false);
    customRegistry.register(registry.resolve('mine'));
    expect(customRegistry.has('mine')).toBe(true);
    expect(customRegistry.unregister('mine')).toBe(true);
    expect(customRegistry.has('mine')).toBe(false);
  });
});
