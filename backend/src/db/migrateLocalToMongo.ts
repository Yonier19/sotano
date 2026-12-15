import './env.js';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import mongoose from 'mongoose';
import {
  INITIAL_MINIGAME_SEED,
  MINIGAME_TYPES,
  MinigameDictionaryStore,
  type MinigameType,
} from '../commands/minigames/minigame-answers.js';
import { LocalRepository } from '../data/localRepository.js';
import { PresetStore } from '../data/presetStore.js';
import { ScheduleStateStore } from '../data/scheduleStateStore.js';
import { FileSecureStorage } from '../data/secureStorage.js';
import { UserAuthStore } from '../data/userAuthStore.js';
import { AccountProfileModel, MinigameEntryModel, PresetModel, UserModel } from '../models/index.js';
import { decryptToken, isEncryptedTokenPayload } from './crypto.js';
import { connectDatabase, disconnectDatabase } from './database.js';
import { MongoPersistenceService } from './mongoPersistenceService.js';

async function migrateLocalDataToMongo(): Promise<void> {
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  const dataDir = process.env.DATA_DIR
    ? path.resolve(process.env.DATA_DIR)
    : path.resolve(currentDir, '..', '..', 'data');

  console.log(`=== Farmea: Migración segura de datos locales (${dataDir}) -> MongoDB Atlas ===`);

  await connectDatabase({ required: true });
  const dbName = mongoose.connection.name || 'farmea';
  console.log(`✅ Conectado a MongoDB Atlas (BD: ${dbName})`);

  try {
    const secretStore = new FileSecureStorage({
      filePath: path.join(dataDir, 'secrets.enc'),
      keyFilePath: path.join(dataDir, 'master.key'),
    });

    const repository = new LocalRepository({
      configFilePath: path.join(dataDir, 'state.json'),
      secretStore,
    });
    const localState = await repository.init();

    const userAuthStore = new UserAuthStore({
      filePath: path.join(dataDir, 'users.json'),
      secretStore,
    });
    await userAuthStore.init();

    const presetStore = new PresetStore({
      filePath: path.join(dataDir, 'presets.json'),
    });
    await presetStore.init();

    const scheduleStateStore = new ScheduleStateStore({
      filePath: path.join(dataDir, 'schedule-state.json'),
    });

    const minigameStore = new MinigameDictionaryStore({
      filePath: path.join(dataDir, 'minigames-db.json'),
    });

    const mongoPersistence = new MongoPersistenceService({ enabled: true });

    // 1. Migrate Users + AccountProfiles + Encrypted Discord Tokens + Schedules
    const localUsers = userAuthStore.getAllUserRecords();
    if (localUsers.length === 0) {
      console.warn('⚠️ No se encontraron usuarios en backend/data/users.json.');
    } else {
      // Pick the primary admin user (or first user) to merge newer `state.json` edits if applicable
      const primaryUser =
        localUsers.find((u) => u.role === 'admin') ?? localUsers[0]!;
      const localStateUpdatedAt = Date.parse(localState.updatedAt || '');
      const primaryStateUpdatedAt = Date.parse(primaryUser.state.updatedAt || '');

      for (const userRecord of localUsers) {
        let effectiveRecord = userRecord;
        if (
          userRecord.id === primaryUser.id &&
          localState.accounts.length > 0 &&
          (Number.isNaN(primaryStateUpdatedAt) ||
            (!Number.isNaN(localStateUpdatedAt) && localStateUpdatedAt >= primaryStateUpdatedAt) ||
            userRecord.state.accounts.length === 0)
        ) {
          effectiveRecord = {
            ...userRecord,
            state: localState,
          };
        }

        await mongoPersistence.persistUserAndAccounts(
          effectiveRecord,
          secretStore,
          scheduleStateStore,
          (uid, accId) => userAuthStore.getUserAccountToken(uid, accId),
        );
        console.log(
          `✅ Usuario "${effectiveRecord.username}" (${effectiveRecord.role}) y ${effectiveRecord.state.accounts.length} cuenta(s) sincronizados en Atlas.`,
        );
      }
    }

    // 2. Migrate Presets (secret-free)
    const localPresets = presetStore.listPresets();
    for (const preset of localPresets) {
      await mongoPersistence.persistPreset(preset);
    }
    if (localPresets.length > 0) {
      console.log(`✅ ${localPresets.length} preset(s) sincronizados en Atlas.`);
    }

    // 3. Migrate all local minigames-db.json entries + official 25-entry seed (no duplicates)
    const localDict = minigameStore.getAll();
    const allMinigameEntries: Array<{ category: MinigameType; question: string; answer: string }> =
      [];
    for (const category of MINIGAME_TYPES) {
      for (const [question, answer] of Object.entries(localDict[category] ?? {})) {
        if (question.trim() && answer.trim()) {
          allMinigameEntries.push({ category, question: question.trim(), answer: answer.trim() });
        }
      }
    }
    for (const seed of INITIAL_MINIGAME_SEED) {
      allMinigameEntries.push({
        category: seed.category,
        question: seed.question,
        answer: seed.answer,
      });
    }

    const upsertedMinigames = await mongoPersistence.bulkPersistMinigameEntries(
      allMinigameEntries,
      'manual',
    );
    console.log(`✅ ${upsertedMinigames} entrada(s) de minijuegos/trivia sincronizadas en Atlas.`);

    await mongoPersistence.flush();

    // 4. Verify directly from MongoDB Atlas (never printing raw tokens or hashes)
    const [usersInDb, accountsInDb, presetsInDb, minigamesInDb] = await Promise.all([
      UserModel.find({}).lean().exec(),
      AccountProfileModel.find({}).lean().exec(),
      PresetModel.countDocuments({}),
      MinigameEntryModel.countDocuments({}),
    ]);

    let verifiedTokens = 0;
    for (const acc of accountsInDb) {
      if (acc.encryptedToken && isEncryptedTokenPayload(acc.encryptedToken)) {
        const decrypted = decryptToken(acc.encryptedToken);
        if (decrypted.length > 0) {
          verifiedTokens += 1;
        }
      }
    }

    console.log('\n=== Resumen verificado en MongoDB Atlas ===');
    console.log(`- Base de datos: ${dbName}`);
    console.log(`- Usuarios en Atlas: ${usersInDb.length} (${usersInDb.map((u) => `${u.username}:${u.role}`).join(', ')})`);
    console.log(
      `- Cuentas Discord en Atlas: ${accountsInDb.length} (tokens cifrados verificados con ENCRYPTION_KEY: ${verifiedTokens}/${accountsInDb.length})`,
    );
    console.log(`- Presets en Atlas: ${presetsInDb}`);
    console.log(`- Minijuegos/Trivia en Atlas: ${minigamesInDb}`);
    console.log('✅ Migración completada con éxito (ningún secreto expuesto en Git).');
  } finally {
    await disconnectDatabase();
  }
}

migrateLocalDataToMongo().catch((err) => {
  console.error('❌ Error durante la migración:', err instanceof Error ? err.message : err);
  process.exit(1);
});
