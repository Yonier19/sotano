import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import {
  APP_STATE_VERSION,
  AppStateSchema,
  AutoRepairConfigSchema,
  BotCommandSchema,
  CasinoConfigSchema,
  ExtraLifeConfigSchema,
  GlobalSettingsSchema,
  GolemConfigSchema,
  SotanoEconomyConfigSchema,
  type AppState,
} from './models.js';

export const BASE62_ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
export const PRESET_CODE_PREFIX = 'SOT-';
export const DEFAULT_PRESET_CODE_LENGTH = 4;

export const PresetConfigSchema = z.object({
  settings: GlobalSettingsSchema,
  commands: z.array(BotCommandSchema),
  golem: GolemConfigSchema,
  autoRepair: AutoRepairConfigSchema,
  extraLife: ExtraLifeConfigSchema,
  casino: CasinoConfigSchema,
  sotanoEconomy: SotanoEconomyConfigSchema,
});

export type PresetConfig = z.infer<typeof PresetConfigSchema>;

export const StoredPresetSchema = z.object({
  code: z.string().trim().min(1),
  name: z.string().trim().min(1).max(80).default('Preset compartido'),
  version: z.number().int().positive().default(APP_STATE_VERSION),
  createdAt: z.string().datetime(),
  createdByUserId: z.string().trim().min(1).optional(),
  createdByUsername: z.string().trim().min(1).optional(),
  includesSecrets: z.literal(false).default(false),
  config: PresetConfigSchema,
});

export type StoredPreset = z.infer<typeof StoredPresetSchema>;

const PresetsFileSchema = z.object({
  version: z.number().int().positive().default(1),
  presets: z.record(z.string(), StoredPresetSchema).default({}),
});

export interface PresetStoreOptions {
  filePath?: string;
  codeLength?: number;
  randomBytesFn?: (size: number) => Buffer;
  /** When true (MongoDB Atlas mode), never read or write local `presets.json` on disk. */
  disableDiskPersistence?: boolean;
}

/**
 * Generates a Base62 short code with prefix `SOT-` (e.g. `SOT-9X2P`),
 * using rejection sampling for uniform distribution across all 62 characters.
 */
export function generateBase62ShortCode(
  length: number = DEFAULT_PRESET_CODE_LENGTH,
  prefix: string = PRESET_CODE_PREFIX,
  randomBytesFn: (size: number) => Buffer = crypto.randomBytes,
): string {
  const safeLen = Math.max(4, Math.floor(length));
  const maxUnbiased = 256 - (256 % BASE62_ALPHABET.length); // 248
  let chars = '';

  while (chars.length < safeLen) {
    const bytes = randomBytesFn(Math.max(8, safeLen * 2));
    for (let i = 0; i < bytes.length && chars.length < safeLen; i += 1) {
      const byte = bytes[i]!;
      if (byte < maxUnbiased) {
        chars += BASE62_ALPHABET[byte % BASE62_ALPHABET.length];
      }
    }
  }

  return `${prefix}${chars}`;
}

/**
 * Extracts a secret-free reusable configuration snapshot from an AppState.
 * Discord accounts, tokens, and private channel IDs are strictly excluded.
 */
export function extractPresetConfig(state: AppState): PresetConfig {
  return PresetConfigSchema.parse({
    settings: state.settings,
    commands: state.commands,
    golem: {
      ...state.golem,
      channelId: '',
      accountIds: [],
    },
    autoRepair: state.autoRepair,
    extraLife: state.extraLife,
    casino: state.casino,
    sotanoEconomy: state.sotanoEconomy,
  });
}

/**
 * Applies a PresetConfig onto an existing AppState while strictly preserving
 * the user's Discord accounts, encrypted tokens, private channel IDs, and dryRun setting.
 */
