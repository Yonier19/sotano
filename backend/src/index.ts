import path from 'node:path';
import { createDefaultCommandRegistry } from './core/commandRegistry.js';
import { LiveLogStore } from './data/liveLogStore.js';
import { LocalRepository } from './data/localRepository.js';
import { ScheduleStateStore } from './data/scheduleStateStore.js';
import { FileSecureStorage } from './data/secureStorage.js';
import { DiagnosticEngine } from './diagnostic/diagnosticEngine.js';
import { EngineManager } from './network/engineManager.js';
import { createServer } from './server.js';

const PORT = Number(process.env.PORT ?? 3001);
const HOST =
  process.env.HOST ??
  (process.env.RENDER || process.env.NODE_ENV === 'production' ? '0.0.0.0' : '127.0.0.1');
const DATA_DIR = process.env.DATA_DIR
  ? path.resolve(process.env.DATA_DIR)
  : path.resolve(process.cwd(), 'data');

async function main(): Promise<void> {
  const secretStore = new FileSecureStorage({
    filePath: path.join(DATA_DIR, 'secrets.enc'),
    keyFilePath: path.join(DATA_DIR, 'master.key'),
  });

  const repository = new LocalRepository({
    configFilePath: path.join(DATA_DIR, 'state.json'),
    secretStore,
  });

  await repository.init();

  const commandRegistry = createDefaultCommandRegistry();

  // Merge any missing built-in commands without overwriting existing user config
  await repository.mergeDefaultCommands(commandRegistry.createDefaultCommands());

  const liveLogStore = new LiveLogStore();
  const scheduleStateStore = new ScheduleStateStore({
    filePath: path.join(DATA_DIR, 'schedule-state.json'),
  });
  const diagnosticEngine = new DiagnosticEngine();

  const engineManager = new EngineManager({
    repository,
    liveLogStore,
    scheduleStateStore,
    commandRegistry,
    diagnosticEngine,
  });
  engineManager.registerProcessShutdownHooks();

  const app = await createServer({
    repository,
    liveLogStore,
    scheduleStateStore,
    commandRegistry,
    diagnosticEngine,
    engineManager,
  });

  await app.listen({ port: PORT, host: HOST });

  liveLogStore.append({
    level: 'info',
    source: 'system',
    message: `Farmea backend iniciado en http://${HOST}:${PORT}`,
  });

  console.log(`[farmea-backend] Listening on http://${HOST}:${PORT} (Health: /health | WS: /ws)`);

  // Auto-start persisted active accounts 24/7 without requiring any browser client
  const autoStart = await engineManager.autoStartIfPersistedActive();
  if (autoStart.started) {
    console.log(
      `[farmea-backend] Auto-started 24/7 headless engine for ${autoStart.activeAccounts} active account(s).`,
    );
  }
}

main().catch((err) => {
  console.error('[farmea-backend] Fatal startup error:', err);
  process.exit(1);
});
