import { z } from 'zod';

export const MAX_ACCOUNTS = 10;
export const APP_STATE_VERSION = 1;
export const CASINO_MIN_BET = 10;
export const CASINO_MAX_BET = 75_000;

export const AccountCommandOverrideSchema = z.object({
  enabled: z.boolean().optional(),
  commandText: z.string().trim().min(1).optional(),
  intervalSec: z.number().finite().positive().optional(),
  channelId: z.string().trim().min(1).optional(),
});

export type AccountCommandOverride = z.infer<typeof AccountCommandOverrideSchema>;

export const BOT_TARGET_NEKOTINA = 'Nekotina';
export const BOT_TARGET_SOTANO = 'Sotano';

const SOTANO_BOT_COMMAND_IDS = new Set(['spaceman', 'blackjack', 'football', 'ruleta']);

export function normalizeBotTarget(raw: string): string {
  const normalized = raw
    .trim()
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
  if (normalized === 'nekotina' || normalized === 'neko') {
    return BOT_TARGET_NEKOTINA;
  }
  if (
    normalized === 'sotano' ||
    normalized === 'sotanobot' ||
    normalized === 'sotanobotapp' ||
    normalized === 'el sotano'
  ) {
    return BOT_TARGET_SOTANO;
  }
  return raw.trim();
}

export function inferBotTarget(command: {
  id?: string;
  commandText?: string;
  category?: string;
  botTarget?: string;
}): string {
  if (command.botTarget && command.botTarget.trim().length > 0) {
    return normalizeBotTarget(command.botTarget);
  }
  const id = (command.id ?? '').trim().toLowerCase();
  const text = (command.commandText ?? '').trim();
  const category = (command.category ?? '').trim().toLowerCase();

  if (
    text.startsWith('*') ||
    id.startsWith('sotano-') ||
    category.startsWith('sotano-') ||
    category === 'casino' ||
    SOTANO_BOT_COMMAND_IDS.has(id)
  ) {
    return BOT_TARGET_SOTANO;
  }
  return BOT_TARGET_NEKOTINA;
}

export const BotCommandSchema = z
  .object({
    id: z.string().trim().min(1),
    name: z.string().trim().min(1),
    commandText: z.string().trim().min(1),
    category: z.string().trim().min(1).optional(),
    botTarget: z.string().trim().min(1).optional(),
    intervalSec: z.number().finite().positive(),
    enabled: z.boolean().default(true),
    autoConfirmButton: z.boolean().default(false),
    buttonKeywords: z.array(z.string().trim().min(1)).default([]),
    buttonCustomIds: z.array(z.string().trim().min(1)).default([]),
    chainAfterId: z.string().trim().min(1).nullable().default(null),
    chainDelayMinSec: z.number().finite().nonnegative().default(0),
    chainDelayMaxSec: z.number().finite().nonnegative().default(0),
  })
  .refine((cmd) => cmd.chainDelayMaxSec >= cmd.chainDelayMinSec, {
    message: 'chainDelayMaxSec must be greater than or equal to chainDelayMinSec',
    path: ['chainDelayMaxSec'],
  })
  .transform((cmd) => ({
    ...cmd,
    botTarget: inferBotTarget(cmd),
  }));

export type BotCommand = z.infer<typeof BotCommandSchema>;

/**
 * Account profile persisted in plain JSON config.
 * Tokens are intentionally excluded and must be stored exclusively via SecretStore.
 */
export const AccountProfileSchema = z.object({
  id: z.string().trim().min(1),
  alias: z.string().trim().min(1),
  channelId: z.string().trim().default(''),
  enabled: z.boolean().default(true),
  isDonor: z.boolean().default(false),
  pausedByCaptcha: z.boolean().default(false),
  commandOverrides: z.record(z.string(), AccountCommandOverrideSchema).default({}),
  customCommands: z.array(BotCommandSchema).default([]),
});

export type AccountProfile = z.infer<typeof AccountProfileSchema>;

export const GolemConfigSchema = z.object({
  enabled: z.boolean().default(false),
  channelId: z.string().trim().default(''),
  checkIntervalMin: z.number().finite().positive().default(30),
  mineGolemCommand: z.string().trim().min(1).default('!use m m'),
  fishGolemCommand: z.string().trim().min(1).default('!use m p'),
  collectThresholdCount: z.number().int().positive().default(20),
  collectThresholdPercent: z.number().finite().min(1).max(100).default(80),
  autoReactivate: z.boolean().default(true),
  keywords: z.array(z.string().trim().min(1)).default([]),
  buttonKeywords: z.array(z.string().trim().min(1)).default([]),
  buttonCustomIds: z.array(z.string().trim().min(1)).default([]),
  cooldownSec: z.number().finite().nonnegative().default(15),
  accountIds: z.array(z.string().trim().min(1)).default([]),
});

