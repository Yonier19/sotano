import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  SpacemanCommandModule,
  parseSpacemanMultiplier,
} from '../commands/spaceman/spacemanCommand.js';
import { createDefaultCommandRegistry } from '../core/commandRegistry.js';
import { CasinoSessionStatsStore } from '../data/casinoStatsStore.js';
import { LiveLogStore } from '../data/liveLogStore.js';
import { LocalRepository } from '../data/localRepository.js';
import type { AccountProfile } from '../data/models.js';
import { ScheduleStateStore } from '../data/scheduleStateStore.js';
import { InMemorySecretStore } from '../data/secureStorage.js';
import { SotanoBalanceStore } from '../data/sotanoBalanceStore.js';
import { DiagnosticEngine } from '../diagnostic/diagnosticEngine.js';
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
    alias: 'Cuenta 1',
    channelId: 'chan-100',
    enabled: true,
    isDonor: false,
    pausedByCaptcha: false,
    commandOverrides: {},
    customCommands: [],
    ...overrides,
  };
}

describe('Scheduler Timing & Spaceman Instant Cashout', () => {
  let tempDir: string;
  let repository: LocalRepository;
  let liveLogStore: LiveLogStore;
  let scheduleStateStore: ScheduleStateStore;
  let diagnosticEngine: DiagnosticEngine;
  let engineManager: EngineManager | null = null;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sotano-sched-test-'));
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

  it('1) recalculates nextRunTimestamp immediately when intervalSec is changed hot via syncWithState', async () => {
    const registry = createDefaultCommandRegistry();
    const spacemanCmd = registry.resolve('spaceman').defaultCommand();
    spacemanCmd.enabled = true;
    spacemanCmd.intervalSec = 300; // Initial 5m interval

    await repository.updateState((s) => ({
      ...s,
      dryRun: true,
      accounts: [makeAccount({ id: 'acc-hot' })],
      commands: [spacemanCmd],
    }));

    engineManager = new EngineManager({
      repository,
      liveLogStore,
      scheduleStateStore,
      commandRegistry: registry,
      diagnosticEngine,
    });

    await engineManager.startService();

    // Update intervalSec hot from 300s -> 15s
    const beforeResync = Date.now();
    await repository.updateState((s) => ({
      ...s,
      commands: s.commands.map((c) => (c.id === 'spaceman' ? { ...c, intervalSec: 15 } : c)),
    }));
    await engineManager.syncWithState();

    const nextRun = scheduleStateStore.getNextRun('acc-hot', 'spaceman');
    expect(nextRun).not.toBeNull();
    const deltaMs = nextRun! - beforeResync;
    // Must be immediately rescheduled to ~15,000ms (not waiting for the old 300,000ms timer)
    expect(deltaMs).toBeGreaterThanOrEqual(14_000);
    expect(deltaMs).toBeLessThanOrEqual(17_000);

    // Verify LiveLogStore logged the exact reschedule interval
    const schedLogs = liveLogStore.getLogs().filter((l) => l.source === 'scheduler');
    expect(schedLogs.some((l) => l.message.includes('Reprogramado *spaceman en 15s'))).toBe(true);
  });

  it('2) strictly prioritizes account override intervalSec over global intervalSec and ignores defaultIntervalSec / cooldownBetweenGamesSec', async () => {
    const registry = createDefaultCommandRegistry();
    const spacemanCmd = registry.resolve('spaceman').defaultCommand();
    spacemanCmd.enabled = true;
    spacemanCmd.intervalSec = 25; // Differs from defaultIntervalSec (45)

    const accGlobal = makeAccount({ id: 'acc-global' });
    const accOverride = makeAccount({
      id: 'acc-override',
      commandOverrides: {
        spaceman: { intervalSec: 12 },
      },
    });

    await repository.updateState((s) => ({
      ...s,
      dryRun: true,
      accounts: [accGlobal, accOverride],
      commands: [spacemanCmd],
      casino: {
        ...s.casino,
        cooldownBetweenGamesSec: 40, // Must NOT silently override command intervalSec
      },
    }));

    const makeEngine = (accountId: string) =>
      new DiscordAccountEngine({
        accountId,
        repository,
        liveLogStore,
        scheduleStateStore,
        commandRegistry: registry,
        interactionHelper: new NetworkInteractionHelper({ dryRun: () => true }),
        autoRepairManager: new HybridAutoRepairManager(),
        golemManager: new GolemManager(),
        extraLifeManager: new ExtraLifeManager(),
        missionManager: new NetworkMissionManager({ diagnosticEngine }),
        diagnosticEngine,
        casinoStatsStore: new CasinoSessionStatsStore(),
        sotanoBalanceStore: new SotanoBalanceStore(),
      });

    const engGlobal = makeEngine('acc-global');
    const engOverride = makeEngine('acc-override');

    expect(engGlobal.resolveEffectiveIntervalSec(accGlobal, spacemanCmd)).toBe(25);
    expect(engOverride.resolveEffectiveIntervalSec(accOverride, spacemanCmd)).toBe(12);

    await engOverride.start();
    const beforeRun = Date.now();
    await engOverride.runCommandById('spaceman');
    const nextRun = scheduleStateStore.getNextRun('acc-override', 'spaceman');
    await engOverride.stop();

    expect(nextRun).not.toBeNull();
    const deltaMs = nextRun! - beforeRun;
    // Strictly rescheduled at ~12,000ms (override), NOT 25s (global), NOT 45s (default), NOT 40s (cooldownBetweenGamesSec)
    expect(deltaMs).toBeGreaterThanOrEqual(11_000);
    expect(deltaMs).toBeLessThanOrEqual(14_000);
  });

  it('3) Spaceman parses **1,55x** from SótanoBotAPP MESSAGE_UPDATE embed.fields and sends POST /api/v9/interactions immediately with correct application_id and no duplicates', async () => {
    expect(parseSpacemanMultiplier('**Multiplicador**: **1,55x**')).toBe(1.55);

    const sotanoBotId = '888777666555444333';
    const realGuildId = '111222333444555666';
    const registry = createDefaultCommandRegistry();
    const spacemanMod = new SpacemanCommandModule({ roundTimeoutMs: 2_000 });
    registry.register(spacemanMod);
    const spacemanCmd = spacemanMod.defaultCommand();
    spacemanCmd.enabled = true;
    spacemanCmd.intervalSec = 30;

    await repository.updateState((s) => ({
      ...s,
      dryRun: false,
      settings: {
        ...s.settings,
        sotanoBotId,
        allowedBotIds: ['429457053791158281', sotanoBotId],
      },
      accounts: [makeAccount({ id: 'acc-sp', channelId: 'chan-sp' })],
      commands: [spacemanCmd],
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
    await repository.setAccountToken('acc-sp', 'mock-discord-auth');

    const interactionCalls: Array<{ url: string; body: Record<string, unknown> }> = [];

    const mockFetch = vi.fn(async (url: string, init?: { body?: string }) => {
      if (url === DISCORD_INTERACTIONS_URL && init?.body) {
        interactionCalls.push({
          url,
          body: JSON.parse(init.body) as Record<string, unknown>,
        });
        return { ok: true, status: 204, text: async () => '' };
      }
      return { ok: true, status: 200, text: async () => JSON.stringify({ id: 'sent-1', channel_id: 'chan-sp', content: '*spaceman 500' }) };
    });

    const interactionHelper = new NetworkInteractionHelper({
      fetchFn: mockFetch,
      liveLogStore,
      diagnosticEngine,
    });
    interactionHelper.setSessionId('acc-sp', 'sess_live_sp_001');

    const engine = new DiscordAccountEngine({
      accountId: 'acc-sp',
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
      casinoStatsStore: new CasinoSessionStatsStore(),
      sotanoBalanceStore: new SotanoBalanceStore(),
      fetchFn: mockFetch,
      typingDelayMsRange: [0, 0],
    });

    // Mark engine running without opening a real external WebSocket
    (engine as unknown as { running: boolean }).running = true;

    const runPromise = engine.runCommandById('spaceman');

    // Allow sendMessage microtasks to subscribe listener
    await new Promise((r) => setTimeout(r, 20));

    // 1. MESSAGE_CREATE from SótanoBotAPP (carries guild_id and author.id)
    await engine.handleDispatchEvent('MESSAGE_CREATE', {
      id: 'msg-sp-900',
      channel_id: 'chan-sp',
      guild_id: realGuildId,
      author: { id: sotanoBotId },
      content: '',
      embeds: [
        {
          title: '**Spaceman — EL SÓTANO**',
          fields: [{ name: '**Multiplicador**', value: '**1,12x**' }],
        },
      ],
      components: [
        {
          type: 1,
          components: [
            {
              type: 2,
              style: 3,
              label: '¡Saltar ahora!',
              custom_id: 'sotano:sp:jump',
              disabled: false,
            },
          ],
        },
      ],
    });

    expect(interactionCalls).toHaveLength(0); // 1.12x < 1.50x

    // 2. Partial MESSAGE_UPDATE (omits guild_id like real Discord Gateway!) with **1,55x** in embed.fields
    await engine.handleDispatchEvent('MESSAGE_UPDATE', {
      id: 'msg-sp-900',
      channel_id: 'chan-sp',
      author: { id: sotanoBotId },
      content: '',
      embeds: [
        {
          title: '**Spaceman — EL SÓTANO**',
          fields: [{ name: '**Multiplicador**', value: '**1,55x**' }],
        },
      ],
      components: [
        {
          type: 1,
          components: [
            {
              type: 2,
              style: 3,
              label: '¡Saltar ahora!',
              custom_id: 'sotano:sp:jump',
              disabled: false,
            },
          ],
        },
      ],
    });

    // 3. Another fast MESSAGE_UPDATE at 1,70x must NOT trigger a duplicate click
    await engine.handleDispatchEvent('MESSAGE_UPDATE', {
      id: 'msg-sp-900',
      channel_id: 'chan-sp',
      author: { id: sotanoBotId },
      content: '',
      embeds: [
        {
          title: '**Spaceman — EL SÓTANO**',
          fields: [{ name: '**Multiplicador**', value: '**1,70x**' }],
        },
      ],
      components: [
        {
          type: 1,
          components: [
            {
              type: 2,
              style: 3,
              label: '¡Saltar ahora!',
              custom_id: 'sotano:sp:jump',
              disabled: false,
            },
          ],
        },
      ],
    });

    // 4. Final RETIRO EXITOSO update ends round
    await engine.handleDispatchEvent('MESSAGE_UPDATE', {
      id: 'msg-sp-900',
      channel_id: 'chan-sp',
      author: { id: sotanoBotId },
      content: '',
      embeds: [{ title: '**Spaceman**', description: '**RETIRO EXITOSO** en 1,55x' }],
      components: [],
    });

    await runPromise;
    await engine.stop();

    // Exactly 1 POST /api/v9/interactions call with SótanoBotAPP application_id & preserved guild_id
    expect(interactionCalls).toHaveLength(1);
    const payload = interactionCalls[0]!.body;
    expect(payload.type).toBe(3);
    expect(payload.application_id).toBe(sotanoBotId);
    expect(payload.guild_id).toBe(realGuildId);
    expect(payload.session_id).toBe('sess_live_sp_001');
    expect(payload.data).toEqual({
      component_type: 2,
      custom_id: 'sotano:sp:jump',
    });
  });
});
