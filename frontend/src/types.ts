export interface AccountCommandOverride {
  enabled?: boolean;
  commandText?: string;
  intervalSec?: number;
  channelId?: string;
}

export interface BotCommand {
  id: string;
  name: string;
  commandText: string;
  category?: string;
  botTarget?: string;
  intervalSec: number;
  enabled: boolean;
  autoConfirmButton: boolean;
  buttonKeywords: string[];
  buttonCustomIds: string[];
  chainAfterId: string | null;
  chainDelayMinSec: number;
  chainDelayMaxSec: number;
}

export interface AccountProfile {
  id: string;
  alias: string;
  channelId: string;
  enabled: boolean;
  isDonor: boolean;
  pausedByCaptcha: boolean;
  commandOverrides: Record<string, AccountCommandOverride>;
  customCommands: BotCommand[];
}

export interface PublicAccount extends AccountProfile {
  hasToken: boolean;
}

export interface GolemConfig {
  enabled: boolean;
  channelId: string;
  checkIntervalMin: number;
  mineGolemCommand: string;
  fishGolemCommand: string;
  collectThresholdCount: number;
  collectThresholdPercent: number;
  autoReactivate: boolean;
  keywords: string[];
  buttonKeywords: string[];
  buttonCustomIds: string[];
  cooldownSec: number;
  accountIds: string[];
}

export interface AutoRepairConfig {
  enabled: boolean;
  commandText: string;
  mineThreshold: number;
  triggerKeywords: string[];
  cooldownSec: number;
  autoConfirmButton: boolean;
  buttonKeywords: string[];
  buttonCustomIds: string[];
}

export interface ExtraLifeConfig {
  enabled: boolean;
  commandText: string;
  fallbackCommandText: string;
  autoBuy: boolean;
  buyCommandText: string;
  triggerKeywords: string[];
  cooldownSec: number;
  autoConfirmButton: boolean;
  buttonKeywords: string[];
  buttonCustomIds: string[];
}

export interface GlobalSettings {
  prefix: string;
  targetBotId: string;
  sotanoBotId: string;
  allowedBotIds: string[];
  typingDelayMinMs: number;
  typingDelayMaxMs: number;
  commandJitterSec: number;
  captchaSoundEnabled: boolean;
  browserNotificationsEnabled: boolean;
}

export interface SpacemanConfig {
  targetMultiplier: number;
  cashoutButtonKeywords: string[];
  cashoutCustomId: string;
}

export interface BlackjackConfig {
  standOn: number;
  hitKeywords: string[];
  standKeywords: string[];
  hitCustomId: string;
  standCustomId: string;
  useBasicStrategy: boolean;
}

export type FootballChoice = 'local' | 'visitante' | 'empate' | 'random';

export interface FootballConfig {
  choice: FootballChoice;
  useCommandArg: boolean;
  buttonKeywords: {
    local: string[];
    visitante: string[];
    empate: string[];
  };
}

export type RuletaBetType = 'rojo' | 'negro' | 'verde' | 'par' | 'impar' | 'custom';

export interface RuletaConfig {
  betType: RuletaBetType;
  customArg: string;
  useButtons: boolean;
  buttonKeywords: {
    rojo: string[];
    negro: string[];
    verde?: string[];
    par: string[];
    impar: string[];
  };
}

export interface CasinoConfig {
  betAmount: number;
  maxBet: number;
  stopLossLimit: number;
  cooldownBetweenGamesSec: number;
  spaceman: SpacemanConfig;
  blackjack: BlackjackConfig;
  football: FootballConfig;
  ruleta: RuletaConfig;
}

export type CasinoGameId = 'spaceman' | 'blackjack' | 'football' | 'ruleta';

export interface CasinoGameStats {
  played: number;
  wins: number;
  losses: number;
  draws: number;
  netBalance: number;
}

export interface CasinoSessionSummary {
  gamesPlayed: number;
  wins: number;
  losses: number;
  draws: number;
  totalWagered: number;
  totalReturned: number;
  netBalance: number;
  byGame: Record<CasinoGameId, CasinoGameStats>;
  byAccount: Record<
    string,
    {
      gamesPlayed: number;
      wins: number;
      losses: number;
      draws: number;
      netBalance: number;
    }
  >;
  lastUpdatedAt: string;
}

export interface SotanoEconomyConfig {
  autoDepositEnabled: boolean;
  keepWalletReserve: number;
}

export interface SotanoBalanceState {
  wallet: number;
  bank: number;
  total: number;
  initialTotal: number | null;
  lastUpdatedAt: string | null;
  sessionEarned: number;
}

export type SotanoBalancesMap = Record<string, SotanoBalanceState>;

export interface AppState {
  version: number;
  updatedAt: string;
  dryRun: boolean;
  serviceAutoStart?: boolean;
  settings: GlobalSettings;
  accounts: AccountProfile[];
  commands: BotCommand[];
  golem: GolemConfig;
  autoRepair: AutoRepairConfig;
  extraLife: ExtraLifeConfig;
  casino: CasinoConfig;
  sotanoEconomy: SotanoEconomyConfig;
}

export type ConsoleLogLevel = 'debug' | 'info' | 'warn' | 'error' | 'success';

export interface ConsoleLog {
  id: string;
  timestamp: number;
  level: ConsoleLogLevel;
  source: string;
  accountId?: string;
  commandId?: string;
  message: string;
  metadata?: Record<string, unknown>;
}

export type ConnectionState = 'IDLE' | 'CONNECTING' | 'CONNECTED';

export interface AccountEngineStatus {
  accountId: string;
  running: boolean;
  connectionState: ConnectionState;
  dryRun: boolean;
  pausedByCaptcha: boolean;
  reconnectAttempts: number;
  hasSessionId: boolean;
}

