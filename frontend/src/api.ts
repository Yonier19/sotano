import { Preferences } from '@capacitor/preferences';
import {
  getPersonalAppConfig,
  getStoredCustomServerUrl,
  isNativeCapacitorApp,
  resolveApiUrl,
  setCustomServerUrl,
} from './config/appConfig';
import type {
  AccountCommandOverride,
  AccountProfile,
  AdminOverviewResponse,
  AdminReportResponse,
  AdminUsersResponse,
  AuthMeResponse,
  AuthSessionResponse,
  AuthUser,
  AutoRepairConfig,
  BotCommand,
  CasinoConfig,
  CasinoSessionSummary,
  DiagnosticsResponse,
  ExtraLifeConfig,
  GlobalSettings,
  GolemConfig,
  LearnAndReplyResponse,
  MinigameCategoryResponse,
  MinigameDictionaryResponse,
  MinigameType,
  PendingMinigameQuestion,
  PresetImportResponse,
  PresetShareResponse,
  SotanoBalanceState,
  SotanoEconomyConfig,
  StateEnvelope,
  ToggleBotResponse,
  UserRole,
} from './types';

const AUTH_TOKEN_STORAGE_KEY = 'sotano_jwt_token';

export function getStoredAuthToken(): string | null {
  try {
    return window.localStorage.getItem(AUTH_TOKEN_STORAGE_KEY);
  } catch {
    return null;
  }
}

export function setStoredAuthToken(token: string | null): void {
  try {
    if (token) {
      window.localStorage.setItem(AUTH_TOKEN_STORAGE_KEY, token);
    } else {
      window.localStorage.removeItem(AUTH_TOKEN_STORAGE_KEY);
    }
  } catch {
    // Ignore storage errors in restricted environments
  }

  if (isNativeCapacitorApp()) {
    void (token
      ? Preferences.set({ key: AUTH_TOKEN_STORAGE_KEY, value: token })
      : Preferences.remove({ key: AUTH_TOKEN_STORAGE_KEY })
    ).catch(() => undefined);
  }
}

/**
 * Hydrates the persisted JWT token from Capacitor `Preferences` (Android SharedPreferences)
 * or `PERSONAL_APP_CONFIG.AUTO_LOGIN.jwtToken` when launching the native APK.
 */
export async function hydrateStoredAuthToken(): Promise<string | null> {
  const localToken = getStoredAuthToken();
  if (localToken) {
    if (isNativeCapacitorApp()) {
      void Preferences.set({ key: AUTH_TOKEN_STORAGE_KEY, value: localToken }).catch(() => undefined);
    }
    return localToken;
  }

  if (isNativeCapacitorApp()) {
    try {
      const { value } = await Preferences.get({ key: AUTH_TOKEN_STORAGE_KEY });
      if (value && value.trim().length > 0) {
        setStoredAuthToken(value.trim());
        return value.trim();
      }
    } catch {
      // Ignore Preferences error
    }
  }

  const personal = getPersonalAppConfig();
  const presetJwt = personal.AUTO_LOGIN?.enabled ? personal.AUTO_LOGIN.jwtToken?.trim() : '';
  if (presetJwt) {
    setStoredAuthToken(presetJwt);
    return presetJwt;
  }

  return null;
}

/**
 * Completely clears all persisted client session keys (`localStorage`, `sessionStorage`,
 * and Capacitor `Preferences` JWT) on logout or account switch so no previous user's data
 * ever remains visible, while preserving any custom Android server URL.
 */
export function clearAllClientSessionStorage(): void {
  const preservedServerUrl = getStoredCustomServerUrl();
  try {
    window.localStorage.clear();
  } catch {
    setStoredAuthToken(null);
  }
  try {
    window.sessionStorage.clear();
  } catch {
    // Ignore restricted sessionStorage
  }
  if (isNativeCapacitorApp()) {
    void Preferences.remove({ key: AUTH_TOKEN_STORAGE_KEY }).catch(() => undefined);
  }
  if (preservedServerUrl) {
    void setCustomServerUrl(preservedServerUrl);
  }
}

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const token = getStoredAuthToken();
  const authHeaders: Record<string, string> = token ? { Authorization: `Bearer ${token}` } : {};
  const resolvedUrl = resolveApiUrl(url);
  const response = await fetch(resolvedUrl, {
    headers: {
      'Content-Type': 'application/json',
      ...authHeaders,
      ...(init?.headers ?? {}),
    },
    ...init,
  });

  if (!response.ok) {
    if (response.status === 401 && token && !url.startsWith('/api/auth/login')) {
      setStoredAuthToken(null);
    }
    let message = `HTTP ${response.status}`;
    try {
      const errBody = (await response.json()) as { error?: string; details?: string };
      message = errBody.details ? `${errBody.error ?? 'Error'}: ${errBody.details}` : (errBody.error ?? message);
    } catch {
      // ignore json parse failure
    }
    throw new Error(message);
  }

  return (await response.json()) as T;
}

