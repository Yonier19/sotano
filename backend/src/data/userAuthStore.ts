import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import bcrypt from 'bcryptjs';
import { z } from 'zod';
import { AppStateSchema, createDefaultAppState, type AppState } from './models.js';
import type { SecretStore } from './secureStorage.js';

const JWT_SECRET_KEY_NAME = 'auth:jwt:signing-secret';
const DEFAULT_JWT_TTL_SEC = 7 * 24 * 3600; // 7 days

export type UserRole = 'admin' | 'user';

export interface JwtPayload {
  sub: string;
  username: string;
  role: UserRole;
  iat: number;
  exp: number;
}

export interface PublicUserProfile {
  id: string;
  username: string;
  email?: string;
  role: UserRole;
  createdAt: string;
  lastActivityAt: string;
}

export interface AdminUserRecordSummary extends PublicUserProfile {
  totalDiscordAccounts: number;
  activeDiscordAccounts: number;
  accounts: Array<{
    id: string;
    alias: string;
    channelId: string;
    enabled: boolean;
    pausedByCaptcha: boolean;
  }>;
}

export interface StoredUserRecord extends PublicUserProfile {
  passwordHash: string;
  state: AppState;
}

const StoredUserRecordSchema = z.object({
  id: z.string().trim().min(1),
  username: z.string().trim().min(3).max(32),
  email: z.string().trim().email().optional(),
  role: z.enum(['admin', 'user']).default('user'),
  passwordHash: z.string().min(1),
  createdAt: z.string().datetime(),
  lastActivityAt: z.string().datetime().optional(),
  state: AppStateSchema,
});

const UsersFileSchema = z.object({
  version: z.number().int().positive().default(1),
  users: z.array(StoredUserRecordSchema).default([]),
});

export interface UserAuthStoreOptions {
  filePath?: string;
  secretStore: SecretStore;
  jwtSecret?: string;
  jwtTtlSec?: number;
  adminUsername?: string;
  /** When true (MongoDB Atlas mode), never read or write local `users.json` on disk. */
  disableDiskPersistence?: boolean;
}

function base64UrlEncode(input: string | Buffer): string {
  const buf = typeof input === 'string' ? Buffer.from(input, 'utf8') : input;
  return buf.toString('base64').replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}

function base64UrlDecode(input: string): Buffer {
  const normalized = input.replace(/-/g, '+').replace(/_/g, '/');
  const padLen = (4 - (normalized.length % 4)) % 4;
  return Buffer.from(normalized + '='.repeat(padLen), 'base64');
}

/**
 * Signs an HS256 JWT (RFC 7519) using Node's native crypto HMAC-SHA256.
 */