export type ScheduleSnapshot = Record<string, Record<string, number>>;

export type DiagnosticIncidentKind = 'ERROR' | 'MISSING_FEATURE' | 'UNHANDLED';

export interface DiagnosticIncident {
  fingerprint: string;
  kind: DiagnosticIncidentKind;
  source: string;
  title: string;
  detail: string;
  accountId?: string;
  commandId?: string;
  count: number;
  firstSeenAt: string;
  lastSeenAt: string;
  sample?: Record<string, unknown>;
}

export interface CaptchaButtonSnapshot {
  label: string;
  customId?: string;
  style?: number;
  disabled?: boolean;
  emoji?: string;
}

export interface CaptchaAlert {
  accountId: string;
  alias: string;
  channelId: string;
  messageId: string;
  excerpt: string;
  fullText?: string;
  imageUrl?: string | null;
  buttons?: CaptchaButtonSnapshot[];
  timestamp: number;
}

export interface StateEnvelope {
  state: AppState;
  accounts: PublicAccount[];
  tokenStatusByAccountId: Record<string, boolean>;
  mineCountByAccountId: Record<string, number>;
  serviceRunning: boolean;
  engineStatuses: AccountEngineStatus[];
  casinoStats?: CasinoSessionSummary;
  sotanoBalances?: SotanoBalancesMap;
}

export interface ToggleBotResponse extends StateEnvelope {
  ok: boolean;
  botTarget: string;
  enabled: boolean;
  updatedCount: number;
  affectedCommandIds: string[];
}

export type UserRole = 'admin' | 'user';

export interface AuthUser {
  id: string;
  username: string;
  email?: string;
  role: UserRole;
  createdAt: string;
  lastActivityAt?: string;
}

export interface AuthMeResponse {
  authenticated: boolean;
  user: AuthUser | null;
  hasUsers: boolean;
}

export interface AuthSessionResponse extends StateEnvelope {
  ok: boolean;
  token: string;
  user: AuthUser;
}

export interface PresetMetadata {
  code: string;
  name: string;
  createdAt: string;
  createdByUsername?: string;
  includesSecrets: false;
  commandCount?: number;
}

export interface PresetShareResponse {
  ok: boolean;
  code: string;
  preset: PresetMetadata;
}

export interface PresetImportResponse extends StateEnvelope {
  ok: boolean;
  code: string;
  preset: PresetMetadata;
}

export type MinigameType = 'trivia' | 'emoji' | 'pelicula' | 'anime';
export type MinigameDictionary = Record<MinigameType, Record<string, string>>;

export interface MinigameDictionaryResponse {
  ok?: boolean;
  dictionary: MinigameDictionary;
  filePath?: string;
}

export interface MinigameCategoryResponse {
  ok?: boolean;
  category: MinigameType;
  entries: Record<string, string>;
  count?: number;
  dictionary?: MinigameDictionary;
}

export interface PendingMinigameQuestion {
  id: string;
  category: MinigameType;
  questionText: string;
  channelId: string;
  accountId: string;
  messageId: string;
  detectedAt: string;
  buttons?: Array<{ label?: string; custom_id?: string }>;
}

export interface LearnAndReplyResponse {
  ok: boolean;
  category: MinigameType;
  questionText: string;
  answer: string;
  dryRun: boolean;
  entries: Record<string, string>;
  dictionary: MinigameDictionary;
}

export interface AdminUserSummary {
  id: string;
  username: string;
  email?: string;
  role: UserRole;
  createdAt: string;
  lastActivityAt: string;
  totalDiscordAccounts: number;
  activeDiscordAccounts: number;
  gatewayStates: Array<{
    accountId: string;
    alias: string;
    enabled: boolean;
    pausedByCaptcha: boolean;
    running: boolean;
    connectionState: ConnectionState;
  }>;
}

export interface AdminCommandAuditRow {
  accountId: string;
  accountAlias: string;
  commandId: string;
  commandName: string;
  commandText: string;
  botTarget: string;
  enabled: boolean;
  intervalSec: number;
  lastExecutedAt: number | null;
  nextRunAt: number | null;
  successCount: number;
  failureCount: number;
  buttonsConfirmedCount: number;
  lastStatus: string | null;
  lastReason: string | null;
}

export interface AdminUsersResponse {
  users: AdminUserSummary[];
  totalUsers: number;
  totalActiveAccounts: number;
}

export interface AdminRecentActivityItem {
  id: string;
  timestamp: number;
  level: ConsoleLogLevel;
  source: string;
  accountId?: string;
  message: string;
}

export interface AdminOverviewResponse {
  generatedAt: string;
  serviceRunning: boolean;
  dryRun: boolean;
  users: AdminUserSummary[];
  commandAudit: AdminCommandAuditRow[];
  recentActivity?: AdminRecentActivityItem[];
  metrics: {
    totalUsers: number;
    totalDiscordAccounts: number;
    activeDiscordAccounts: number;
    connectedGatewayAccounts?: number;
    totalCommandsTracked: number;
    totalCommandsExecuted: number;
    totalSuccess: number;
    totalFailures: number;
    totalButtonsConfirmed: number;
    diagnosticIncidents: number;
  };
}

export interface AdminReportResponse {
  generatedAt: string;
  json: AdminOverviewResponse;
  markdown: string;
}

export interface DiagnosticsResponse {
  incidents: DiagnosticIncident[];
  markdown: string;
  terminal3: string;
}

export interface ToastMessage {
  id: string;
  kind: 'success' | 'error' | 'info' | 'warn';
  text: string;
}

export type NavTab = 'home' | 'commands' | 'console' | 'settings' | 'admin';
