import { EventEmitter } from 'node:events';
import type { CommandContext } from '../core/commandContext.js';
import type { BotMessage, DiscordButtonComponent } from '../core/interactionHelper.js';
import type { MissionManager, MissionParseResult, ParsedMissionItem } from '../core/managers.js';
import type { DiagnosticEngine } from '../diagnostic/diagnosticEngine.js';

/**
 * Known Nekotina interactive flows that must NEVER be reported as UNHANDLED diagnostics.
 */
export const KNOWN_INTERACTION_FLOW_MARKERS = [
  'nk:repair-menu:',
  'nk:repair-refresh:',
  'petview.',
  'nk.pet-zones-menu.',
  'nk:pet-zone-send:',
] as const;

export function isKnownInteractionFlow(customId: string | undefined): boolean {
  if (!customId) return false;
  const lower = customId.toLowerCase();
  return KNOWN_INTERACTION_FLOW_MARKERS.some((marker) => lower.includes(marker));
}

export interface CaptchaAlert {
  accountId: string;
  alias: string;
  channelId: string;
  messageId: string;
  excerpt: string;
  timestamp: number;
}

export interface CaptchaDetectionResult {
  isCaptcha: boolean;
  isFalsePositive: boolean;
  reason?: string;
}

const FALSE_POSITIVE_CAPTCHA_PATTERNS = [
  /sin captcha/i,
  /no hay captcha/i,
  /captcha desactivad/i,
  /captcha resuelto/i,
  /verificaci[oó]n completada/i,
  /has superado el captcha/i,
  /ayuda.*captcha/i,
  /info.*captcha/i,
  /tutorial.*captcha/i,
  /tienda|shop|perfil de|inventario/i,
];

const REAL_CAPTCHA_PATTERNS = [
  /resuelve el captcha/i,
  /completa el captcha/i,
  /verificaci[oó]n (?:humana|antibot|anti-bot|de seguridad)/i,
  /demuestra que eres humano/i,
  /escribe el c[oó]digo (?:de la imagen|del captcha|que aparece)/i,
  /captcha requerido/i,
  /has sido pausado.*captcha/i,
  /anti-?bot.*(?:escribe|ingresa|selecciona|resuelve)/i,
];

/**
 * Detects real Nekotina captcha prompts while filtering common false positives
 * (help text, solved confirmations, shop/profile embeds, casual mentions).
 */
export function detectRealCaptcha(message: BotMessage): CaptchaDetectionResult {
  const parts: string[] = [];
  if (message.content) parts.push(message.content);
  for (const embed of message.embeds ?? []) {
    if (embed.title) parts.push(embed.title);
    if (embed.description) parts.push(embed.description);
    for (const field of embed.fields ?? []) {
      parts.push(field.name, field.value);
    }
    if (embed.footer?.text) parts.push(embed.footer.text);
  }
  const fullText = parts.join('\n').trim();
  if (!fullText) {
    return { isCaptcha: false, isFalsePositive: false };
  }

  const mentionsCaptchaWord = /captcha|anti-?bot|verificaci[oó]n humana/i.test(fullText);

  if (FALSE_POSITIVE_CAPTCHA_PATTERNS.some((pattern) => pattern.test(fullText))) {
    return {
      isCaptcha: false,
      isFalsePositive: mentionsCaptchaWord,
      reason: 'Filtered known false positive pattern',
    };
  }

  if (REAL_CAPTCHA_PATTERNS.some((pattern) => pattern.test(fullText))) {
    return {
      isCaptcha: true,
      isFalsePositive: false,
      reason: 'Matched strict Nekotina captcha verification prompt',
    };
  }

  // Secondary check: button custom_id explicitly requesting captcha verification
  const hasCaptchaButton = (message.components ?? []).some((row) =>
    (row.components ?? []).some((btn) =>
      (btn.custom_id ?? '').toLowerCase().includes('captcha'),
    ),
  );
  if (mentionsCaptchaWord && hasCaptchaButton) {
    return {
      isCaptcha: true,
      isFalsePositive: false,
      reason: 'Matched captcha text with interactive captcha component',
    };
  }

  return {
    isCaptcha: false,
    isFalsePositive: mentionsCaptchaWord,
    reason: mentionsCaptchaWord ? 'Mentioned captcha without verification prompt' : undefined,
  };
}

export interface QueuedMissionTask extends ParsedMissionItem {
  commandText: string | null;
}

function inferMissionCommand(rawLine: string): string | null {
  const lower = rawLine.toLowerCase();
  if (/minar|mina|mine/.test(lower)) return '!mine 10';
  if (/pescar|pesca|fish/.test(lower)) return '!fish 10';
  if (/trabajar|trabajo|work/.test(lower)) return '!w';
  if (/crimen|crime|robar/.test(lower)) return '!crime';
  if (/mascota|pet|expedici/.test(lower)) return '!pet';
  if (/recolectar|collect/.test(lower)) return '!collect';
  return null;
}

export interface NetworkMissionManagerEvents {
  captcha: (alert: CaptchaAlert) => void;
}