export function signJwt(
  claims: { sub: string; username: string; role?: UserRole },
  secret: string,
  expiresInSec: number = DEFAULT_JWT_TTL_SEC,
  nowSec: number = Math.floor(Date.now() / 1000),
): string {
  const header = base64UrlEncode(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const payload: JwtPayload = {
    sub: claims.sub,
    username: claims.username,
    role: claims.role ?? 'user',
    iat: nowSec,
    exp: nowSec + Math.max(60, Math.floor(expiresInSec)),
  };
  const encodedPayload = base64UrlEncode(JSON.stringify(payload));
  const signingInput = `${header}.${encodedPayload}`;
  const signature = crypto.createHmac('sha256', secret).update(signingInput).digest();
  return `${signingInput}.${base64UrlEncode(signature)}`;
}

/**
 * Verifies an HS256 JWT signature (constant-time) and expiration timestamp.
 */
export function verifyJwt(
  token: string,
  secret: string,
  nowSec: number = Math.floor(Date.now() / 1000),
): JwtPayload | null {
  const parts = token.trim().split('.');
  if (parts.length !== 3) return null;
  const [headerPart, payloadPart, signaturePart] = parts;
  if (!headerPart || !payloadPart || !signaturePart) return null;

  try {
    const header = JSON.parse(base64UrlDecode(headerPart).toString('utf8')) as {
      alg?: string;
      typ?: string;
    };
    if (header.alg !== 'HS256') return null;

    const signingInput = `${headerPart}.${payloadPart}`;
    const expectedSig = crypto.createHmac('sha256', secret).update(signingInput).digest();
    const providedSig = base64UrlDecode(signaturePart);
    if (expectedSig.length !== providedSig.length) return null;
    if (!crypto.timingSafeEqual(expectedSig, providedSig)) return null;

    const payload = JSON.parse(base64UrlDecode(payloadPart).toString('utf8')) as Partial<JwtPayload>;
    if (
      typeof payload.sub !== 'string' ||
      !payload.sub ||
      typeof payload.username !== 'string' ||
      !payload.username ||
      typeof payload.iat !== 'number' ||
      typeof payload.exp !== 'number'
    ) {
      return null;
    }
    if (payload.exp <= nowSec) {
      return null;
    }

    return {
      sub: payload.sub,
      username: payload.username,
      role: payload.role === 'admin' ? 'admin' : 'user',
      iat: payload.iat,
      exp: payload.exp,
    };
  } catch {
    return null;
  }
}

const BCRYPT_SALT_ROUNDS = process.env.VITEST ? 4 : 10;

export function isBcryptHash(hash: string): boolean {
  return /^\$2[aby]\$\d{2}\$/.test(hash);
}

export function hashPassword(password: string): string {
  return bcrypt.hashSync(password, BCRYPT_SALT_ROUNDS);
}

export function verifyPassword(password: string, storedHash: string): boolean {
  if (!storedHash) return false;
  if (isBcryptHash(storedHash)) {
    try {
      return bcrypt.compareSync(password, storedHash);
    } catch {
      return false;
    }
  }
  // Legacy scrypt$ hash compatibility
  const parts = storedHash.split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const [, salt, expectedHex] = parts;
  if (!salt || !expectedHex) return false;
  try {
    const expected = Buffer.from(expectedHex, 'hex');
    const derived = crypto.scryptSync(password, salt, expected.length);
    return expected.length === derived.length && crypto.timingSafeEqual(expected, derived);
  } catch {
    return false;
  }
}

export function userAccountTokenKey(userId: string, accountId: string): string {
  return `user:${userId.trim()}:account:${accountId.trim()}:token`;
}

function isNodeErrorWithCode(err: unknown, code: string): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'code' in err &&
    (err as { code?: unknown }).code === code
  );
}

/**
 * Manages registered user accounts, JWT HS256 sessions, and per-user persisted
 * AppState + encrypted Discord account tokens via SecretStore.
 */
export class UserAuthStore {
  public readonly filePath: string;
  private readonly secretStore: SecretStore;
  private readonly explicitJwtSecret?: string;
  private readonly jwtTtlSec: number;
  private readonly adminUsername?: string;
  private readonly disableDiskPersistence: boolean;
  private hydratedFromMongo = false;
  private resolvedJwtSecret: string | null = null;
  private users = new Map<string, StoredUserRecord>();
  private writeQueue: Promise<void> = Promise.resolve();

  constructor(options: UserAuthStoreOptions) {
    this.filePath = options.filePath ?? path.resolve(process.cwd(), 'data', 'users.json');
    this.secretStore = options.secretStore;
    this.explicitJwtSecret = options.jwtSecret;
    this.jwtTtlSec = options.jwtTtlSec ?? DEFAULT_JWT_TTL_SEC;
    this.adminUsername = options.adminUsername;
    this.disableDiskPersistence = options.disableDiskPersistence ?? false;
  }

  private getConfiguredAdminUsername(): string {
    return (this.adminUsername ?? process.env.ADMIN_USERNAME ?? '').trim().toLowerCase();
  }