export type GolemConfig = z.infer<typeof GolemConfigSchema>;

export const AutoRepairConfigSchema = z.object({
  enabled: z.boolean().default(false),
  commandText: z.string().trim().default('!repair'),
  mineThreshold: z.number().int().nonnegative().default(15),
  triggerKeywords: z
    .array(z.string().trim().min(1))
    .default(['desgaste', 'pico está roto', 'durabilidad', 'roto']),
  cooldownSec: z.number().finite().nonnegative().default(30),
  autoConfirmButton: z.boolean().default(true),
  buttonKeywords: z.array(z.string().trim().min(1)).default([]),
  buttonCustomIds: z.array(z.string().trim().min(1)).default(['nk:repair-menu:']),
});

export type AutoRepairConfig = z.infer<typeof AutoRepairConfigSchema>;

export const ExtraLifeConfigSchema = z.object({
  enabled: z.boolean().default(false),
  commandText: z.string().trim().default('!use vida'),
  fallbackCommandText: z.string().trim().default('!use 602'),
  autoBuy: z.boolean().default(false),
  buyCommandText: z.string().trim().default('!buy 602'),
  triggerKeywords: z
    .array(z.string().trim().min(1))
    .default(['has perdido tu', 'vida extra']),
  cooldownSec: z.number().finite().nonnegative().default(30),
  autoConfirmButton: z.boolean().default(false),
  buttonKeywords: z.array(z.string().trim().min(1)).default([]),
  buttonCustomIds: z.array(z.string().trim().min(1)).default([]),
});

export type ExtraLifeConfig = z.infer<typeof ExtraLifeConfigSchema>;

export const ConsoleLogLevelSchema = z.enum(['debug', 'info', 'warn', 'error', 'success']);
export type ConsoleLogLevel = z.infer<typeof ConsoleLogLevelSchema>;

export const ConsoleLogSchema = z.object({
  id: z.string().trim().min(1),
  timestamp: z.number().int().nonnegative(),
  level: ConsoleLogLevelSchema,
  source: z.string().trim().min(1),
  accountId: z.string().trim().min(1).optional(),
  commandId: z.string().trim().min(1).optional(),
  message: z.string(),
  metadata: z.record(z.string(), z.unknown()).optional(),
});

export type ConsoleLog = z.infer<typeof ConsoleLogSchema>;

export const GlobalSettingsSchema = z.object({
  prefix: z.string().trim().min(1).default('!'),
  targetBotId: z.string().trim().min(1).default('429457053791158281'),
  sotanoBotId: z.string().trim().default(''),
  allowedBotIds: z.array(z.string().trim().min(1)).default(['429457053791158281']),
  typingDelayMinMs: z.number().int().nonnegative().default(450),
  typingDelayMaxMs: z.number().int().nonnegative().default(1250),
  commandJitterSec: z.number().finite().nonnegative().default(2),
  captchaSoundEnabled: z.boolean().default(true),
  browserNotificationsEnabled: z.boolean().default(false),
});

export type GlobalSettings = z.infer<typeof GlobalSettingsSchema>;

export const SpacemanConfigSchema = z.object({
  targetMultiplier: z.number().finite().min(1.01).default(1.5),
  cashoutButtonKeywords: z
    .array(z.string().trim().min(1))
    .default(['retirar', 'cobrar', 'saltar', 'cashout']),
  cashoutCustomId: z.string().trim().default(''),
});

export type SpacemanConfig = z.infer<typeof SpacemanConfigSchema>;

export const BlackjackConfigSchema = z.object({
  standOn: z.number().int().min(12).max(21).default(17),
  hitKeywords: z.array(z.string().trim().min(1)).default(['pedir', 'carta', 'hit']),
  standKeywords: z.array(z.string().trim().min(1)).default(['plantarse', 'quedarse', 'stand']),
  hitCustomId: z.string().trim().default(''),
  standCustomId: z.string().trim().default(''),
  useBasicStrategy: z.boolean().default(true),
});

export type BlackjackConfig = z.infer<typeof BlackjackConfigSchema>;

export const FootballChoiceSchema = z.enum(['local', 'visitante', 'empate', 'random']);
export type FootballChoice = z.infer<typeof FootballChoiceSchema>;

export const FootballButtonKeywordsSchema = z.object({
  local: z.array(z.string().trim().min(1)).default(['local', 'home', 'casa']),
  visitante: z.array(z.string().trim().min(1)).default(['visitante', 'away', 'visita']),
  empate: z.array(z.string().trim().min(1)).default(['empate', 'draw', 'tie']),
});