/**
 * Full MissionManager:
 * - Parses pending missions and runs queued mission tasks sequentially.
 * - Detects real captchas (filtering false positives), sets `pausedByCaptcha = true`
 *   in LocalRepository, and emits a high-priority `captcha` alert for the frontend.
 * - Reports unknown interactive buttons to DiagnosticEngine while excluding known flows
 *   (`nk:repair-menu:`, `nk:repair-refresh:`, `petview.`, `nk.pet-zones-menu.`, `nk:pet-zone-send:`).
 */
export class NetworkMissionManager extends EventEmitter implements MissionManager {
  private readonly queues = new Map<string, QueuedMissionTask[]>();
  private readonly diagnosticEngine?: DiagnosticEngine;

  constructor(options: { diagnosticEngine?: DiagnosticEngine } = {}) {
    super();
    this.diagnosticEngine = options.diagnosticEngine;
  }

  async parseAndEnqueue(
    context: CommandContext,
    message: BotMessage | null,
  ): Promise<MissionParseResult> {
    if (!message) {
      return { parsedCount: 0, enqueuedCount: 0, missions: [] };
    }

    const text = context.interactionHelper.messageText(message);
    const lines = text
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);

    const parsed: QueuedMissionTask[] = [];
    for (const line of lines) {
      if (/\(\s*\d+\s*\/\s*\d+\s*\)|\[\s*\d+\s*\/\s*\d+\s*\]|^\d+[.)]\s+|^[•\-*]/.test(line)) {
        const progressMatch = line.match(/[(\[]\s*(\d+)\s*\/\s*(\d+)\s*[)\]]/);
        const completed =
          (progressMatch !== null && Number(progressMatch[1]) >= Number(progressMatch[2])) ||
          /✅|completad|reclamad/i.test(line);
        parsed.push({
          raw: line,
          completed,
          commandText: inferMissionCommand(line),
        });
      }
    }

    const pending = parsed.filter((m) => !m.completed);
    this.queues.set(context.account.id, pending);

    if (pending.length > 0) {
      context.logger.info(`MissionManager encoló ${pending.length} misiones pendientes.`);
    }

    return {
      parsedCount: parsed.length,
      enqueuedCount: pending.length,
      missions: parsed,
    };
  }

  getQueue(accountId: string): QueuedMissionTask[] {
    return [...(this.queues.get(accountId) ?? [])];
  }

  clearQueue(accountId: string): void {
    this.queues.delete(accountId);
  }

  async executeQueueSequentially(context: CommandContext): Promise<string[]> {
    const queue = this.queues.get(context.account.id) ?? [];
    const executed: string[] = [];

    while (queue.length > 0) {
      const task = queue.shift();
      if (!task?.commandText) continue;
      context.logger.info(`Ejecutando misión en cola: "${task.commandText}" (${task.raw})`);
      await context.sendAndWait(task.commandText);
      executed.push(task.commandText);
    }

    this.queues.set(context.account.id, []);
    return executed;
  }

  /**
   * Inspects incoming Nekotina message for real captcha (pausing the account & emitting alert)
   * and logs truly unknown buttons to DiagnosticEngine while ignoring known flows.
   */
  async inspectMessage(
    message: BotMessage,
    context: CommandContext,
  ): Promise<{ captchaDetected: boolean; unhandledCustomIds: string[] }> {
    const captchaCheck = detectRealCaptcha(message);

    if (captchaCheck.isCaptcha) {
      await context.repository.updateState((state) => {
        const acc = state.accounts.find((a) => a.id === context.account.id);
        if (acc) {
          acc.pausedByCaptcha = true;
        }
        return state;
      });

      const alert: CaptchaAlert = {
        accountId: context.account.id,
        alias: context.account.alias,
        channelId: message.channelId,
        messageId: message.id,
        excerpt: context.interactionHelper.messageText(message).slice(0, 240),
        timestamp: Date.now(),
      };

      context.logger.error(
        `CAPTCHA DETECTADO en cuenta "${context.account.alias}" — cuenta pausada automáticamente.`,
      );
      this.emit('captcha', alert);
      return { captchaDetected: true, unhandledCustomIds: [] };
    }

    const buttons: DiscordButtonComponent[] = context.interactionHelper.extractButtons(message);
    const unhandledCustomIds: string[] = [];

    for (const btn of buttons) {
      const cid = btn.custom_id;
      if (!cid) continue;
      if (isKnownInteractionFlow(cid)) {
        continue;
      }
      unhandledCustomIds.push(cid);
      this.diagnosticEngine?.recordUnhandled(
        'missionManager',
        `Unrecognized interaction button: ${cid}`,
        `Button custom_id="${cid}" label="${btn.label ?? ''}" in channel ${message.channelId}`,
        {
          accountId: context.account.id,
          sample: {
            custom_id: cid,
            label: btn.label,
            style: btn.style,
            disabled: btn.disabled,
          },
        },
      );
    }

    return { captchaDetected: false, unhandledCustomIds };
  }

  override on<K extends keyof NetworkMissionManagerEvents>(
    eventName: K,
    listener: NetworkMissionManagerEvents[K],
  ): this {
    return super.on(eventName, listener);
  }

  override off<K extends keyof NetworkMissionManagerEvents>(
    eventName: K,
    listener: NetworkMissionManagerEvents[K],
  ): this {
    return super.off(eventName, listener);
  }
}
