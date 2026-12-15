import { EventEmitter } from 'node:events';
import { isIrrelevantSotanoText } from '../commands/minigames/sotanoMessageFilter.js';
import { DiagnosticSanitizer } from './diagnosticSanitizer.js';

export type DiagnosticIncidentKind = 'ERROR' | 'MISSING_FEATURE' | 'UNHANDLED';

export interface DiagnosticIncidentInput {
  kind: DiagnosticIncidentKind;
  source: string;
  title: string;
  detail: string;
  accountId?: string;
  commandId?: string;
  sample?: Record<string, unknown>;
}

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

export interface DiagnosticEngineEvents {
  incident: (incident: DiagnosticIncident) => void;
  change: (incidents: DiagnosticIncident[]) => void;
}

function buildFingerprint(kind: DiagnosticIncidentKind, source: string, title: string): string {
  return `${kind}::${source.trim().toLowerCase()}::${title.trim().toLowerCase()}`;
}

/**
 * Deduplicates runtime ERROR, MISSING_FEATURE, and UNHANDLED incidents,
 * sanitizes all payloads, and compiles both Markdown and compact Terminal 3 reports.
 */
export class DiagnosticEngine extends EventEmitter {
  private readonly incidents = new Map<string, DiagnosticIncident>();
  private readonly sanitizer: DiagnosticSanitizer;

  constructor(sanitizer: DiagnosticSanitizer = new DiagnosticSanitizer()) {
    super();
    this.sanitizer = sanitizer;
  }

  recordIncident(input: DiagnosticIncidentInput): DiagnosticIncident {
    const cleanSource = this.sanitizer.sanitizeText(input.source.trim());
    const cleanTitle = this.sanitizer.sanitizeText(input.title.trim());
    const cleanDetail = this.sanitizer.sanitizeText(input.detail.trim());
    const cleanSample =
      input.sample !== undefined ? this.sanitizer.sanitizeObject(input.sample) : undefined;

    const sampleText =
      cleanSample !== undefined
        ? (() => {
            try {
              return JSON.stringify(cleanSample);
            } catch {
              return '';
            }
          })()
        : '';
    const combinedText = [cleanTitle, cleanDetail, sampleText].filter(Boolean).join('\n');
    const isSotanoNoiseCandidate =
      input.kind === 'UNHANDLED' ||
      input.kind === 'MISSING_FEATURE' ||
      /minigame|sotano|missionmanager|event-listener/i.test(cleanSource);

    if (isSotanoNoiseCandidate && isIrrelevantSotanoText(combinedText)) {
      const nowIso = new Date().toISOString();
      return {
        fingerprint: buildFingerprint(input.kind, cleanSource, cleanTitle),
        kind: input.kind,
        source: cleanSource,
        title: cleanTitle,
        detail: cleanDetail,
        accountId: input.accountId,
        commandId: input.commandId,
        count: 0,
        firstSeenAt: nowIso,
        lastSeenAt: nowIso,
        sample: cleanSample,
      };
    }

    const fingerprint = buildFingerprint(input.kind, cleanSource, cleanTitle);
    const nowIso = new Date().toISOString();
    const existing = this.incidents.get(fingerprint);

    let result: DiagnosticIncident;
    if (existing) {
      result = {
        ...existing,
        detail: cleanDetail || existing.detail,
        accountId: input.accountId ?? existing.accountId,
        commandId: input.commandId ?? existing.commandId,
        count: existing.count + 1,
        lastSeenAt: nowIso,
        sample: cleanSample ?? existing.sample,
      };
    } else {
      result = {
        fingerprint,
        kind: input.kind,
        source: cleanSource,
        title: cleanTitle,
        detail: cleanDetail,
        accountId: input.accountId,
        commandId: input.commandId,
        count: 1,
        firstSeenAt: nowIso,
        lastSeenAt: nowIso,
        sample: cleanSample,
      };
    }

    this.incidents.set(fingerprint, result);
    const snapshot = this.getIncidents();
    this.emit('incident', structuredClone(result));
    this.emit('change', snapshot);
    return structuredClone(result);
  }

  recordError(
    source: string,
    title: string,
    detail: string,
    extra?: { accountId?: string; commandId?: string; sample?: Record<string, unknown> },
  ): DiagnosticIncident {
    return this.recordIncident({
      kind: 'ERROR',
      source,
      title,
      detail,
      ...extra,
    });
  }