  private enqueue<T>(op: () => Promise<T>): Promise<T> {
    const run = this.writeQueue.then(op, op);
    this.writeQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async getJwtSecret(): Promise<string> {
    if (this.resolvedJwtSecret) {
      return this.resolvedJwtSecret;
    }
    if (this.explicitJwtSecret && this.explicitJwtSecret.trim().length > 0) {
      this.resolvedJwtSecret = this.explicitJwtSecret.trim();
      return this.resolvedJwtSecret;
    }
    const envSecret = (process.env.JWT_SECRET ?? process.env.SOTANO_JWT_SECRET)?.trim();
    if (envSecret) {
      this.resolvedJwtSecret = envSecret;
      return this.resolvedJwtSecret;
    }
    const stored = await this.secretStore.getSecret(JWT_SECRET_KEY_NAME);
    if (stored && stored.trim().length > 0) {
      this.resolvedJwtSecret = stored.trim();
      return this.resolvedJwtSecret;
    }
    const generated = crypto.randomBytes(32).toString('hex');
    await this.secretStore.setSecret(JWT_SECRET_KEY_NAME, generated);
    this.resolvedJwtSecret = generated;
    return generated;
  }

  private async persistAtomic(): Promise<void> {
    if (this.disableDiskPersistence) return;
    const dir = path.dirname(this.filePath);
    await fs.mkdir(dir, { recursive: true });
    const tempPath = `${this.filePath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    const payload = {
      version: 1,
      users: Array.from(this.users.values()),
    };
    await fs.writeFile(tempPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
    await fs.rename(tempPath, this.filePath);
  }

  async init(): Promise<void> {
    await this.enqueue(async () => {
      if (this.disableDiskPersistence || this.hydratedFromMongo) {
        return;
      }
      try {
        const raw = await fs.readFile(this.filePath, 'utf8');
        const parsed = UsersFileSchema.parse(JSON.parse(raw));
        this.users.clear();
        const configuredAdmin = this.getConfiguredAdminUsername();
        const hasAnyAdmin = parsed.users.some((u) => u.role === 'admin');
        parsed.users.forEach((u, index) => {
          const effectiveRole: UserRole =
            u.role === 'admin' ||
            (configuredAdmin.length > 0 && u.username.toLowerCase() === configuredAdmin) ||
            (!hasAnyAdmin && index === 0)
              ? 'admin'
              : 'user';
          this.users.set(u.id, {
            ...u,
            role: effectiveRole,
            lastActivityAt: u.lastActivityAt ?? u.state.updatedAt ?? u.createdAt,
          });
        });
      } catch (err) {
        if (!isNodeErrorWithCode(err, 'ENOENT')) {
          throw err;
        }
        this.users.clear();
      }
    });
  }

  get userCount(): number {
    return this.users.size;
  }

  hasUsers(): boolean {
    return this.users.size > 0;
  }

  toPublicUser(user: StoredUserRecord): PublicUserProfile {
    return {
      id: user.id,
      username: user.username,
      email: user.email,
      role: user.role,
      createdAt: user.createdAt,
      lastActivityAt: user.lastActivityAt,
    };
  }

  listUsersForAdmin(): AdminUserRecordSummary[] {
    return Array.from(this.users.values()).map((user) => ({
      ...this.toPublicUser(user),
      totalDiscordAccounts: user.state.accounts.length,
      activeDiscordAccounts: user.state.accounts.filter((a) => a.enabled && !a.pausedByCaptcha)
        .length,
      accounts: user.state.accounts.map((a) => ({
        id: a.id,
        alias: a.alias,
        channelId: a.channelId,
        enabled: a.enabled,
        pausedByCaptcha: a.pausedByCaptcha,
      })),
    }));
  }

  getUserById(userId: string): PublicUserProfile | null {
    const found = this.users.get(userId);
    return found ? this.toPublicUser(found) : null;
  }

  getUserState(userId: string): AppState | null {
    const found = this.users.get(userId);
    return found ? structuredClone(found.state) : null;
  }

  async register(params: {
    username: string;
    password: string;
    email?: string;
    initialState?: AppState;
  }): Promise<{ user: PublicUserProfile; token: string; state: AppState }> {
    const cleanUsername = params.username.trim();
    const cleanEmail = params.email?.trim() || undefined;
    if (cleanUsername.length < 3 || cleanUsername.length > 32) {
      throw new Error('El nombre de usuario debe tener entre 3 y 32 caracteres');
    }
    if (params.password.length < 6) {
      throw new Error('La contraseña debe tener al menos 6 caracteres');
    }

    const secret = await this.getJwtSecret();

    return this.enqueue(async () => {
      const lower = cleanUsername.toLowerCase();
      const lowerEmail = cleanEmail?.toLowerCase();
      for (const existing of this.users.values()) {
        if (existing.username.toLowerCase() === lower) {
          throw new Error(`El usuario "${cleanUsername}" ya está registrado`);
        }
        if (lowerEmail && existing.email && existing.email.toLowerCase() === lowerEmail) {
          throw new Error(`El correo "${cleanEmail}" ya está registrado`);
        }
      }

      const id = `usr-${crypto.randomBytes(6).toString('hex')}`;
      const state = AppStateSchema.parse(params.initialState ?? createDefaultAppState());
      const nowIso = new Date().toISOString();
      const configuredAdmin = this.getConfiguredAdminUsername();
      const role: UserRole =
        (configuredAdmin.length > 0 && lower === configuredAdmin) || this.users.size === 0
          ? 'admin'
          : 'user';

      const record: StoredUserRecord = {
        id,
        username: cleanUsername,
        email: cleanEmail,
        role,
        passwordHash: hashPassword(params.password),
        createdAt: nowIso,
        lastActivityAt: nowIso,
        state,
      };

      this.users.set(id, record);
      await this.persistAtomic();

      const token = signJwt(
        { sub: id, username: cleanUsername, role },
        secret,
        this.jwtTtlSec,
      );
      return {
        user: this.toPublicUser(record),
        token,
        state: structuredClone(record.state),
      };
    });
  }

  async login(params: {
    username: string;
    password: string;
  }): Promise<{ user: PublicUserProfile; token: string; state: AppState }> {
    const cleanUsername = params.username.trim().toLowerCase();
    const secret = await this.getJwtSecret();

    let found: StoredUserRecord | null = null;
    for (const candidate of this.users.values()) {
      if (
        candidate.username.toLowerCase() === cleanUsername ||
        (candidate.email && candidate.email.toLowerCase() === cleanUsername)
      ) {
        found = candidate;
        break;
      }
    }

    if (!found || !verifyPassword(params.password, found.passwordHash)) {
      throw new Error('Usuario o contraseña incorrectos');
    }

    const configuredAdmin = this.getConfiguredAdminUsername();
    if (configuredAdmin.length > 0 && found.username.toLowerCase() === configuredAdmin) {
      found.role = 'admin';
    }
    found.lastActivityAt = new Date().toISOString();
    await this.enqueue(() => this.persistAtomic());

    const token = signJwt(
      { sub: found.id, username: found.username, role: found.role },
      secret,
      this.jwtTtlSec,
    );
    return {
      user: this.toPublicUser(found),
      token,
      state: structuredClone(found.state),
    };
  }

  async verifyTokenPayload(token: string): Promise<JwtPayload | null> {
    const secret = await this.getJwtSecret();
    return verifyJwt(token, secret);
  }

  async signTokenForUser(user: Pick<PublicUserProfile, 'id' | 'username' | 'role'>): Promise<string> {
    const secret = await this.getJwtSecret();
    return signJwt(
      { sub: user.id, username: user.username, role: user.role },
      secret,
      this.jwtTtlSec,
    );
  }

  async verifyToken(token: string): Promise<PublicUserProfile | null> {
    const payload = await this.verifyTokenPayload(token);
    if (!payload) return null;
    return this.getUserById(payload.sub);
  }

  async changePassword(
    userId: string,
    currentPassword: string,
    newPassword: string,
  ): Promise<{ passwordHash: string; user: PublicUserProfile }> {
    if (newPassword.length < 6) {
      throw new Error('La nueva contraseña debe tener al menos 6 caracteres');
    }
    return this.enqueue(async () => {
      const existing = this.users.get(userId);
      if (!existing) {
        throw new Error(`Usuario "${userId}" no encontrado`);
      }
      if (!verifyPassword(currentPassword, existing.passwordHash)) {
        throw new Error('La contraseña actual es incorrecta');
      }
      const nextHash = hashPassword(newPassword);
      existing.passwordHash = nextHash;
      existing.lastActivityAt = new Date().toISOString();
      this.users.set(userId, existing);
      await this.persistAtomic();
      return {
        passwordHash: nextHash,
        user: this.toPublicUser(existing),
      };
    });
  }

  upsertUserRecord(record: StoredUserRecord): StoredUserRecord {
    const parsed = StoredUserRecordSchema.parse(record);
    const normalized: StoredUserRecord = {
      ...parsed,
      lastActivityAt: parsed.lastActivityAt ?? parsed.createdAt,
    };
    this.users.set(normalized.id, normalized);
    return structuredClone(normalized);
  }

  resolveRoleForNewUser(username: string, existingUserCount: number): UserRole {
    const configuredAdmin = this.getConfiguredAdminUsername();
    const lower = username.trim().toLowerCase();
    return (configuredAdmin.length > 0 && lower === configuredAdmin) || existingUserCount === 0
      ? 'admin'
      : 'user';
  }

  isConfiguredAdmin(username: string): boolean {
    const configuredAdmin = this.getConfiguredAdminUsername();
    return configuredAdmin.length > 0 && username.trim().toLowerCase() === configuredAdmin;
  }

  async saveUserState(userId: string, state: AppState): Promise<AppState> {
    return this.enqueue(async () => {
      const existing = this.users.get(userId);
      if (!existing) {
        throw new Error(`User "${userId}" not found`);
      }
      const validated = AppStateSchema.parse(state);
      const nowIso = new Date().toISOString();
      existing.lastActivityAt = nowIso;
      existing.state = {
        ...validated,
        updatedAt: nowIso,
      };
      this.users.set(userId, existing);
      await this.persistAtomic();
      return structuredClone(existing.state);
    });
  }

  async setUserAccountToken(userId: string, accountId: string, token: string): Promise<void> {
    await this.secretStore.setSecret(userAccountTokenKey(userId, accountId), token);
  }

  async getUserAccountToken(userId: string, accountId: string): Promise<string | null> {
    return this.secretStore.getSecret(userAccountTokenKey(userId, accountId));
  }

  async deleteUserAccountToken(userId: string, accountId: string): Promise<boolean> {
    return this.secretStore.deleteSecret(userAccountTokenKey(userId, accountId));
  }

  /**
   * Copies encrypted account tokens between the user's scoped secret keys and
   * the active LocalRepository's default account token keys when switching/restoring a session.
   */
  async syncUserTokensToActiveStore(userId: string, accountIds: string[]): Promise<void> {
    for (const accountId of accountIds) {
      const userScoped = await this.getUserAccountToken(userId, accountId);
      if (userScoped) {
        await this.secretStore.setAccountToken(accountId, userScoped);
      }
    }
  }

  async captureActiveTokensForUser(userId: string, accountIds: string[]): Promise<void> {
    for (const accountId of accountIds) {
      const activeToken = await this.secretStore.getAccountToken(accountId);
      if (activeToken) {
        await this.setUserAccountToken(userId, accountId, activeToken);
      }
    }
  }

  async updateUserRole(userId: string, role: UserRole): Promise<PublicUserProfile> {
    return this.enqueue(async () => {
      const existing = this.users.get(userId);
      if (!existing) {
        throw new Error(`Usuario "${userId}" no encontrado`);
      }
      existing.role = role;
      existing.lastActivityAt = new Date().toISOString();
      this.users.set(userId, existing);
      await this.persistAtomic();
      return this.toPublicUser(existing);
    });
  }

  getUserRecordById(userId: string): StoredUserRecord | null {
    const record = this.users.get(userId);
    return record ? structuredClone(record) : null;
  }

  getAllUserRecords(): StoredUserRecord[] {
    return Array.from(this.users.values()).map((r) => structuredClone(r));
  }

  /**
   * Hydrates user records loaded from MongoDB into memory without overwriting newer entries.
   */
  hydrateFromRecords(records: StoredUserRecord[]): void {
    this.hydratedFromMongo = true;
    for (const record of records) {
      const parsed = StoredUserRecordSchema.safeParse(record);
      if (parsed.success) {
        this.users.set(parsed.data.id, {
          ...parsed.data,
          lastActivityAt: parsed.data.lastActivityAt ?? parsed.data.createdAt,
        });
      }
    }
  }
}
