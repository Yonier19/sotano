import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createCommandContext, type CommandContext } from '../core/commandContext.js';
import { createDefaultCommandRegistry } from '../core/commandRegistry.js';
import { InteractionHelper, type BotMessage } from '../core/interactionHelper.js';
import { DefaultAutoRepairManager, DefaultMissionManager } from '../core/managers.js';
import { CasinoSessionStatsStore } from '../data/casinoStatsStore.js';
import { LiveLogStore } from '../data/liveLogStore.js';
import { LocalRepository } from '../data/localRepository.js';
import type { AccountProfile, BotCommand } from '../data/models.js';
import { SotanoBalanceStore } from '../data/sotanoBalanceStore.js';
import { InMemorySecretStore } from '../data/secureStorage.js';
import { SotanoBalCommandModule, parseSotanoBalance } from './sotano-bal/sotanoBalCommand.js';
import { SotanoCofreCommandModule } from './sotano-cofre/sotanoCofreCommand.js';
import { SotanoDailyCommandModule } from './sotano-daily/sotanoDailyCommand.js';
import { SotanoDepCommandModule } from './sotano-dep/sotanoDepCommand.js';
import { SotanoWorkCommandModule } from './sotano-work/sotanoWorkCommand.js';
import { SpacemanCommandModule } from './spaceman/spacemanCommand.js';

function makeAccount(overrides: Partial<AccountProfile> = {}): AccountProfile {
  return {
    id: 'acc-eco',
    alias: 'Economía 1',
    channelId: 'chan-sotano-eco',
    enabled: true,
    isDonor: false,
    pausedByCaptcha: false,
    commandOverrides: {},
    customCommands: [],
    ...overrides,
  };
}