export const FootballConfigSchema = z.object({
  choice: FootballChoiceSchema.default('local'),
  useCommandArg: z.boolean().default(false),
  buttonKeywords: FootballButtonKeywordsSchema.default({}),
});

export type FootballConfig = z.infer<typeof FootballConfigSchema>;

export const RuletaBetTypeSchema = z.enum(['rojo', 'negro', 'verde', 'par', 'impar', 'custom']);
export type RuletaBetType = z.infer<typeof RuletaBetTypeSchema>;

export const RuletaButtonKeywordsSchema = z.object({
  rojo: z.array(z.string().trim().min(1)).default(['rojo', 'red']),
  negro: z.array(z.string().trim().min(1)).default(['negro', 'black']),
  verde: z.array(z.string().trim().min(1)).default(['verde', 'green', '0']),
  par: z.array(z.string().trim().min(1)).default(['par', 'even']),
  impar: z.array(z.string().trim().min(1)).default(['impar', 'odd']),
});

export const RuletaConfigSchema = z.object({
  betType: RuletaBetTypeSchema.default('rojo'),
  customArg: z.string().trim().default(''),
  useButtons: z.boolean().default(true),
  buttonKeywords: RuletaButtonKeywordsSchema.default({}),
});

export type RuletaConfig = z.infer<typeof RuletaConfigSchema>;

export const CasinoConfigSchema = z
  .object({
    betAmount: z
      .number()
      .int()
      .min(CASINO_MIN_BET, `La apuesta mínima es ${CASINO_MIN_BET} Sotcoins`)
      .max(CASINO_MAX_BET, `La apuesta máxima es ${CASINO_MAX_BET} Sotcoins`)
      .default(100),
    maxBet: z
      .number()
      .int()
      .min(CASINO_MIN_BET)
      .max(CASINO_MAX_BET, `maxBet no puede superar ${CASINO_MAX_BET}`)
      .default(CASINO_MAX_BET),
    stopLossLimit: z.number().int().nonnegative().default(5000),
    cooldownBetweenGamesSec: z.number().finite().nonnegative().default(15),
    spaceman: SpacemanConfigSchema.default({}),
    blackjack: BlackjackConfigSchema.default({}),
    football: FootballConfigSchema.default({}),
    ruleta: RuletaConfigSchema.default({}),
  })
  .refine((cfg) => cfg.betAmount <= cfg.maxBet, {
    message: 'betAmount cannot exceed maxBet',
    path: ['betAmount'],
  });

export type CasinoConfig = z.infer<typeof CasinoConfigSchema>;

export const SotanoEconomyConfigSchema = z.object({
  autoDepositEnabled: z.boolean().default(false),
  keepWalletReserve: z.number().int().nonnegative().default(0),
});

export type SotanoEconomyConfig = z.infer<typeof SotanoEconomyConfigSchema>;

/**
 * Persisted application state.
 * Note: `logs` is intentionally NOT part of AppState and is never persisted to disk.
 */
export const AppStateSchema = z
  .object({
    version: z.number().int().positive().default(APP_STATE_VERSION),
    updatedAt: z.string().datetime().default(() => new Date().toISOString()),
    dryRun: z.boolean().default(false),
    serviceAutoStart: z.boolean().default(true),
    settings: GlobalSettingsSchema.default({}),
    accounts: z
      .array(AccountProfileSchema)
      .max(MAX_ACCOUNTS, `Maximum of ${MAX_ACCOUNTS} accounts supported`)
      .default([]),
    commands: z.array(BotCommandSchema).default([]),
    golem: GolemConfigSchema.default({}),
    autoRepair: AutoRepairConfigSchema.default({}),
    extraLife: ExtraLifeConfigSchema.default({}),
    casino: CasinoConfigSchema.default({}),
    sotanoEconomy: SotanoEconomyConfigSchema.default({}),
  })
  .refine(
    (state) => {
      const ids = state.accounts.map((account) => account.id);
      return new Set(ids).size === ids.length;
    },
    {
      message: 'Account IDs must be unique',
      path: ['accounts'],
    },
  );

export type AppState = z.infer<typeof AppStateSchema>;

export const AppStateBackupSchema = z.object({
  format: z.literal('sotano-backup'),
  version: z.number().int().positive(),
  exportedAt: z.string().datetime(),
  includesSecrets: z.literal(false),
  state: AppStateSchema,
});

export type AppStateBackup = z.infer<typeof AppStateBackupSchema>;

export function createDefaultAppState(): AppState {
  return AppStateSchema.parse({
    version: APP_STATE_VERSION,
    updatedAt: new Date().toISOString(),
    accounts: [],
    commands: [],
    golem: {},
    autoRepair: {},
    extraLife: {},
  });
}
