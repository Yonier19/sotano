import { describe, expect, it } from 'vitest';
import { DiagnosticEngine } from './diagnosticEngine.js';
import { DiagnosticSanitizer, sanitizeDiagnosticText } from './diagnosticSanitizer.js';

describe('DiagnosticSanitizer', () => {
  it('redacts Discord tokens, Authorization headers, and API keys from text and objects', () => {
    const fakeDiscordToken = [
      'MTIzNDU2Nzg5MDEyMzQ1Njc4',
      'GhIjKl',
      'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789',
    ].join('.');
    const fakeMfaToken = ['mfa', 'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789'].join('.');
    const fakeApiKey = ['sk', 'proj', '1234567890abcdefghijklmnop'].join('-');

    const rawText = [
      `Authorization: Bearer ${fakeDiscordToken}`,
      `Header Authorization: ${fakeMfaToken}`,
      `api_key=${fakeApiKey}`,
      `SOTANO_MASTER_KEY=supersecretmasterkeyvalue12345`,
    ].join('\n');

    const cleaned = sanitizeDiagnosticText(rawText);
    expect(cleaned).not.toContain(fakeDiscordToken);
    expect(cleaned).not.toContain(fakeMfaToken);
    expect(cleaned).not.toContain(fakeApiKey);
    expect(cleaned).not.toContain('supersecretmasterkeyvalue12345');
    expect(cleaned).toContain('[REDACTED');

    const sanitizer = new DiagnosticSanitizer();
    const cleanedObj = sanitizer.sanitizeObject({
      headers: {
        Authorization: fakeDiscordToken,
        'Content-Type': 'application/json',
      },
      token: fakeMfaToken,
      nested: {
        note: `Leaked key ${fakeApiKey}`,
      },
    });

    expect(cleanedObj.headers.Authorization).toBe('[REDACTED]');
    expect(cleanedObj.token).toBe('[REDACTED]');
    expect(cleanedObj.headers['Content-Type']).toBe('application/json');
    expect(cleanedObj.nested.note).not.toContain(fakeApiKey);
  });
});

describe('DiagnosticEngine', () => {
  it('deduplicates ERROR, MISSING_FEATURE, and UNHANDLED incidents and generates Markdown & Terminal 3 reports', () => {
    const engine = new DiagnosticEngine();
    const fakeToken = [
      'OTk5ODg4Nzc3NjY2NTU1NDQ0',
      'XyZaBc',
      'MnOpQrStUvWxYz0123456789abcdefghij',
    ].join('.');

    engine.recordError('gateway', 'HTTP 401 Unauthorized', `Authorization: ${fakeToken}`, {
      accountId: 'acc-1',
    });
    engine.recordError('gateway', 'HTTP 401 Unauthorized', `Authorization: ${fakeToken}`, {
      accountId: 'acc-1',
    });
    engine.recordUnhandled('missionManager', 'Unknown button nk:mystery:1', 'Button not recognized', {
      accountId: 'acc-1',
    });
    engine.recordMissingFeature('pet', 'Zone ex_5', 'New expedition zone detected');

    const incidents = engine.getIncidents();
    expect(incidents).toHaveLength(3);

    const authError = incidents.find((i) => i.title === 'HTTP 401 Unauthorized');
    expect(authError?.count).toBe(2);
    expect(authError?.detail).not.toContain(fakeToken);

    const markdown = engine.generateMarkdownReport();
    expect(markdown).toContain('# Sótano — Reporte de Diagnóstico');
    expect(markdown).toContain('HTTP 401 Unauthorized');
    expect(markdown).toContain('x2');
    expect(markdown).not.toContain(fakeToken);

    const terminal3 = engine.generateTerminal3Report();
    expect(terminal3).toContain('[TERMINAL 3 | SOTANO]');
    expect(terminal3).toContain('unique=3 ERR=1 FEAT=1 UNH=1');
    expect(terminal3).toContain('[ERROR x2]');
    expect(terminal3).toContain('[UNHANDLED x1]');
    expect(terminal3).toContain('[MISSING_FEATURE x1]');
    expect(terminal3).not.toContain(fakeToken);

    engine.clear();
    expect(engine.size).toBe(0);
    expect(engine.generateTerminal3Report()).toContain('STATUS: CLEAN');
  });
});
