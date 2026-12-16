import { Capacitor } from '@capacitor/core';
import { Preferences } from '@capacitor/preferences';

export interface PersonalAutoLoginConfig {
  enabled: boolean;
  /** Optional admin username for automatic login on APK launch when no valid JWT is persisted yet. */
  username?: string;
  /** Optional admin password paired with `username` (stays strictly local & gitignored). */
  password?: string;
  /** Optional pre-issued JWT token to enter the Admin Dashboard immediately without re-logging in. */
  jwtToken?: string;
}

export interface PersonalAppConfig {
  /** Production Render backend URL (e.g. `https://farmea.onrender.com`). */
  API_BASE_URL: string;
  /** Production Render WebSocket URL (e.g. `wss://farmea.onrender.com/ws`). */
  WS_URL?: string;
  /** Optional local LAN fallback URL when testing on Wi-Fi (e.g. `http://192.168.1.50:3001`). */
  LOCAL_FALLBACK_URL?: string;
  /** Auto-login / persisted Admin JWT settings for personal APK builds. */
  AUTO_LOGIN?: PersonalAutoLoginConfig;
}

interface PersonalConfigModule {
  PERSONAL_APP_CONFIG?: Partial<PersonalAppConfig>;
  default?: Partial<PersonalAppConfig>;
}

const SERVER_URL_STORAGE_KEY = 'farmea_native_api_base_url';
const DEFAULT_RENDER_API_URL = 'https://farmea.onrender.com';

// Eager optional import: bundles local gitignored `personalAppConfig.ts` when building your personal APK,
// while remaining 100% build-safe on Render/CI where `personalAppConfig.ts` is absent.
const personalModules = import.meta.glob<PersonalConfigModule>('./personalAppConfig.ts', {
  eager: true,
});
const rawPersonalModule = Object.values(personalModules)[0];
const loadedPersonalConfig: Partial<PersonalAppConfig> =
  rawPersonalModule?.PERSONAL_APP_CONFIG ?? rawPersonalModule?.default ?? {};

let cachedCustomServerUrl: string | null = null;

export function normalizeServerBaseUrl(rawUrl: string | null | undefined): string {
  const trimmed = (rawUrl ?? '').trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  if (/^https?:\/\//i.test(trimmed)) {
    return trimmed;
  }
  return `https://${trimmed}`;
}

