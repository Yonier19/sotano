/**
 * Redacts Discord tokens, Authorization headers, API keys, and sensitive key/value pairs
 * before diagnostic reports are stored, returned over HTTP/WS, or copied to clipboard.
 */

const DISCORD_MFA_TOKEN_REGEX = /\bmfa\.[A-Za-z0-9_-]{20,}\b/g;
const DISCORD_TOKEN_REGEX = /\b[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{5,12}\.[A-Za-z0-9_-]{20,}\b/g;
const AUTH_HEADER_LINE_REGEX =
  /(\bauthorization\b\s*[:=]\s*)(?:(?:Bearer|Bot|Basic)\s+)?["']?([^\s"',;}\r\n]+)["']?/gi;
const JSON_AUTH_OR_SECRET_REGEX =
  /("(?:authorization|token|api[_-]?key|secret|master[_-]?key|access[_-]?token|password)"\s*:\s*")([^"]+)(")/gi;
const KV_SECRET_REGEX =
  /(\b(?:SOTANO_MASTER_KEY|DISCORD_TOKEN|API_KEY|api_key|apiKey|token|secret)\b\s*[:=]\s*)["']?([^\s"',;}\r\n]+)["']?/gi;
const KNOWN_API_KEY_REGEX =
  /\b(?:sk-[A-Za-z0-9_-]{16,}|AIza[0-9A-Za-z_-]{20,}|ghp_[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{16,}|AKIA[0-9A-Z]{16})\b/g;

export function sanitizeDiagnosticText(input: string): string {
  if (!input) return input;
  return input
    .replace(DISCORD_MFA_TOKEN_REGEX, '[REDACTED_DISCORD_TOKEN]')
    .replace(DISCORD_TOKEN_REGEX, '[REDACTED_DISCORD_TOKEN]')
    .replace(JSON_AUTH_OR_SECRET_REGEX, '$1[REDACTED]$3')
    .replace(AUTH_HEADER_LINE_REGEX, '$1[REDACTED]')
    .replace(KNOWN_API_KEY_REGEX, '[REDACTED_API_KEY]')
    .replace(KV_SECRET_REGEX, '$1[REDACTED]');
}

const SENSITIVE_KEY_REGEX =
  /^(?:authorization|token|api[_-]?key|secret|master[_-]?key|access[_-]?token|password)$/i;

export function sanitizeDiagnosticValue<T>(value: T): T {
  if (typeof value === 'string') {
    return sanitizeDiagnosticText(value) as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeDiagnosticValue(item)) as T;
  }
  if (value !== null && typeof value === 'object') {
    const output: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_KEY_REGEX.test(key)) {
        output[key] = '[REDACTED]';
      } else {
        output[key] = sanitizeDiagnosticValue(val);
      }
    }
    return output as T;
  }
  return value;
}

export class DiagnosticSanitizer {
  sanitizeText(text: string): string {
    return sanitizeDiagnosticText(text);
  }

  sanitizeObject<T>(value: T): T {
    return sanitizeDiagnosticValue(value);
  }
}