describe('Economía — EL SÓTANO (*work, *daily, *cofre, *dep, *bal)', () => {
  let tempDir: string;
  let repository: LocalRepository;
  let liveLogStore: LiveLogStore;
  let balanceStore: SotanoBalanceStore;
  let casinoStatsStore: CasinoSessionStatsStore;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sotano-eco-test-'));
    repository = new LocalRepository({
      configFilePath: path.join(tempDir, 'state.json'),
      secretStore: new InMemorySecretStore(),
    });
    await repository.init();
    await repository.upsertAccount(makeAccount());
    liveLogStore = new LiveLogStore();
    balanceStore = new SotanoBalanceStore();
    casinoStatsStore = new CasinoSessionStatsStore();
  });

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  function buildContext(params: {
    command: BotCommand;
    responses?: Array<BotMessage | null>;
    onScheduleChain?: (accountId: string, targetCommandId: string, delaySec: number) => void;
  }): { context: CommandContext; sent: string[] } {
    const sent: string[] = [];
    const queue = [...(params.responses ?? [])];

    const context = createCommandContext({
      account: repository.currentState.accounts[0] ?? makeAccount(),
      command: params.command,
      repository,
      liveLogStore,
      sotanoBalanceStore: balanceStore,
      casinoStatsStore,
      interactionHelper: new InteractionHelper(),
      autoRepairManager: new DefaultAutoRepairManager(),
      missionManager: new DefaultMissionManager(),
      sendMessage: async (content) => {
        sent.push(content);
        return null;
      },
      waitForNekotinaResponse: async () => queue.shift() ?? null,
      onScheduleChain: params.onScheduleChain,
    });

    return { context, sent };
  }

  it('registers all 5 Sótano economy modules with distinct IDs from Nekotina', () => {
    const registry = createDefaultCommandRegistry();
    expect(registry.resolve('work').id).toBe('work'); // Nekotina !w
    expect(registry.resolve('sotano-work').id).toBe('sotano-work'); // SótanoBotAPP *work
    expect(registry.resolve('sotano-daily').id).toBe('sotano-daily');
    expect(registry.resolve('sotano-cofre').id).toBe('sotano-cofre');
    expect(registry.resolve('sotano-dep').id).toBe('sotano-dep');
    expect(registry.resolve('sotano-bal').id).toBe('sotano-bal');
  });

  it('1) *work parses exact SótanoBotAPP format, increments sessionEarned, and chains auto-deposit', async () => {
    await repository.updateState((s) => ({
      ...s,
      sotanoEconomy: { autoDepositEnabled: true, keepWalletReserve: 0 },
    }));

    const mod = new SotanoWorkCommandModule();
    const chained: string[] = [];
    const { context, sent } = buildContext({
      command: mod.defaultCommand(),
      responses: [
        {
          id: 'eco-w1',
          channelId: 'chan-sotano-eco',
          content: '¡Bien hecho! trabajaste en EL SÓTANO y ganaste 5,000 Sotcoins.',
        },
      ],
      onScheduleChain: (_acc, target) => chained.push(target),
    });

    const res = await mod.execute(context);
    expect(res.status).toBe('ok');
    expect(res.metadata?.earned).toBe(5000);
    expect(res.chainedCommandId).toBe('sotano-dep');
    expect(sent).toEqual(['*work']);
    expect(chained).toEqual(['sotano-dep']);
    expect(balanceStore.getBalance('acc-eco').sessionEarned).toBe(5000);
  });

  it('2) *daily parses exact SótanoBotAPP format (24h default) and detects cooldown', async () => {
    await repository.updateState((s) => ({
      ...s,
      sotanoEconomy: { autoDepositEnabled: true, keepWalletReserve: 0 },
    }));

    const mod = new SotanoDailyCommandModule();
    expect(mod.defaultIntervalSec).toBe(86400);

    const { context, sent } = buildContext({
      command: mod.defaultCommand(),
      responses: [
        {
          id: 'eco-d1',
          channelId: 'chan-sotano-eco',
          content: '¡Genial! reclamaste tu recompensa diaria de 35,000 Sotcoins.',
        },
      ],
    });

    const res = await mod.execute(context);
    expect(res.status).toBe('ok');
    expect(res.metadata?.earned).toBe(35000);
    expect(res.chainedCommandId).toBe('sotano-dep');
    expect(sent).toEqual(['*daily']);
    expect(balanceStore.getBalance('acc-eco').sessionEarned).toBe(35000);

    // Cooldown response
    const cdRun = buildContext({
      command: mod.defaultCommand(),
      responses: [
        {
          id: 'eco-d-cd',
          channelId: 'chan-sotano-eco',
          content: 'Espera 4h 15m para volver a reclamar tu recompensa diaria.',
        },
      ],
    });
    const cdRes = await mod.execute(cdRun.context);
    expect(cdRes.status).toBe('cooldown');
    expect(cdRes.cooldownRemainingSec).toBe(4 * 3600 + 15 * 60);
  });

  it('3) *cofre parses exact SótanoBotAPP format and accumulates sessionEarned', async () => {
    const mod = new SotanoCofreCommandModule();
    const { context, sent } = buildContext({
      command: mod.defaultCommand(),
      responses: [
        {
          id: 'eco-c1',
          channelId: 'chan-sotano-eco',
          content: 'Jugador abrió un Cofre Misterioso y encontró 4,291 Sotcoins.',
        },
      ],
    });

    const res = await mod.execute(context);
    expect(res.status).toBe('ok');
    expect(res.metadata?.earned).toBe(4291);
    expect(sent).toEqual(['*cofre']);
    expect(balanceStore.getBalance('acc-eco').sessionEarned).toBe(4291);
  });

  it('4) *dep all parses exact deposit response and respects keepWalletReserve when casino is active', async () => {
    const depMod = new SotanoDepCommandModule();

    // Case A: keepWalletReserve = 0 -> sends `*dep all`
    balanceStore.updateBalance('acc-eco', { wallet: 44712, bank: 100000, total: 144712 });
    const runAll = buildContext({
      command: depMod.defaultCommand(),
      responses: [
        {
          id: 'eco-dep1',
          channelId: 'chan-sotano-eco',
          content: 'Guardaste 44,712 Sotcoins en el banco.',
        },
      ],
    });

    const resAll = await depMod.execute(runAll.context);
    expect(resAll.status).toBe('ok');
    expect(runAll.sent).toEqual(['*dep all']);
    expect(resAll.metadata?.deposited).toBe(44712);
    expect(balanceStore.getBalance('acc-eco').wallet).toBe(0);
    expect(balanceStore.getBalance('acc-eco').bank).toBe(144712);

    // Case B: keepWalletReserve = 50,000 and casino (spaceman) is enabled -> sends `*dep <surplus>`
    const spacemanCmd = new SpacemanCommandModule().defaultCommand();
    spacemanCmd.enabled = true;
    await repository.updateState((s) => ({
      ...s,
      commands: [spacemanCmd],
      sotanoEconomy: {
        autoDepositEnabled: true,
        keepWalletReserve: 50000,
      },
    }));

    balanceStore.updateBalance('acc-eco', { wallet: 120000, bank: 200000, total: 320000 });
    const runReserve = buildContext({
      command: depMod.defaultCommand(),
      responses: [
        {
          id: 'eco-dep2',
          channelId: 'chan-sotano-eco',
          content: 'Guardaste 70,000 Sotcoins en el banco.',
        },
      ],
    });

    const resReserve = await depMod.execute(runReserve.context);
    expect(resReserve.status).toBe('ok');
    expect(runReserve.sent).toEqual(['*dep 70000']);
    expect(balanceStore.getBalance('acc-eco').wallet).toBe(50000);
    expect(balanceStore.getBalance('acc-eco').bank).toBe(270000);

    // Case C: wallet <= keepWalletReserve -> skips deposit without emptying wallet
    const runSkip = buildContext({ command: depMod.defaultCommand() });
    const resSkip = await depMod.execute(runSkip.context);
    expect(resSkip.status).toBe('skipped');
    expect(runSkip.sent).toHaveLength(0);
  });

  it('5) *bal parses Cartera/Banco/Total from embeds and triggers casino stopLossLimit automatically', async () => {
    const balMod = new SotanoBalCommandModule();

    const parsedDirect = parseSotanoBalance('Cartera 452,000\nBanco 557,276\nTotal 1,009,276');
    expect(parsedDirect).toEqual({ wallet: 452000, bank: 557276, total: 1009276 });

    const { context, sent } = buildContext({
      command: balMod.defaultCommand(),
      responses: [
        {
          id: 'eco-bal1',
          channelId: 'chan-sotano-eco',
          content: '',
          embeds: [
            {
              title: 'Balance de EL SÓTANO',
              fields: [
                { name: 'Cartera', value: '452,000 Sotcoins' },
                { name: 'Banco', value: '557,276 Sotcoins' },
                { name: 'Total', value: '1,009,276 Sotcoins' },
              ],
            },
          ],
        },
      ],
    });

    const balRes = await balMod.execute(context);
    expect(balRes.status).toBe('ok');
    expect(sent).toEqual(['*bal']);
    expect(balanceStore.getBalance('acc-eco')).toMatchObject({
      wallet: 452000,
      bank: 557276,
      total: 1009276,
    });

    // Configure stopLossLimit above current balance (or after balance drops below limit) -> blocks casino!
    await repository.updateState((s) => ({
      ...s,
      casino: {
        ...s.casino,
        betAmount: 500,
        stopLossLimit: 1_050_000,
        cooldownBetweenGamesSec: 0,
      },
    }));

    const spacemanMod = new SpacemanCommandModule({ roundTimeoutMs: 1000 });
    const casinoRun = buildContext({ command: spacemanMod.defaultCommand() });
    const casinoRes = await spacemanMod.execute(casinoRun.context);

    expect(casinoRes.status).toBe('skipped');
    expect(casinoRes.message).toContain('Stop-loss');
    expect(casinoRun.sent).toHaveLength(0);
  });
});
