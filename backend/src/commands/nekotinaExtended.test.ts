import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  NekoBuffCheckCommandModule,
  NekoUseGusanitoCommandModule,
  NekoUseLinternaCommandModule,
  NekoUseScrollCommandModule,
  NekoUseVidaCommandModule,
  parseActiveBuffs,
} from './buffs/buffsCommand.js';
import { ChopCommandModule } from './chop/chopCommand.js';
import { CrimeCommandModule, DEFAULT_CRIME_BUTTON_KEYWORDS } from './crime/crimeCommand.js';
import { PetCommandModule } from './pet/petCommand.js';
import { createCommandContext, type CommandContext, type LiveMessageEvent } from '../core/commandContext.js';
import { createDefaultCommandRegistry } from '../core/commandRegistry.js';
import {
  InteractionHelper,
  type BotMessage,
  type DiscordButtonComponent,
} from '../core/interactionHelper.js';
import { DefaultAutoRepairManager, DefaultMissionManager } from '../core/managers.js';
import { LiveLogStore } from '../data/liveLogStore.js';
import { LocalRepository } from '../data/localRepository.js';
import type { AccountProfile, BotCommand } from '../data/models.js';
import { ScheduleStateStore } from '../data/scheduleStateStore.js';
import { InMemorySecretStore } from '../data/secureStorage.js';
import { DiagnosticEngine } from '../diagnostic/diagnosticEngine.js';
import { NetworkMissionManager, type CaptchaAlert } from '../network/missionManager.js';

function makeAccount(overrides: Partial<AccountProfile> = {}): AccountProfile {
  return {
    id: 'acc-1',
    alias: 'Cuenta Principal',
    channelId: 'chan-neko',
    enabled: true,
    isDonor: false,
    pausedByCaptcha: false,
    commandOverrides: {},
    customCommands: [],
    ...overrides,
  };
}