export function applyPresetConfigToState(currentState: AppState, config: PresetConfig): AppState {
  const cleanConfig = PresetConfigSchema.parse(config);
  const sanitizedCommands = cleanConfig.commands.map((cmd) =>
    (cmd.id === 'sotano-work' || cmd.id === 'sotano-cofre') && cmd.intervalSec < 300
      ? { ...cmd, intervalSec: 305 }
      : cmd,
  );
  return AppStateSchema.parse({
    ...currentState,
    settings: cleanConfig.settings,
    commands: sanitizedCommands,
    golem: {
      ...cleanConfig.golem,
      channelId: currentState.golem.channelId,
      accountIds: currentState.golem.accountIds,
    },
    autoRepair: cleanConfig.autoRepair,
    extraLife: cleanConfig.extraLife,
    casino: cleanConfig.casino,
    sotanoEconomy: cleanConfig.sotanoEconomy,
    updatedAt: new Date().toISOString(),
  });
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
 * Atomic JSON store for shareable Base62 short-code configuration presets.
 * Tokens and account secrets are never persisted here.
 */
export class PresetStore {
  public readonly filePath: string;
  private readonly codeLength: number;
  private readonly randomBytesFn: (size: number) => Buffer;
  private readonly disableDiskPersistence: boolean;
  private hydratedFromMongo = false;
  private presets = new Map<string, StoredPreset>();
  private writeQueue: Promise<void> = Promise.resolve();

  constructor(options: PresetStoreOptions = {}) {
    this.filePath = options.filePath ?? path.resolve(process.cwd(), 'data', 'presets.json');
    this.codeLength = options.codeLength ?? DEFAULT_PRESET_CODE_LENGTH;
    this.randomBytesFn = options.randomBytesFn ?? crypto.randomBytes;
    this.disableDiskPersistence = options.disableDiskPersistence ?? false;
  }

  private enqueue<T>(op: () => Promise<T>): Promise<T> {
    const run = this.writeQueue.then(op, op);
    this.writeQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async persistAtomic(): Promise<void> {
    if (this.disableDiskPersistence) return;
    const dir = path.dirname(this.filePath);
    await fs.mkdir(dir, { recursive: true });
    const tempPath = `${this.filePath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    const recordObj: Record<string, StoredPreset> = {};
    for (const [k, v] of this.presets.entries()) {
      recordObj[k] = v;
    }
    const payload = {
      version: 1,
      presets: recordObj,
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
        const parsed = PresetsFileSchema.parse(JSON.parse(raw));
        this.presets.clear();
        for (const [code, preset] of Object.entries(parsed.presets)) {
          this.presets.set(code, preset);
        }
      } catch (err) {
        if (!isNodeErrorWithCode(err, 'ENOENT')) {
          throw err;
        }
        this.presets.clear();
      }
    });
  }

  get size(): number {
    return this.presets.size;
  }

  /**
   * Hydrates presets loaded from MongoDB into the in-memory lookup table.
   */
  hydrateFromRecords(records: StoredPreset[]): void {
    this.hydratedFromMongo = true;
    for (const record of records) {
      const parsed = StoredPresetSchema.safeParse(record);
      if (parsed.success) {
        this.presets.set(parsed.data.code, parsed.data);
      }
    }
  }

  upsertPresetRecord(record: StoredPreset): void {
    const parsed = StoredPresetSchema.safeParse(record);
    if (parsed.success) {
      this.presets.set(parsed.data.code, parsed.data);
    }
  }

  private allocateUniqueCode(): string {
    let length = this.codeLength;
    for (let attempt = 0; attempt < 64; attempt += 1) {
      if (attempt === 32) {
        length += 2; // Expand space if collisions ever occur under deterministic mocks
      }
      const candidate = generateBase62ShortCode(length, PRESET_CODE_PREFIX, this.randomBytesFn);
      if (!this.presets.has(candidate)) {
        return candidate;
      }
    }
    // Guaranteed fallback using larger random code
    let fallback = generateBase62ShortCode(length + 4, PRESET_CODE_PREFIX, crypto.randomBytes);
    while (this.presets.has(fallback)) {
      fallback = generateBase62ShortCode(length + 4, PRESET_CODE_PREFIX, crypto.randomBytes);
    }
    return fallback;
  }

  async sharePreset(
    state: AppState,
    meta: { name?: string; createdByUserId?: string; createdByUsername?: string } = {},
  ): Promise<StoredPreset> {
    return this.enqueue(async () => {
      const code = this.allocateUniqueCode();
      const config = extractPresetConfig(state);
      const preset = StoredPresetSchema.parse({
        code,
        name: meta.name?.trim() || `Preset ${code}`,
        version: APP_STATE_VERSION,
        createdAt: new Date().toISOString(),
        createdByUserId: meta.createdByUserId,
        createdByUsername: meta.createdByUsername,
        includesSecrets: false,
        config,
      });

      this.presets.set(code, preset);
      await this.persistAtomic();
      return structuredClone(preset);
    });
  }

  getPreset(rawCode: string): StoredPreset | null {
    const trimmed = rawCode.trim();
    if (!trimmed) return null;

    const exact = this.presets.get(trimmed);
    if (exact) return structuredClone(exact);

    // Friendly prefix normalization if user omitted "SOT-"
    const withPrefix = trimmed.toUpperCase().startsWith(PRESET_CODE_PREFIX)
      ? trimmed
      : `${PRESET_CODE_PREFIX}${trimmed}`;
    const exactWithPrefix = this.presets.get(withPrefix);
    if (exactWithPrefix) return structuredClone(exactWithPrefix);

    // Unambiguous case-insensitive fallback
    const lowerTarget = withPrefix.toLowerCase();
    const matches: StoredPreset[] = [];
    for (const [k, v] of this.presets.entries()) {
      if (k.toLowerCase() === lowerTarget) {
        matches.push(v);
      }
    }
    if (matches.length === 1) {
      return structuredClone(matches[0]!);
    }

    return null;
  }

  listPresets(): StoredPreset[] {
    return Array.from(this.presets.values())
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map((p) => structuredClone(p));
  }
}
