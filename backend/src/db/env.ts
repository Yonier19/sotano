import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';

let envLoaded = false;
let loadedEnvPaths: string[] = [];

/**
 * Loads `backend/.env` (and fallback `.env` paths) using `dotenv`
 * without overriding variables already injected by Render or the host shell.
 *
 * Executed immediately on module import so importing `./db/env.js` as the first line
 * of `src/index.ts` guarantees `process.env.MONGODB_URI` and secrets are available
 * before any Mongoose model, store, or server module is evaluated.
 */
export function loadBackendEnv(): string[] {
  if (envLoaded) return [...loadedEnvPaths];
  envLoaded = true;

  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(currentDir, '..', '..', '.env'), // backend/.env (works from both src/db and dist/db)
    path.resolve(process.cwd(), '.env'),
    path.resolve(process.cwd(), 'backend', '.env'),
  ];

  const seen = new Set<string>();
  for (const envPath of candidates) {
    const normalized = path.normalize(envPath);
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    if (fs.existsSync(normalized)) {
      dotenv.config({ path: normalized, override: false });
      loadedEnvPaths.push(normalized);
    }
  }

  return [...loadedEnvPaths];
}

// Eagerly load backend/.env on first import in runtime/CLI processes (kept isolated under Vitest)
if (!process.env.VITEST) {
  loadBackendEnv();
}