export function deriveWsUrlFromHttp(httpBaseUrl: string): string {
  const normalized = normalizeServerBaseUrl(httpBaseUrl);
  if (!normalized) return '';
  const wsBase = normalized.replace(/^https:\/\//i, 'wss://').replace(/^http:\/\//i, 'ws://');
  return wsBase.endsWith('/ws') ? wsBase : `${wsBase}/ws`;
}

export function isNativeCapacitorApp(): boolean {
  try {
    return Capacitor.isNativePlatform();
  } catch {
    return false;
  }
}

export function getPersonalAppConfig(): PersonalAppConfig {
  const envApiBase =
    typeof import.meta.env?.VITE_API_BASE_URL === 'string'
      ? import.meta.env.VITE_API_BASE_URL
      : '';
  const envWsUrl =
    typeof import.meta.env?.VITE_WS_URL === 'string' ? import.meta.env.VITE_WS_URL : '';

  const apiBaseUrl = normalizeServerBaseUrl(
    loadedPersonalConfig.API_BASE_URL || envApiBase || DEFAULT_RENDER_API_URL,
  );
  const wsUrl = (loadedPersonalConfig.WS_URL || envWsUrl || deriveWsUrlFromHttp(apiBaseUrl))
    .trim()
    .replace(/\/+$/, '');

  return {
    API_BASE_URL: apiBaseUrl,
    WS_URL: wsUrl,
    LOCAL_FALLBACK_URL: normalizeServerBaseUrl(loadedPersonalConfig.LOCAL_FALLBACK_URL),
    AUTO_LOGIN: loadedPersonalConfig.AUTO_LOGIN,
  };
}

export function getStoredCustomServerUrl(): string | null {
  if (cachedCustomServerUrl !== null) {
    return cachedCustomServerUrl || null;
  }
  try {
    const val = normalizeServerBaseUrl(window.localStorage.getItem(SERVER_URL_STORAGE_KEY));
    cachedCustomServerUrl = val;
    return val || null;
  } catch {
    return null;
  }
}

export async function hydrateNativeServerUrl(): Promise<string | null> {
  if (!isNativeCapacitorApp()) {
    return getStoredCustomServerUrl();
  }
  try {
    const { value } = await Preferences.get({ key: SERVER_URL_STORAGE_KEY });
    const normalized = normalizeServerBaseUrl(value);
    if (normalized) {
      cachedCustomServerUrl = normalized;
      try {
        window.localStorage.setItem(SERVER_URL_STORAGE_KEY, normalized);
      } catch {
        // Ignore storage error
      }
      return normalized;
    }
  } catch {
    // Ignore Preferences error in non-native environments
  }
  return getStoredCustomServerUrl();
}

export async function setCustomServerUrl(url: string | null): Promise<string> {
  const normalized = normalizeServerBaseUrl(url);
  cachedCustomServerUrl = normalized;
  try {
    if (normalized) {
      window.localStorage.setItem(SERVER_URL_STORAGE_KEY, normalized);
    } else {
      window.localStorage.removeItem(SERVER_URL_STORAGE_KEY);
    }
  } catch {
    // Ignore localStorage error
  }
  if (isNativeCapacitorApp()) {
    try {
      if (normalized) {
        await Preferences.set({ key: SERVER_URL_STORAGE_KEY, value: normalized });
      } else {
        await Preferences.remove({ key: SERVER_URL_STORAGE_KEY });
      }
    } catch {
      // Ignore Preferences error
    }
  }
  return normalized || getPersonalAppConfig().API_BASE_URL;
}

/**
 * Returns the active API origin:
 * - Inside Capacitor native APK: custom server override -> `PERSONAL_APP_CONFIG.API_BASE_URL` -> Render default.
 * - On standard web browser: custom override if explicitly set, otherwise `""` (relative same-origin / Vite proxy).
 */
export function getActiveApiBaseUrl(): string {
  const custom = getStoredCustomServerUrl();
  if (custom) return custom;
  if (isNativeCapacitorApp()) {
    return getPersonalAppConfig().API_BASE_URL;
  }
  const envApiBase =
    typeof import.meta.env?.VITE_API_BASE_URL === 'string'
      ? normalizeServerBaseUrl(import.meta.env.VITE_API_BASE_URL)
      : '';
  return envApiBase;
}

/**
 * Resolves an API path (e.g. `/api/state`) into an absolute URL inside Capacitor
 * or keeps it relative on standard web deployments.
 */
export function resolveApiUrl(pathOrUrl: string): string {
  if (/^https?:\/\//i.test(pathOrUrl)) {
    return pathOrUrl;
  }
  const base = getActiveApiBaseUrl();
  if (!base) {
    return pathOrUrl;
  }
  const normalizedPath = pathOrUrl.startsWith('/') ? pathOrUrl : `/${pathOrUrl}`;
  return `${base}${normalizedPath}`;
}

/**
 * Resolves the live WebSocket endpoint (`/ws?token=...`) for either Capacitor (Render `wss://...`)
 * or standard browser (`window.location.host`).
 */
export function resolveWsUrl(authToken: string): string {
  const custom = getStoredCustomServerUrl();
  const encoded = encodeURIComponent(authToken);

  if (custom) {
    return `${deriveWsUrlFromHttp(custom)}?token=${encoded}`;
  }

  if (isNativeCapacitorApp()) {
    const cfg = getPersonalAppConfig();
    const wsBase = (cfg.WS_URL || deriveWsUrlFromHttp(cfg.API_BASE_URL)).replace(/\/+$/, '');
    return `${wsBase}?token=${encoded}`;
  }

  const envWs =
    typeof import.meta.env?.VITE_WS_URL === 'string'
      ? import.meta.env.VITE_WS_URL.trim().replace(/\/+$/, '')
      : '';
  if (envWs) {
    return `${envWs}?token=${encoded}`;
  }

  const base = getActiveApiBaseUrl();
  if (base) {
    return `${deriveWsUrlFromHttp(base)}?token=${encoded}`;
  }

  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${protocol}//${window.location.host}/ws?token=${encoded}`;
}