  recordMissingFeature(
    source: string,
    title: string,
    detail: string,
    extra?: { accountId?: string; commandId?: string; sample?: Record<string, unknown> },
  ): DiagnosticIncident {
    return this.recordIncident({
      kind: 'MISSING_FEATURE',
      source,
      title,
      detail,
      ...extra,
    });
  }

  recordUnhandled(
    source: string,
    title: string,
    detail: string,
    extra?: { accountId?: string; commandId?: string; sample?: Record<string, unknown> },
  ): DiagnosticIncident {
    return this.recordIncident({
      kind: 'UNHANDLED',
      source,
      title,
      detail,
      ...extra,
    });
  }

  getIncidents(): DiagnosticIncident[] {
    return Array.from(this.incidents.values())
      .sort((a, b) => b.lastSeenAt.localeCompare(a.lastSeenAt))
      .map((item) => structuredClone(item));
  }

  get size(): number {
    return this.incidents.size;
  }

  clear(): void {
    this.incidents.clear();
    this.emit('change', []);
  }

  generateMarkdownReport(): string {
    const items = this.getIncidents();
    const counts = {
      ERROR: items.filter((i) => i.kind === 'ERROR').length,
      MISSING_FEATURE: items.filter((i) => i.kind === 'MISSING_FEATURE').length,
      UNHANDLED: items.filter((i) => i.kind === 'UNHANDLED').length,
    };

    const lines: string[] = [
      '# Sótano — Reporte de Diagnóstico',
      '',
      `- Generado: ${new Date().toISOString()}`,
      `- Incidentes únicos: ${items.length} (ERROR: ${counts.ERROR}, MISSING_FEATURE: ${counts.MISSING_FEATURE}, UNHANDLED: ${counts.UNHANDLED})`,
      '',
    ];

    if (items.length === 0) {
      lines.push('_Sin incidentes registrados._');
      return this.sanitizer.sanitizeText(lines.join('\n'));
    }

    lines.push('| Tipo | Origen | Título | Repeticiones | Última vez |');
    lines.push('| --- | --- | --- | ---: | --- |');
    for (const item of items) {
      lines.push(
        `| \`${item.kind}\` | \`${item.source}\` | ${item.title} | ${item.count} | ${item.lastSeenAt} |`,
      );
    }

    lines.push('', '## Detalles');
    for (const item of items) {
      lines.push(
        '',
        `### [${item.kind}] ${item.source} — ${item.title} (x${item.count})`,
        `- Cuenta: \`${item.accountId ?? 'n/a'}\` | Comando: \`${item.commandId ?? 'n/a'}\``,
        `- Detalle: ${item.detail}`,
      );
      if (item.sample) {
        lines.push('```json', JSON.stringify(item.sample, null, 2), '```');
      }
    }

    return this.sanitizer.sanitizeText(lines.join('\n'));
  }

  /**
   * Generates the compact "Terminal 3" diagnostic format optimized for quick triage/copy-paste.
   */
  generateTerminal3Report(): string {
    const items = this.getIncidents();
    const errCount = items.filter((i) => i.kind === 'ERROR').length;
    const featCount = items.filter((i) => i.kind === 'MISSING_FEATURE').length;
    const unhCount = items.filter((i) => i.kind === 'UNHANDLED').length;

    const header = `[TERMINAL 3 | SOTANO] unique=${items.length} ERR=${errCount} FEAT=${featCount} UNH=${unhCount}`;
    if (items.length === 0) {
      return `${header}\nSTATUS: CLEAN`;
    }

    const body = items.map((item, index) => {
      const scope = [
        item.accountId ? `acc=${item.accountId}` : null,
        item.commandId ? `cmd=${item.commandId}` : null,
      ]
        .filter(Boolean)
        .join(' ');
      const compactDetail = item.detail.replace(/\s+/g, ' ').slice(0, 800);
      return `${index + 1}. [${item.kind} x${item.count}] ${item.source} :: ${item.title}${
        scope ? ` (${scope})` : ''
      } -> ${compactDetail}`;
    });

    return this.sanitizer.sanitizeText([header, ...body].join('\n'));
  }

  override on<K extends keyof DiagnosticEngineEvents>(
    eventName: K,
    listener: DiagnosticEngineEvents[K],
  ): this {
    return super.on(eventName, listener);
  }

  override off<K extends keyof DiagnosticEngineEvents>(
    eventName: K,
    listener: DiagnosticEngineEvents[K],
  ): this {
    return super.off(eventName, listener);
  }
}
