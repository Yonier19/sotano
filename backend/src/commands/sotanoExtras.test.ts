import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createCommandContext } from '../core/commandContext.js';
import { createDefaultCommandRegistry } from '../core/commandRegistry.js';
import { InteractionHelper, type BotMessage } from '../core/interactionHelper.js';
import { DefaultAutoRepairManager, DefaultMissionManager } from '../core/managers.js';
import { LiveLogStore } from '../data/liveLogStore.js';
import { LocalRepository } from '../data/localRepository.js';
import type { AccountProfile, BotCommand } from '../data/models.js';
import { ScheduleStateStore } from '../data/scheduleStateStore.js';
import { InMemorySecretStore } from '../data/secureStorage.js';
import { DiagnosticEngine } from '../diagnostic/diagnosticEngine.js';
import { createServer } from '../server.js';
import {
  validateJuegoSoloCommandText,
  validateJuegoToggleCommandText,
} from './sotano-admin/sotanoAdminCommands.js';
import {
  SotanoPuertasCommandModule,
  validateCarreraCommandText,
  validatePrizeCommandText,
} from './sotano-events/sotanoEventsCommands.js';
import { validateBuyCommandText } from './sotano-shop/sotanoShopCommands.js';

function makeAccount(overrides: Partial<AccountProfile> = {}): AccountProfile {
  return {
    id: 'acc-extra',
    alias: 'Admin Cuenta',
    channelId: 'chan-extra-1',
    enabled: true,
    isDonor: false,
    pausedByCaptcha: false,
    commandOverrides: {},
    customCommands: [],
    ...overrides,
  };
}

