import type {
  AccountCommandOverride,
  AccountProfile,
  AutoRepairConfig,
  BotCommand,
  CasinoConfig,
  CasinoSessionSummary,
  DiagnosticsResponse,
  ExtraLifeConfig,
  GlobalSettings,
  GolemConfig,
  SotanoBalanceState,
  SotanoEconomyConfig,
  StateEnvelope,
} from './types';

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, {
    headers: {
      'Content-Type': 'application/json',
      ...(init?.headers ?? {}),
    },
    ...init,
  });

  if (!response.ok) {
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
};