export const sotanoApi = {
  getState: () => requestJson<StateEnvelope>('/api/state'),

  startService: () => requestJson<StateEnvelope>('/api/service/start', { method: 'POST', body: '{}' }),
  stopService: () => requestJson<StateEnvelope>('/api/service/stop', { method: 'POST', body: '{}' }),
  setDryRun: (dryRun: boolean) =>
    requestJson<StateEnvelope>('/api/service/dry-run', {
      method: 'POST',
      body: JSON.stringify({ dryRun }),
    }),

  createAccount: (payload: AccountProfile & { token?: string }) =>
    requestJson('/api/accounts', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  updateAccount: (id: string, payload: AccountProfile & { token?: string }) =>
    requestJson(`/api/accounts/${encodeURIComponent(id)}`, {
      method: 'PUT',
      body: JSON.stringify(payload),
    }),

  deleteAccount: (id: string) =>
    requestJson(`/api/accounts/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    }),

  resumeAccountFromCaptcha: (id: string) =>
    requestJson(`/api/accounts/${encodeURIComponent(id)}/resume-captcha`, {
      method: 'POST',
      body: '{}',
    }),

  setAccountOverride: (accountId: string, commandId: string, override: AccountCommandOverride) =>
    requestJson(
      `/api/accounts/${encodeURIComponent(accountId)}/overrides/${encodeURIComponent(commandId)}`,
      {
        method: 'PUT',
        body: JSON.stringify(override),
      },
    ),

  deleteAccountOverride: (accountId: string, commandId: string) =>
    requestJson(
      `/api/accounts/${encodeURIComponent(accountId)}/overrides/${encodeURIComponent(commandId)}`,
      {
        method: 'DELETE',
      },
    ),

  upsertAccountCustomCommand: (accountId: string, command: BotCommand) =>
    requestJson(`/api/accounts/${encodeURIComponent(accountId)}/custom-commands`, {
      method: 'POST',
      body: JSON.stringify(command),
    }),

  deleteAccountCustomCommand: (accountId: string, commandId: string) =>
    requestJson(
      `/api/accounts/${encodeURIComponent(accountId)}/custom-commands/${encodeURIComponent(commandId)}`,
      {
        method: 'DELETE',
      },
    ),

  getDefaultCommands: () => requestJson<{ commands: BotCommand[] }>('/api/commands/defaults'),

  createGlobalCommand: (command: BotCommand) =>
    requestJson('/api/commands', {
      method: 'POST',
      body: JSON.stringify(command),
    }),

  updateGlobalCommand: (id: string, command: BotCommand) =>
    requestJson(`/api/commands/${encodeURIComponent(id)}`, {
      method: 'PUT',
      body: JSON.stringify(command),
    }),

  deleteGlobalCommand: (id: string) =>
    requestJson(`/api/commands/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    }),

  toggleBotMaster: (botTarget: string, enabled: boolean) =>
    requestJson<ToggleBotResponse>('/api/commands/toggle-bot', {
      method: 'POST',
      body: JSON.stringify({ botTarget, enabled }),
    }),

  updateGolemConfig: (config: GolemConfig) =>
    requestJson('/api/config/golem', {
      method: 'PUT',
      body: JSON.stringify(config),
    }),

  updateAutoRepairConfig: (config: AutoRepairConfig) =>
    requestJson('/api/config/auto-repair', {
      method: 'PUT',
      body: JSON.stringify(config),
    }),

  updateExtraLifeConfig: (config: ExtraLifeConfig) =>
    requestJson('/api/config/extra-life', {
      method: 'PUT',
      body: JSON.stringify(config),
    }),

  updateCasinoConfig: (config: CasinoConfig) =>
    requestJson('/api/config/casino', {
      method: 'PUT',
      body: JSON.stringify(config),
    }),

  resetCasinoStats: () =>
    requestJson<{ casinoStats: CasinoSessionSummary }>('/api/casino/stats/reset', {
      method: 'POST',
      body: '{}',
    }),

  updateSotanoEconomyConfig: (config: SotanoEconomyConfig) =>
    requestJson('/api/config/sotano-economy', {
      method: 'PUT',
      body: JSON.stringify(config),
    }),

  triggerManualSotanoBal: (accountId: string) =>
    requestJson<{ ok: boolean; accountId: string; balance: SotanoBalanceState }>(
      `/api/accounts/${encodeURIComponent(accountId)}/sotano-bal`,
      {
        method: 'POST',
        body: '{}',
      },
    ),

  runAccountCommandNow: (accountId: string, commandId: string, commandTextOverride?: string) =>
    requestJson<{
      ok: boolean;
      accountId: string;
      commandId: string;
      result: { status: string; message?: string };
    }>(
      `/api/accounts/${encodeURIComponent(accountId)}/commands/${encodeURIComponent(commandId)}/run-now`,
      {
        method: 'POST',
        body: JSON.stringify(
          commandTextOverride && commandTextOverride.trim().length > 0
            ? { commandTextOverride: commandTextOverride.trim() }
            : {},
        ),
      },
    ),

  updateGlobalSettings: (settings: GlobalSettings) =>
    requestJson('/api/config/settings', {
      method: 'PUT',
      body: JSON.stringify(settings),
    }),

  clearLogs: () => requestJson('/api/logs', { method: 'DELETE' }),

  getDiagnostics: () => requestJson<DiagnosticsResponse>('/api/diagnostics'),
  clearDiagnostics: () => requestJson('/api/diagnostics', { method: 'DELETE' }),

  exportBackup: () => requestJson<unknown>('/api/backup/export'),
  importBackup: (payload: unknown) =>
    requestJson('/api/backup/import', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  // --- Auth (JWT) ---
  getAuthMe: () => requestJson<AuthMeResponse>('/api/auth/me'),
  register: (payload: { username: string; password: string; email?: string }) =>
    requestJson<AuthSessionResponse>('/api/auth/register', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  login: (payload: { username: string; password: string }) =>
    requestJson<AuthSessionResponse>('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  logout: () =>
    requestJson<{ ok: boolean }>('/api/auth/logout', {
      method: 'POST',
      body: '{}',
    }),

  // --- Presets by Base62 Short Code ---
  sharePreset: (name?: string) =>
    requestJson<PresetShareResponse>('/api/presets/share', {
      method: 'POST',
      body: JSON.stringify(name ? { name } : {}),
    }),
  importPreset: (code: string) =>
    requestJson<PresetImportResponse>('/api/presets/import', {
      method: 'POST',
      body: JSON.stringify({ code: code.trim() }),
    }),

  // --- Editable Minigames / Trivia DB (`minigames-db.json`) & Live Learning ---
  getMinigameDictionary: () =>
    requestJson<MinigameDictionaryResponse>('/api/minigames/dictionary'),
  upsertMinigameDictionaryEntry: (payload: {
    type: MinigameType;
    question: string;
    answer: string;
    previousQuestion?: string;
  }) =>
    requestJson<MinigameDictionaryResponse>('/api/minigames/dictionary', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  deleteMinigameDictionaryEntry: (payload: { type: MinigameType; question: string }) =>
    requestJson<MinigameDictionaryResponse>('/api/minigames/dictionary', {
      method: 'DELETE',
      body: JSON.stringify(payload),
    }),
  getMinigameCategory: (category: MinigameType) =>
    requestJson<MinigameCategoryResponse>(`/api/minigames/${encodeURIComponent(category)}`),
  upsertMinigameCategoryEntry: (
    category: MinigameType,
    payload: { question: string; answer: string; previousQuestion?: string },
  ) =>
    requestJson<MinigameCategoryResponse>(`/api/minigames/${encodeURIComponent(category)}`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  deleteMinigameCategoryEntry: (category: MinigameType, question: string) =>
    requestJson<MinigameCategoryResponse>(`/api/minigames/${encodeURIComponent(category)}`, {
      method: 'DELETE',
      body: JSON.stringify({ question }),
    }),
  getPendingMinigameQuestions: () =>
    requestJson<{ pending: PendingMinigameQuestion[] }>('/api/minigames/pending'),
  learnAndReplyMinigame: (payload: {
    id?: string;
    category: MinigameType;
    questionText: string;
    answer: string;
    accountId: string;
    channelId?: string;
    messageId?: string;
  }) =>
    requestJson<LearnAndReplyResponse>('/api/minigames/learn-and-reply', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  // --- Admin Monitoring, Role Management & Documentation ---
  getAdminUsers: () => requestJson<AdminUsersResponse>('/api/admin/users'),
  updateAdminUserRole: (userId: string, role: UserRole) =>
    requestJson<{ ok: boolean; user: AuthUser }>(
      `/api/admin/users/${encodeURIComponent(userId)}/role`,
      {
        method: 'PATCH',
        body: JSON.stringify({ role }),
      },
    ),
  getAdminOverview: () => requestJson<AdminOverviewResponse>('/api/admin/overview'),
  getAdminReport: () => requestJson<AdminReportResponse>('/api/admin/report'),
};