describe('SótanoBotAPP Tienda, Admin Casino & Eventos + run-now API', () => {
  let tempDir: string;
  let repository: LocalRepository;
  let liveLogStore: LiveLogStore;
  let scheduleStateStore: ScheduleStateStore;
  let diagnosticEngine: DiagnosticEngine;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sotano-extras-test-'));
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
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it('registers all 8 default commands with enabled: false and merges missing defaults without overwriting user config', async () => {
    const registry = createDefaultCommandRegistry();
    const defaults = registry.createDefaultCommands();
    const byId = new Map(defaults.map((c) => [c.id, c]));

    const expected: Array<{
      id: string;
      commandText: string;
      category: string;
      intervalSec: number;
    }> = [
      { id: 'sotano-shop', commandText: '*shop', category: 'sotano-shop', intervalSec: 3600 },
      { id: 'sotano-buy', commandText: '*buy', category: 'sotano-shop', intervalSec: 3600 },
      {
        id: 'sotano-juego-solo',
        commandText: '*juego solo spaceman',
        category: 'sotano-admin',
        intervalSec: 86400,
      },
      {
        id: 'sotano-juego-toggle',
        commandText: '*juego todos on',
        category: 'sotano-admin',
        intervalSec: 86400,
      },
      { id: 'sotano-carrera', commandText: '*carrera', category: 'sotano-events', intervalSec: 1800 },
      {
        id: 'sotano-carrera-premio',
        commandText: '*carrerapremio 25000',
        category: 'sotano-events',
        intervalSec: 3600,
      },
      { id: 'sotano-puertas', commandText: '*puertas', category: 'sotano-events', intervalSec: 1800 },
      {
        id: 'sotano-supervivencia',
        commandText: '*supervivencia 50000',
        category: 'sotano-events',
        intervalSec: 3600,
      },
    ];

    for (const spec of expected) {
      const cmd = byId.get(spec.id);
      expect(cmd).toBeDefined();
      expect(cmd?.enabled).toBe(false);
      expect(cmd?.commandText).toBe(spec.commandText);
      expect(cmd?.category).toBe(spec.category);
      expect(cmd?.intervalSec).toBe(spec.intervalSec);
    }

    // Existing installation with customized sotano-shop must NOT be overwritten on merge
    const customShop: BotCommand = {
      ...byId.get('sotano-shop')!,
      enabled: true,
      intervalSec: 900,
    };
    await repository.updateState((s) => ({ ...s, commands: [customShop] }));

    const merged = await repository.mergeDefaultCommands(defaults);
    expect(merged.addedIds).toContain('sotano-buy');
    expect(merged.addedIds).toContain('sotano-puertas');
    expect(merged.addedIds).not.toContain('sotano-shop');

    const persistedShop = repository.currentState.commands.find((c) => c.id === 'sotano-shop');
    expect(persistedShop?.enabled).toBe(true);
    expect(persistedShop?.intervalSec).toBe(900);
  });

  it('validates required/optional arguments and rejects unresolved placeholders', () => {
    // *buy
    expect(validateBuyCommandText('*buy').valid).toBe(false);
    expect(validateBuyCommandText('*buy <nombre>').valid).toBe(false);
    expect(validateBuyCommandText('*buy vip').valid).toBe(true);

    // *juego solo & *juego toggle
    expect(validateJuegoSoloCommandText('*juego solo').valid).toBe(false);
    expect(validateJuegoSoloCommandText('*juego solo <nombre>').valid).toBe(false);
    expect(validateJuegoSoloCommandText('*juego solo spaceman').valid).toBe(true);

    expect(validateJuegoToggleCommandText('*juego <nombre|todos> <on|off>').valid).toBe(false);
    expect(validateJuegoToggleCommandText('*juego todos maybe').valid).toBe(false);
    expect(validateJuegoToggleCommandText('*juego todos off').valid).toBe(true);
    expect(validateJuegoToggleCommandText('*juego ruleta on').valid).toBe(true);

    // *carrera with and without [min] [max]
    expect(validateCarreraCommandText('*carrera').valid).toBe(true);
    expect(validateCarreraCommandText('*carrera 100 5000').valid).toBe(true);
    expect(validateCarreraCommandText('*carrera 5000 100').valid).toBe(false);
    expect(validateCarreraCommandText('*carrera 100').valid).toBe(false);
    expect(validateCarreraCommandText('*carrera [min] [max]').valid).toBe(false);

    // *carrerapremio & *supervivencia
    expect(validatePrizeCommandText('*carrerapremio', '*carrerapremio').valid).toBe(false);
    expect(validatePrizeCommandText('*carrerapremio <premio>', '*carrerapremio').valid).toBe(false);
    expect(validatePrizeCommandText('*carrerapremio 25000', '*carrerapremio').valid).toBe(true);
    expect(validatePrizeCommandText('*supervivencia <premio>', '*supervivencia').valid).toBe(false);
    expect(validatePrizeCommandText('*supervivencia 50000', '*supervivencia').valid).toBe(true);
  });

  it('logs unrecognized interactive buttons from *puertas into DiagnosticEngine (Terminal 3)', async () => {
    const puertasMod = new SotanoPuertasCommandModule();
    const responseMsg: BotMessage = {
      id: 'puertas-1',
      channelId: 'chan-extra-1',
      content: 'Elige una de las 20 puertas:',
      components: [
        {
          type: 1,
          components: [
            { type: 2, style: 1, label: 'Puerta 1', custom_id: 'sotano:door:1', disabled: false },
            { type: 2, style: 1, label: 'Puerta 2', custom_id: 'sotano:door:2', disabled: false },
          ],
        },
      ],
    };

    const ctx = createCommandContext({
      account: makeAccount(),
      command: puertasMod.defaultCommand(),
      repository,
      liveLogStore,
      diagnosticEngine,
      interactionHelper: new InteractionHelper(),
      autoRepairManager: new DefaultAutoRepairManager(),
      missionManager: new DefaultMissionManager(),
      sendMessage: async () => null,
      waitForNekotinaResponse: async () => responseMsg,
    });

    const res = await puertasMod.execute(ctx);
    expect(res.status).toBe('ok');
    expect(diagnosticEngine.size).toBe(1);
    const t3 = diagnosticEngine.generateTerminal3Report();
    expect(t3).toContain('sotano-events:puertas');
    expect(t3).toContain('sotano:door:1');
  });

  it('executes commands via POST /api/accounts/:accountId/commands/:commandId/run-now in dry-run mode', async () => {
    const registry = createDefaultCommandRegistry();
    await repository.mergeDefaultCommands(registry.createDefaultCommands());
    await repository.updateState((s) => ({
      ...s,
      dryRun: true,
      accounts: [makeAccount({ id: 'acc-run' })],
    }));

    const app = await createServer({
      repository,
      liveLogStore,
      scheduleStateStore,
      commandRegistry: registry,
      diagnosticEngine,
      serveFrontendStatic: false,
    });

    try {
      const regRes = await app.inject({
        method: 'POST',
        url: '/api/auth/register',
        payload: { username: 'test_admin', password: 'password123' },
      });
      const authHeaders = {
        Authorization: `Bearer ${(regRes.json() as { token: string }).token}`,
      };

      // Valid *carrera with [min] [max] override
      const okCarrera = await app.inject({
        method: 'POST',
        url: '/api/accounts/acc-run/commands/sotano-carrera/run-now',
        headers: authHeaders,
        payload: { commandTextOverride: '*carrera 200 1500' },
      });
      expect(okCarrera.statusCode).toBe(200);
      const carreraBody = okCarrera.json() as { ok: boolean; result: { status: string; metadata?: { min?: number; max?: number } } };
      expect(carreraBody.ok).toBe(true);
      expect(carreraBody.result.status).toBe('ok');
      expect(carreraBody.result.metadata).toEqual({ min: 200, max: 1500 });

      // Valid *buy with product name override
      const okBuy = await app.inject({
        method: 'POST',
        url: '/api/accounts/acc-run/commands/sotano-buy/run-now',
        headers: authHeaders,
        payload: { commandTextOverride: '*buy membresia' },
      });
      expect(okBuy.statusCode).toBe(200);
      expect((okBuy.json() as { ok: boolean }).ok).toBe(true);

      // Invalid *buy without product name is rejected cleanly (HTTP 400, status skipped)
      const badBuy = await app.inject({
        method: 'POST',
        url: '/api/accounts/acc-run/commands/sotano-buy/run-now',
        headers: authHeaders,
        payload: {},
      });
      expect(badBuy.statusCode).toBe(400);
      expect((badBuy.json() as { ok: boolean; result: { status: string } }).result.status).toBe(
        'skipped',
      );
    } finally {
      await app.close();
    }
  });
});
