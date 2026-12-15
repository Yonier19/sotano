import './env.js';
import crypto from 'node:crypto';
import mongoose from 'mongoose';
import { normalizeMinigameKey } from '../commands/minigames/minigame-answers.js';
import { hashPassword, isBcryptHash, verifyPassword } from '../data/userAuthStore.js';
import { AccountProfileModel, MinigameEntryModel, UserModel } from '../models/index.js';
import { decryptToken, encryptToken } from './crypto.js';
import { connectDatabase, disconnectDatabase } from './database.js';

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new Error(`VERIFICATION FAILED: ${message}`);
  }
}

async function runVerification(): Promise<void> {
  const runId = crypto.randomBytes(5).toString('hex');
  const testUserId = `verify-usr-${runId}`;
  const testUsername = `verify_${runId}`;
  const testEmail = `verify_${runId}@farmea.test`;
  const testAccountId = `verify-acc-${runId}`;
  const testQuestion = `¿Cuál es la prueba diagnóstica de Farmea ${runId}?`;
  const testNormalizedQuestion = normalizeMinigameKey('trivia', testQuestion);

  console.log('=== Farmea MongoDB Atlas Persistence Diagnostic (db:verify) ===');

  const conn = await connectDatabase({ required: true });
  assert(conn && mongoose.connection.readyState === 1, 'Mongoose no alcanzó readyState === 1');

  const dbName = mongoose.connection.name;
  const host = mongoose.connection.host;
  console.log(`✅ Conexión activa verificada -> host="${host}", dbName="${dbName}"`);
  assert(dbName === 'farmea', `Se esperaba BD "farmea", pero se conectó a "${dbName}"`);

  try {
    // 1. User CRUD + bcrypt password hash + direct Atlas read + password update via .save()
    const initialPassword = `Pass_${runId}_A!`;
    const updatedPassword = `Pass_${runId}_B!`;
    const initialHash = hashPassword(initialPassword);
    assert(isBcryptHash(initialHash), 'hashPassword debe generar un hash bcrypt válido ($2a$/$2b$)');

    const createdUser = await UserModel.create({
      userId: testUserId,
      username: testUsername,
      usernameLower: testUsername.toLowerCase(),
      email: testEmail,
      passwordHash: initialHash,
      role: 'user',
      appState: {
        version: 1,
        dryRun: true,
        serviceAutoStart: false,
        settings: { sotanoBotId: 'verify-bot-1' },
      },
    });
    assert(createdUser._id, 'UserModel.create no devolvió _id');

    // Read fresh from Atlas (no RAM cache)
    const readUser = await UserModel.findOne({ userId: testUserId }).exec();
    assert(readUser !== null, 'No se pudo leer el User recién creado en MongoDB Atlas');
    assert(
      verifyPassword(initialPassword, readUser.passwordHash),
      'La contraseña bcrypt guardada en Atlas no verificó correctamente',
    );

    // Update password via .save()
    readUser.passwordHash = hashPassword(updatedPassword);
    readUser.lastActivityAt = new Date();
    await readUser.save();

    const reloadedUser = await UserModel.findOne({ userId: testUserId }).lean().exec();
    assert(reloadedUser !== null, 'No se pudo releer el User tras actualizar contraseña');
    assert(
      verifyPassword(updatedPassword, reloadedUser.passwordHash),
      'La contraseña actualizada con .save() no persistió en Atlas',
    );
    assert(
      !verifyPassword(initialPassword, reloadedUser.passwordHash),
      'La contraseña anterior no debe seguir siendo válida tras el cambio',
    );
    console.log('✅ User (create, bcrypt hash, read, password .save() update) verificado en Atlas.');

    // 2. AccountProfile / Config CRUD + AES-256-GCM token encryption + validated update
    const fakeToken = `VERIFY_TOKEN_${runId}_SECRET`;
    const encryptedToken = encryptToken(fakeToken);
    assert(encryptedToken !== fakeToken, 'El token debe cifrarse antes de persistir');

    const savedAccount = await AccountProfileModel.findOneAndUpdate(
      { accountId: testAccountId },
      {
        $set: {
          userId: createdUser._id,
          ownerUserId: testUserId,
          accountId: testAccountId,
          name: `Cuenta Diag ${runId}`,
          encryptedToken,
          channelId: '123456789012345678',
          isActive: false,
          enabled: false,
          pausedByCaptcha: false,
          isDonor: false,
          nekotinaEnabled: true,
          sotanoEnabled: true,
          commandOverrides: { 'sotano-trivia': { enabled: true, intervalSec: 180 } },
          customCommands: [],
          commands: [
            {
              commandId: 'sotano-trivia',
              name: 'Trivia',
              commandText: '*trivia',
              intervalSec: 180,
              botTarget: 'Sotano',
              enabled: true,
              autoConfirmButton: false,
              buttonKeywords: [],
              buttonCustomIds: [],
              chainAfterId: null,
              chainDelayMinSec: 0,
              chainDelayMaxSec: 0,
              lastExecutedAt: null,
              nextRunAt: null,
              successCount: 0,
              failureCount: 0,
              buttonsConfirmedCount: 0,
              lastStatus: null,
              lastReason: null,
            },
          ],
        },
      },
      { upsert: true, returnDocument: 'after', runValidators: true },
    ).exec();
    assert(savedAccount !== null, 'AccountProfileModel.findOneAndUpdate devolvió null');

    // Update channelId & intervalSec directly in Atlas
    await AccountProfileModel.findOneAndUpdate(
      { accountId: testAccountId },
      { $set: { channelId: '987654321098765432', name: `Cuenta Diag Updated ${runId}` } },
      { returnDocument: 'after', runValidators: true },
    ).exec();

    const reloadedAccount = await AccountProfileModel.findOne({ accountId: testAccountId })
      .lean()
      .exec();
    assert(reloadedAccount !== null, 'No se pudo releer AccountProfile desde Atlas');
    assert(
      reloadedAccount.channelId === '987654321098765432',
      'El channelId actualizado de AccountProfile no persistió en Atlas',
    );
    assert(
      decryptToken(reloadedAccount.encryptedToken) === fakeToken,
      'El token descifrado desde Atlas no coincide con el token original',
    );
    console.log(
      '✅ AccountProfile & configuración (create, AES-256-GCM token, update con runValidators, read) verificado en Atlas.',
    );

    // 3. MinigameEntry (trivia) CRUD + normalizedQuestion parity
    await MinigameEntryModel.findOneAndUpdate(
      { category: 'trivia', normalizedQuestion: testNormalizedQuestion },
      {
        $set: {
          category: 'trivia',
          normalizedQuestion: testNormalizedQuestion,
          question: testQuestion,
          answer: 'Atlas OK',
          source: 'manual',
        },
      },
      { upsert: true, returnDocument: 'after', runValidators: true },
    ).exec();

    await MinigameEntryModel.findOneAndUpdate(
      { category: 'trivia', normalizedQuestion: testNormalizedQuestion },
      { $set: { answer: 'Atlas Verificado', source: 'auto-learned' } },
      { returnDocument: 'after', runValidators: true },
    ).exec();

    // Lookup using unaccented / punctuation-free variant simulating Discord bot lookup
    const botLookupKey = normalizeMinigameKey(
      'trivia',
      `cual es la prueba diagnostica de farmea ${runId}`,
    );
    assert(
      botLookupKey === testNormalizedQuestion,
      'La normalización web y la del bot de Discord no coinciden exactamente',
    );

    const reloadedEntry = await MinigameEntryModel.findOne({
      category: 'trivia',
      normalizedQuestion: botLookupKey,
    })
      .lean()
      .exec();
    assert(reloadedEntry !== null, 'No se encontró MinigameEntry en Atlas tras recargar');
    assert(
      reloadedEntry.answer === 'Atlas Verificado' && reloadedEntry.source === 'auto-learned',
      'La actualización de MinigameEntry no persistió correctamente en Atlas',
    );
    console.log(
      '✅ MinigameEntry (create, update, source="auto-learned", normalización web/bot y lectura directa) verificado en Atlas.',
    );

    // Count summary of existing collections
    const [userCount, accountCount, minigameCount] = await Promise.all([
      UserModel.countDocuments({}),
      AccountProfileModel.countDocuments({}),
      MinigameEntryModel.countDocuments({}),
    ]);
    console.log(
      `📊 Colecciones en Atlas (${dbName}): users=${userCount}, account_profiles=${accountCount}, minigame_entries=${minigameCount}`,
    );
  } finally {
    // Always clean up temporary diagnostic records
    await Promise.allSettled([
      AccountProfileModel.deleteOne({ accountId: testAccountId }).exec(),
      UserModel.deleteOne({ userId: testUserId }).exec(),
      MinigameEntryModel.deleteOne({
        category: 'trivia',
        normalizedQuestion: testNormalizedQuestion,
      }).exec(),
    ]);
    console.log('🧹 Registros de prueba limpiados de MongoDB Atlas.');
    await disconnectDatabase();
  }

  console.log('✅ db:verify COMPLETADO SIN ERRORES.');
}

runVerification().catch((err) => {
  console.error('❌ db:verify FALLÓ:', err instanceof Error ? err.message : err);
  process.exit(1);
});
