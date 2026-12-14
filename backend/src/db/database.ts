import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import mongoose from 'mongoose';

let envLoaded = false;

/**
 * Loads `backend/.env` (and fallback `.env` in workspace root) using `dotenv`
 * without overriding variables already injected by Render or the host shell.
 */
export function loadBackendEnv(): void {
  if (envLoaded) return;
  envLoaded = true;

  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(currentDir, '..', '..', '.env'), // backend/.env (works from both src/db and dist/db)
    path.resolve(process.cwd(), '.env'),
    path.resolve(process.cwd(), 'backend', '.env'),
  ];

  for (const envPath of candidates) {
    if (fs.existsSync(envPath)) {
      dotenv.config({ path: envPath, override: false });
    }
  }
}

export interface DatabaseConnectOptions {
  /** Override URI (defaults to `process.env.MONGODB_URI`). */
  uri?: string;
  /** If true, throws immediately when `MONGODB_URI` is missing. */
  required?: boolean;
  /** Timeout in ms to fail fast if Atlas cannot be reached (default: 10000). */
  serverSelectionTimeoutMS?: number;
  /** Custom mongoose instance (primarily for testing). */
  mongooseInstance?: typeof mongoose;
}

export interface DatabaseStatus {
  configured: boolean;
  connected: boolean;
  readyState: number;
  dbName: string | null;
}

let listenersAttached = false;

/**
 * Redacts credentials inside a MongoDB URI so passwords are never printed to logs.
 */
export function redactMongoUri(uri: string): string {
  return uri.replace(/(mongodb(?:\+srv)?:\/\/[^:\/\s]+:)([^@\s]+)(@)/i, '$1***$3');
}

export function isDatabaseConnected(mongooseInstance: typeof mongoose = mongoose): boolean {
  return mongooseInstance.connection.readyState === 1;
}

export function getDatabaseStatus(mongooseInstance: typeof mongoose = mongoose): DatabaseStatus {
  const configured = Boolean(process.env.MONGODB_URI?.trim()) || isDatabaseConnected(mongooseInstance);
  const readyState = mongooseInstance.connection.readyState;
  const connected = readyState === 1;
  return {
    configured,
    connected,
    readyState,
    dbName: connected ? (mongooseInstance.connection.name ?? null) : null,
  };
}

/**
 * Connects to MongoDB Atlas using `process.env.MONGODB_URI`.
 * Awaits full connection readiness before the caller starts `DiscordAccountEngine` and Fastify.
 * Fails fast with a clear console diagnostic if Atlas is unreachable instead of hanging silently.
 */
export async function connectDatabase(
  options: DatabaseConnectOptions = {},
): Promise<typeof mongoose | null> {
  if (options.uri === undefined) {
    loadBackendEnv();
  }
  const client = options.mongooseInstance ?? mongoose;
  const uri = (options.uri ?? process.env.MONGODB_URI ?? '').trim();

  if (!uri) {
    if (options.required) {
      const msg =
        '[farmea-db] ERROR CRÍTICO: La variable de entorno MONGODB_URI no está definida. Configúrala antes de iniciar el servidor.';
      console.error(msg);
      throw new Error(msg);
    }
    console.warn(
      '[farmea-db] MONGODB_URI no está configurada; ejecutando con persistencia local en disco.',
    );
    return null;
  }

  if (client.connection.readyState === 1) {
    return client;
  }

  if (!listenersAttached && client === mongoose) {
    listenersAttached = true;
    client.connection.on('error', (err) => {
      console.error(
        `[farmea-db] Error en conexión MongoDB: ${err instanceof Error ? err.message : String(err)}`,
      );
    });
    client.connection.on('disconnected', () => {
      console.warn('[farmea-db] Conexión con MongoDB Atlas desconectada.');
    });
    client.connection.on('reconnected', () => {
      console.log('[farmea-db] Reconectado exitosamente a MongoDB Atlas.');
    });
  }

  const timeoutMs = options.serverSelectionTimeoutMS ?? 10_000;
  const safeUri = redactMongoUri(uri);

  console.log(`[farmea-db] Conectando a MongoDB Atlas (${safeUri})...`);

  try {
    const connected = await client.connect(uri, {
      serverSelectionTimeoutMS: timeoutMs,
      connectTimeoutMS: timeoutMs,
      socketTimeoutMS: 45_000,
      maxPoolSize: 10,
    });

    const dbName = connected.connection.name || 'farmea';
    console.log(`✅ Conectado a MongoDB Atlas (BD: ${dbName})`);
    return connected;
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    console.error(
      [
        `[farmea-db] ERROR CRÍTICO: No se pudo conectar a MongoDB Atlas (${safeUri}).`,
        `[farmea-db] Detalle: ${reason}`,
        '[farmea-db] Verifica MONGODB_URI, las credenciales del usuario de Atlas y que 0.0.0.0/0 esté permitido en Network Access.',
      ].join('\n'),
    );
    throw new Error(`MongoDB connection failed: ${reason}`);
  }
}

export async function disconnectDatabase(
  mongooseInstance: typeof mongoose = mongoose,
): Promise<void> {
  if (mongooseInstance.connection.readyState !== 0) {
    await mongooseInstance.disconnect();
  }
}