describe('Nekotina Extended Commands (buffs, chop, crime, pet, captcha)', () => {
  let tempDir: string;
  let repository: LocalRepository;
  let liveLogStore: LiveLogStore;
  let scheduleStateStore: ScheduleStateStore;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sotano-neko-ext-'));
    repository = new LocalRepository({
      configFilePath: path.join(tempDir, 'state.json'),
      secretStore: new InMemorySecretStore(),
    });
    await repository.init();
    await repository.upsertAccount(makeAccount());
    liveLogStore = new LiveLogStore();
    scheduleStateStore = new ScheduleStateStore();
  });

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  function buildContext(params: {
    command: BotCommand;
    responses?: Array<BotMessage | null>;
    onClick?: (message: BotMessage, button: DiscordButtonComponent) => Promise<BotMessage | null>;
    account?: AccountProfile;
  }): {
    context: CommandContext;
    sent: string[];
    clicked: DiscordButtonComponent[];
    emitLiveEvent: (event: LiveMessageEvent) => void;
  } {
    const sent: string[] = [];
    const clicked: DiscordButtonComponent[] = [];
    const queue = [...(params.responses ?? [])];
    const listeners = new Set<(event: LiveMessageEvent) => void>();

    const interactionHelper = new InteractionHelper(async (msg, btn) => {
      clicked.push(btn);
      return params.onClick ? params.onClick(msg, btn) : null;
    });

    const context = createCommandContext({
      account: params.account ?? repository.currentState.accounts[0] ?? makeAccount(),
      command: params.command,
      repository,
      liveLogStore,
      scheduleStateStore,
      interactionHelper,
      autoRepairManager: new DefaultAutoRepairManager(),
      missionManager: new DefaultMissionManager(),
      sendMessage: async (content) => {
        sent.push(content);
        return null;
      },
      waitForNekotinaResponse: async () => queue.shift() ?? null,
      subscribeToMessageEvents: (handler) => {
        listeners.add(handler);
        return () => listeners.delete(handler);
      },
    });

    return {
      context,
      sent,
      clicked,
      emitLiveEvent: (event) => {
        for (const listener of listeners) {
          listener(event);
        }
      },
    };
  }

  it('1) parses !buff (Vida extra, Haste, Bait, Light) and handles !use vida "Ese latido extra todavía late"', async () => {
    const buffMsg: BotMessage = {
      id: 'buff-1',
      channelId: 'chan-neko',
      content: '',
      embeds: [
        {
          title: 'Potenciadores Activos',
          description: [
            '❤️ Vida extra',
            '⚡ Haste (en 24 minutos)',
            '🪱 Bait (en 51 minutos)',
            '🔦 Light (en 1 hora y 5 minutos)',
          ].join('\n'),
        },
      ],
    };

    const parsed = parseActiveBuffs(buffMsg);
    expect(parsed.hasHeader).toBe(true);
    expect(parsed.extraLife).toBe(true);
    expect(parsed.haste).toEqual({ active: true, remainingSec: 1440, remainingMin: 24 });
    expect(parsed.bait).toEqual({ active: true, remainingSec: 3060, remainingMin: 51 });
    expect(parsed.light).toEqual({ active: true, remainingSec: 3900, remainingMin: 65 });

    const buffModule = new NekoBuffCheckCommandModule();
    expect(buffModule.defaultCommand().enabled).toBe(false);
    const buffRun = buildContext({
      command: buffModule.defaultCommand(),
      responses: [buffMsg],
    });
    const buffRes = await buffModule.execute(buffRun.context);
    expect(buffRes.status).toBe('ok');
    expect(buffRun.sent).toEqual(['!buff']);
    expect(buffRes.metadata?.buffs).toEqual(parsed);

    // !use vida when already active ("Ese latido extra todavía late") -> active, no loop
    const vidaModule = new NekoUseVidaCommandModule();
    expect(vidaModule.defaultCommand().enabled).toBe(false);
    const vidaRun = buildContext({
      command: vidaModule.defaultCommand(),
      responses: [
        {
          id: 'vida-1',
          channelId: 'chan-neko',
          content: 'Ese latido extra todavía late dentro de ti.',
        },
      ],
    });
    const vidaRes = await vidaModule.execute(vidaRun.context);
    expect(vidaRes.status).toBe('ok');
    expect(vidaRes.metadata?.extraLifeActive).toBe(true);
    expect(vidaRes.metadata?.alreadyActive).toBe(true);
    expect(vidaRes.metadata?.pauseSchedule).toBe(true);
    expect(vidaRun.clicked).toHaveLength(0);
  });

  it('2) !use scroll ignores suggestion button ("Usar Acero") on "Item no encontrado" and pauses retry; reschedules on Haste/Bait/Light expiration and respects Haste dynamic cooldowns', async () => {
    const scrollModule = new NekoUseScrollCommandModule();
    expect(scrollModule.defaultCommand().intervalSec).toBe(1800);
    expect(scrollModule.defaultCommand().enabled).toBe(false);

    const notFoundRun = buildContext({
      command: scrollModule.defaultCommand(),
      responses: [
        {
          id: 'scroll-404',
          channelId: 'chan-neko',
          content: '',
          embeds: [
            {
              title: 'Item no encontrado',
              description: 'No se encontró "scroll" en tu inventario. ¿Quisiste usar otro objeto?',
            },
          ],
          components: [
            {
              type: 1,
              components: [
                {
                  type: 2,
                  style: 1,
                  label: 'Usar Acero',
                  custom_id: 'nk:use-suggest:acero',
                  disabled: false,
                },
              ],
            },
          ],
        },
      ],
    });

    const notFoundRes = await scrollModule.execute(notFoundRun.context);
    expect(notFoundRes.status).toBe('skipped');
    expect(notFoundRes.clickedCustomId).toBeNull();
    expect(notFoundRes.metadata?.itemNotFound).toBe(true);
    expect(notFoundRes.metadata?.pauseSchedule).toBe(true);
    // Crucial: suggestion button "Usar Acero" must NEVER be clicked
    expect(notFoundRun.clicked).toHaveLength(0);

    // Valid activation with Expiración reschedules dynamically
    const activeRun = buildContext({
      command: scrollModule.defaultCommand(),
      responses: [
        {
          id: 'scroll-ok',
          channelId: 'chan-neko',
          content: '',
          embeds: [
            {
              title: 'Potenciador Haste activado (-50% de cooldown)',
              fields: [{ name: 'Expiración', value: 'en 28 minutos' }],
            },
          ],
        },
      ],
    });
    const activeRes = await scrollModule.execute(activeRun.context);
    expect(activeRes.status).toBe('ok');
    expect(activeRes.nextDelaySec).toBe(28 * 60);

    // !use gusanito (Bait) and !use linterna (Light)
    const gusanitoMod = new NekoUseGusanitoCommandModule();
    expect(gusanitoMod.defaultCommand().intervalSec).toBe(3600);
    const gusanitoRun = buildContext({
      command: gusanitoMod.defaultCommand(),
      responses: [
        {
          id: 'bait-ok',
          channelId: 'chan-neko',
          content: 'Bait activado. Expiración: en 55 minutos.',
        },
      ],
    });
    const gusanitoRes = await gusanitoMod.execute(gusanitoRun.context);
    expect(gusanitoRes.status).toBe('ok');
    expect(gusanitoRes.nextDelaySec).toBe(55 * 60);

    const linternaMod = new NekoUseLinternaCommandModule();
    expect(linternaMod.defaultCommand().intervalSec).toBe(3600);
    const linternaRun = buildContext({
      command: linternaMod.defaultCommand(),
      responses: [
        {
          id: 'light-ok',
          channelId: 'chan-neko',
          content: 'Light activado. Expiración: en 60 minutos.',
        },
      ],
    });
    const linternaRes = await linternaMod.execute(linternaRun.context);
    expect(linternaRes.status).toBe('ok');
    expect(linternaRes.nextDelaySec).toBe(3600);

    // Dynamic cooldown detection under Haste (-50% cooldown phrasing)
    const helper = new InteractionHelper();
    expect(
      helper.detectCooldownSec({
        id: 'cd-haste-1',
        channelId: 'chan-neko',
        content: 'Podrás regresar a las minas pronto (en 14 segundos)',
      }),
    ).toBe(14);
    expect(
      helper.detectCooldownSec({
        id: 'cd-haste-2',
        channelId: 'chan-neko',
        content: 'Podrás regresar a las minas en breve (en 2 minutos)',
      }),
    ).toBe(120);
  });

  it('3) !chop handles "Bosques para talar" menu (ignoring <-, X, ->) and pauses on "Para este bosque necesitas el hacha"', async () => {
    const chopMod = new ChopCommandModule();
    const defaultCmd = chopMod.defaultCommand();
    expect(defaultCmd.id).toBe('neko-chop');
    expect(defaultCmd.commandText).toBe('!chop 1');
    expect(defaultCmd.enabled).toBe(false);
    expect(defaultCmd.intervalSec).toBe(60);

    // Menu mode (`!chop`) selecting configured forest index 2 while ignoring pagination buttons
    const menuCmd: BotCommand = {
      ...defaultCmd,
      commandText: '!chop',
      buttonKeywords: ['2'],
    };

    const menuRun = buildContext({
      command: menuCmd,
      responses: [
        {
          id: 'chop-menu-1',
          channelId: 'chan-neko',
          content: '',
          embeds: [{ title: 'Bosques para talar', description: 'Elige un bosque para talar madera.' }],
          components: [
            {
              type: 1,
              components: [
                { type: 2, style: 2, label: '<-', custom_id: 'nk:chop:prev', disabled: false },
                { type: 2, style: 4, label: 'X', custom_id: 'nk:chop:close', disabled: false },
                { type: 2, style: 2, label: '->', custom_id: 'nk:chop:next', disabled: false },
              ],
            },
            {
              type: 1,
              components: [
                { type: 2, style: 1, label: 'Bosque 1', custom_id: 'nk:chop:forest:1', disabled: false },
                { type: 2, style: 1, label: 'Bosque 2', custom_id: 'nk:chop:forest:2', disabled: false },
                { type: 2, style: 1, label: 'Bosque 3', custom_id: 'nk:chop:forest:3', disabled: false },
              ],
            },
          ],
        },
      ],
      onClick: async () => ({
        id: 'chop-menu-after',
        channelId: 'chan-neko',
        content: 'Has talado 12 troncos en el Bosque 2.',
      }),
    });

    const menuRes = await chopMod.execute(menuRun.context);
    expect(menuRes.status).toBe('ok');
    expect(menuRes.clickedCustomId).toBe('nk:chop:forest:2');
    expect(menuRun.clicked.map((b) => b.custom_id)).toEqual(['nk:chop:forest:2']);

    // Direct mode error: "Para este bosque necesitas el hacha" -> logs alert and pauses retry
    const missingAxeRun = buildContext({
      command: { ...defaultCmd, commandText: '!chop 3' },
      responses: [
        {
          id: 'chop-axe-err',
          channelId: 'chan-neko',
          content: 'Para este bosque necesitas el hacha de hierro o superior.',
        },
      ],
    });

    const axeRes = await chopMod.execute(missingAxeRun.context);
    expect(axeRes.status).toBe('skipped');
    expect(axeRes.metadata?.missingAxe).toBe(true);
    expect(axeRes.metadata?.pauseSchedule).toBe(true);
    expect(
      liveLogStore.getLogs().some((l) => l.level === 'warn' && l.message.includes('Para este bosque necesitas el hacha')),
    ).toBe(true);
  });

  it('4) !crime clicks "Saquear barco" / "Asaltar" / "Lavar dinero" (configurable & random) and detects edited "Resultado en ..." embed', async () => {
    const crimeMod = new CrimeCommandModule({ randomFn: () => 0.9 });
    const defaultCrime = crimeMod.defaultCommand();
    expect(defaultCrime.buttonKeywords).toEqual([...DEFAULT_CRIME_BUTTON_KEYWORDS]);

    const crimeMenuMsg: BotMessage = {
      id: 'crime-msg-1',
      channelId: 'chan-neko',
      content: '¿Qué crimen quieres cometer?',
      components: [
        {
          type: 1,
          components: [
            { type: 2, style: 1, label: 'Asaltar', custom_id: 'nk:crime:asaltar', disabled: false },
            { type: 2, style: 1, label: 'Saquear barco', custom_id: 'nk:crime:barco', disabled: false },
            { type: 2, style: 1, label: 'Lavar dinero', custom_id: 'nk:crime:lavar', disabled: false },
          ],
        },
      ],
    };

    // Configured to prefer "saquear barco" + edited embed "Resultado en ..."
    const barcoRun = buildContext({
      command: { ...defaultCrime, buttonKeywords: ['saquear barco'] },
      responses: [crimeMenuMsg],
      onClick: async () => {
        barcoRun.emitLiveEvent({
          type: 'MESSAGE_UPDATE',
          message: {
            id: 'crime-msg-1',
            channelId: 'chan-neko',
            content: '',
            embeds: [{ title: 'Crimen en curso', description: 'Resultado en 5 segundos...' }],
          },
        });
        return null;
      },
    });
    const barcoRes = await crimeMod.execute(barcoRun.context);
    expect(barcoRes.status).toBe('ok');
    expect(barcoRes.clickedCustomId).toBe('nk:crime:barco');
    expect(barcoRes.metadata?.resultEmbedDetected).toBe(true);
    expect(barcoRes.metadata?.turnCompleted).toBe(true);

    // Configured to "asaltar"
    const asaltarRun = buildContext({
      command: { ...defaultCrime, buttonKeywords: ['asaltar'] },
      responses: [crimeMenuMsg],
    });
    const asaltarRes = await crimeMod.execute(asaltarRun.context);
    expect(asaltarRes.clickedCustomId).toBe('nk:crime:asaltar');

    // Configured to "lavar dinero"
    const lavarRun = buildContext({
      command: { ...defaultCrime, buttonKeywords: ['lavar dinero'] },
      responses: [crimeMenuMsg],
    });
    const lavarRes = await crimeMod.execute(lavarRun.context);
    expect(lavarRes.clickedCustomId).toBe('nk:crime:lavar');

    // Random enabled mode picks index 2 ("Lavar dinero") when randomFn = 0.9
    const randomRun = buildContext({
      command: { ...defaultCrime, buttonKeywords: ['random'] },
      responses: [crimeMenuMsg],
    });
    const randomRes = await crimeMod.execute(randomRun.context);
    expect(randomRes.clickedCustomId).toBe('nk:crime:lavar');
    expect(randomRes.metadata?.selectionMode).toBe('random');
  });

  it('5) !pet supports direct "!pet explore 19" and emits frontend warning notification on "ha huido" / "Planta Mágica"', async () => {
    const petMod = new PetCommandModule();
    const directRun = buildContext({
      command: { ...petMod.defaultCommand(), commandText: '!pet explore 19' },
      responses: [
        {
          id: 'pet-direct-1',
          channelId: 'chan-neko',
          content: 'Tu mascota salió a explorar la zona 19.',
        },
      ],
    });

    const directRes = await petMod.execute(directRun.context);
    expect(directRes.status).toBe('ok');
    expect(directRun.sent).toEqual(['!pet explore 19']);
    expect(directRes.metadata?.directExplore).toBe(true);
    expect(directRes.metadata?.zoneArg).toBe('19');

    // Warning notification when pet flees or encounters Planta Mágica
    const warnRun = buildContext({
      command: { ...petMod.defaultCommand(), commandText: '!pet explore 19' },
      responses: [
        {
          id: 'pet-flee-1',
          channelId: 'chan-neko',
          embeds: [
            {
              title: '¡Alerta de Mascota!',
              description: 'Tu mascota se asustó con una Planta Mágica y ha huido.',
            },
          ],
          content: '',
        },
      ],
    });

    const warnRes = await petMod.execute(warnRun.context);
    expect(warnRes.metadata?.petWarningDetected).toBe(true);
    const notifLog = liveLogStore
      .getLogs()
      .find((l) => l.level === 'warn' && l.metadata?.notification === true);
    expect(notifLog).toBeDefined();
    expect(notifLog?.message).toMatch(/Planta Mágica|ha huido/i);
  });

  it('6) captures captcha text, imageUrl, and buttons while pausing account without auto-solving, and merges new default commands safely', async () => {
    const diagnosticEngine = new DiagnosticEngine();
    const missionManager = new NetworkMissionManager({ diagnosticEngine });
    const alerts: CaptchaAlert[] = [];
    missionManager.on('captcha', (a) => alerts.push(a));

    const { context, clicked } = buildContext({
      command: new ChopCommandModule().defaultCommand(),
    });

    const captchaMsg: BotMessage = {
      id: 'cap-img-1',
      channelId: 'chan-neko',
      content: '',
      embeds: [
        {
          title: 'Verificación de Captcha',
          description: 'Resuelve el captcha seleccionando el botón correcto para continuar.',
          image: { url: 'https://cdn.discordapp.com/attachments/1/2/captcha.png' },
        },
      ],
      components: [
        {
          type: 1,
          components: [
            { type: 2, style: 1, label: 'Gato', custom_id: 'nk:captcha:opt1', disabled: false },
            { type: 2, style: 1, label: 'Perro', custom_id: 'nk:captcha:opt2', disabled: false },
          ],
        },
      ],
    };

    const inspection = await missionManager.inspectMessage(captchaMsg, context);
    expect(inspection.captchaDetected).toBe(true);
    expect(clicked).toHaveLength(0); // Never auto-solves or clicks captcha buttons
    expect(repository.currentState.accounts[0]?.pausedByCaptcha).toBe(true);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]?.imageUrl).toBe('https://cdn.discordapp.com/attachments/1/2/captcha.png');
    expect(alerts[0]?.buttons?.map((b) => b.label)).toEqual(['Gato', 'Perro']);
    expect(alerts[0]?.fullText).toContain('Resuelve el captcha');

    // LocalRepository.mergeDefaultCommands adds new commands without overwriting user-configured ones
    const registry = createDefaultCommandRegistry();
    await repository.saveState({
      ...repository.currentState,
      commands: [
        {
          id: 'mine',
          name: 'Mi Mina Personalizada',
          commandText: '!mine 25',
          intervalSec: 42,
          enabled: true,
          autoConfirmButton: false,
          buttonKeywords: [],
          buttonCustomIds: [],
          chainAfterId: null,
          chainDelayMinSec: 0,
          chainDelayMaxSec: 0,
        },
      ],
    });

    const merged = await repository.mergeDefaultCommands(registry.createDefaultCommands());
    expect(merged.addedIds).toContain('neko-buff-check');
    expect(merged.addedIds).toContain('neko-use-scroll');
    expect(merged.addedIds).toContain('neko-use-gusanito');
    expect(merged.addedIds).toContain('neko-use-linterna');
    expect(merged.addedIds).toContain('neko-use-vida');
    expect(merged.addedIds).toContain('neko-chop');
    expect(merged.addedIds).not.toContain('mine');

    const preservedMine = merged.state.commands.find((c) => c.id === 'mine');
    expect(preservedMine?.commandText).toBe('!mine 25');
    expect(preservedMine?.intervalSec).toBe(42);
  });
});
