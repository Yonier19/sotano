import './db/env.js';
import path from 'node:path';
import { MinigameDictionaryStore } from './commands/minigames/minigame-answers.js';
import { createDefaultCommandRegistry } from './core/commandRegistry.js';
import { LiveLogStore } from './data/liveLogStore.js';
import { LocalRepository } from './data/localRepository.js';
import { PresetStore } from './data/presetStore.js';
import { ScheduleStateStore } from './data/scheduleStateStore.js';
import { FileSecureStorage, InMemorySecretStore } from './data/secureStorage.js';
import { UserAuthStore } from './data/userAuthStore.js';
import {
  MongoPersistenceService,
  connectDatabase,
  disconnectDatabase,
} from './db/index.js';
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
  // 1. Validate & await MongoDB Atlas connection BEFORE initializing stores, DiscordAccountEngine, or HTTP server.
  // Throws an explicit fatal error if MONGODB_URI is missing unless ALLOW_LOCAL_DB=true is explicitly set.
  const allowLocalFallback = process.env.ALLOW_LOCAL_DB === 'true';
  const mongoConnection = await connectDatabase({
    required: !allowLocalFallback,
  });

  const useMongoOnly = Boolean(mongoConnection);

  const secretStore = useMongoOnly
    ? new InMemorySecretStore()
    : new FileSecureStorage({
        filePath: path.join(DATA_DIR, 'secrets.enc'),
        keyFilePath: path.join(DATA_DIR, 'master.key'),
      });

  const repository = new LocalRepository({
    configFilePath: path.join(DATA_DIR, 'state.json'),
    secretStore,
    disableDiskPersistence: useMongoOnly,
  });

  await repository.init();

  const commandRegistry = createDefaultCommandRegistry();

  // Merge any missing built-in commands without overwriting existing user config
  await repository.mergeDefaultCommands(commandRegistry.createDefaultCommands());

  const userAuthStore = new UserAuthStore({
    filePath: path.join(DATA_DIR, 'users.json'),
    secretStore,
    disableDiskPersistence: useMongoOnly,
  });
  await userAuthStore.init();

  const presetStore = new PresetStore({
    filePath: path.join(DATA_DIR, 'presets.json'),
    disableDiskPersistence: useMongoOnly,
  });
  await presetStore.init();

  const liveLogStore = new LiveLogStore();
  const scheduleStateStore = new ScheduleStateStore(
    useMongoOnly ? {} : { filePath: path.join(DATA_DIR, 'schedule-state.json') },
  );
  const diagnosticEngine = new DiagnosticEngine();
  const minigameDictionaryStore = new MinigameDictionaryStore({
    disableDiskPersistence: useMongoOnly,
  });

  // 2. Hydrate Users, AccountProfiles, Presets, MinigameEntries, and schedules directly from MongoDB Atlas
  // BEFORE creating DiscordAccountEngine or starting the HTTP server.
  const mongoPersistence = new MongoPersistenceService({
    enabled: useMongoOnly,
  });

  if (mongoPersistence.isActive()) {
    const hydrated = await mongoPersistence.hydrateAll({
      repository,
      userAuthStore,
      presetStore,
      minigameDictionaryStore,
      scheduleStateStore,
      commandRegistry,
    });
    console.log(
      `[farmea-db] Hidratación desde MongoDB Atlas (${mongoConnection?.connection.name || 'farmea'}): ${hydrated.usersLoaded} usuario(s), ${hydrated.activeAccountsLoaded} cuenta(s) activa(s), ${hydrated.presetsLoaded} preset(s), ${hydrated.minigamesLoaded} minijuego(s), ${hydrated.schedulesRestored} temporizador(es).`,
    );
  }

  const engineManager = new EngineManager({
    repository,
    liveLogStore,
    scheduleStateStore,
    commandRegistry,
    diagnosticEngine,
    minigameDictionaryStore,
    mongoPersistence,
  });
  engineManager.registerProcessShutdownHooks();

  const app = await createServer({
    repository,
    liveLogStore,
    scheduleStateStore,
    commandRegistry,
    diagnosticEngine,
    engineManager,
    userAuthStore,
    presetStore,
    minigameDictionaryStore,
    mongoPersistence,
  });

  const handleDbShutdown = async () => {
    try {
      await mongoPersistence.flush();
      await disconnectDatabase();
    } catch {
      // Best-effort clean disconnect on process termination
    }
  };
  process.once('SIGINT', () => void handleDbShutdown());
  process.once('SIGTERM', () => void handleDbShutdown());

  await app.listen({ port: PORT, host: HOST });

  liveLogStore.append({
    level: 'info',
    source: 'system',
    message: `Farmea backend iniciado en http://${HOST}:${PORT}${
      mongoPersistence.isActive() ? ' (MongoDB Atlas conectado)' : ' (modo local)'
    }`,
  });

  console.log(`[farmea-backend] Listening on http://${HOST}:${PORT} (Health: /health | WS: /ws)`);

  // 3. Auto-start all persisted active accounts (`isActive: true`) 24/7 without requiring any browser client
  const autoStart = await engineManager.autoStartIfPersistedActive();
  if (autoStart.started) {
    console.log(
      `[farmea-backend] Auto-started 24/7 headless engine for ${autoStart.activeAccounts} active account(s).`,
    );
  }
}

main().catch((err) => {
  console.error('[farmea-backend] Fatal startup error:', err instanceof Error ? err.message : err);
  process.exit(1);
});
