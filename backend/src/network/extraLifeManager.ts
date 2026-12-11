import type { CommandContext } from '../core/commandContext.js';
import type { BotMessage } from '../core/interactionHelper.js';

export interface ExtraLifeHandlingResult {
  detected: boolean;
  handled: boolean;
  skippedReason?: 'disabled' | 'loop-guard' | 'duplicate-message';
  commandsSent: string[];
  boughtExtraLife: boolean;
}

const DEFAULT_LOSS_PATTERNS = [/has perdido tu/i, /vida extra/i];

/**
 * Checks MESSAGE_CREATE or MESSAGE_UPDATE content & embeds for Nekotina's extra-life loss text.
 */
export function detectExtraLifeLoss(
  message: BotMessage,
  extraKeywords: string[] = [],
): boolean {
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
  const fullText = parts.join('\n').toLowerCase();
  if (!fullText) return false;

  const hasDefaultBoth =
    DEFAULT_LOSS_PATTERNS[0]!.test(fullText) && DEFAULT_LOSS_PATTERNS[1]!.test(fullText);
  if (hasDefaultBoth) {
    return true;
  }

  // Also detect clear phrase variants when custom trigger keywords match alongside loss wording
  if (
    extraKeywords.length > 0 &&
    /perdid|romp|agotad|sin vida extra|usaste tu vida extra/i.test(fullText) &&
    extraKeywords.some((kw) => fullText.includes(kw.toLowerCase()))
  ) {
    return true;
  }

  return /has perdido tu.*vida extra|perdiste tu vida extra/i.test(fullText);
}

function indicatesMissingItem(text: string): boolean {
  return /no tienes|no posees|insuficiente|sin existencias|no cuentas con|inventario.*vac[ií]o|not enough|don't have/i.test(
    text.toLowerCase(),
  );
}

/**
 * Listens to Nekotina `MESSAGE_CREATE` and `MESSAGE_UPDATE` (edited embeds) events
 * for extra-life loss and executes `!use vida` / `!use 602` (with optional `!buy 602`)
 * protected by an anti-loop guard.
 */
export class ExtraLifeManager {
  private readonly lastTriggerByAccount = new Map<string, number>();
  private readonly inFlightAccounts = new Set<string>();
  private readonly handledMessageIds = new Set<string>();
  private readonly nowFn: () => number;

  constructor(options: { nowFn?: () => number } = {}) {
    this.nowFn = options.nowFn ?? Date.now;
  }

  async handleMessageEvent(
    eventType: 'MESSAGE_CREATE' | 'MESSAGE_UPDATE',
    message: BotMessage,
    context: CommandContext,
  ): Promise<ExtraLifeHandlingResult> {
    const config = context.currentState.extraLife;
    const detected = detectExtraLifeLoss(message, config.triggerKeywords);

    if (!detected) {
      return { detected: false, handled: false, commandsSent: [], boughtExtraLife: false };
    }

    if (!config.enabled) {
      return {
        detected: true,
        handled: false,
        skippedReason: 'disabled',
        commandsSent: [],
        boughtExtraLife: false,
      };
    }

    const accountId = context.account.id;
    const msgDedupKey = `${accountId}:${message.id}`;
    if (this.handledMessageIds.has(msgDedupKey)) {
      return {
        detected: true,
        handled: false,
        skippedReason: 'duplicate-message',
        commandsSent: [],
        boughtExtraLife: false,
      };
    }

    const now = this.nowFn();
    const cooldownMs = Math.max(config.cooldownSec, 5) * 1000;
    const last = this.lastTriggerByAccount.get(accountId) ?? 0;

    if (this.inFlightAccounts.has(accountId) || now - last < cooldownMs) {
      context.logger.warn(
        `ExtraLife bloqueado por guarda anti-bucles (${eventType}, cuenta=${accountId}).`,
      );
      return {
        detected: true,
        handled: false,
        skippedReason: 'loop-guard',
        commandsSent: [],
        boughtExtraLife: false,
      };
    }

    this.inFlightAccounts.add(accountId);
    this.handledMessageIds.add(msgDedupKey);
    if (this.handledMessageIds.size > 500) {
      const oldest = this.handledMessageIds.values().next().value;
      if (oldest) this.handledMessageIds.delete(oldest);
    }
    this.lastTriggerByAccount.set(accountId, now);

    const commandsSent: string[] = [];
    let boughtExtraLife = false;

    try {
      const primaryCmd = config.commandText.trim() || '!use vida';
      const fallbackCmd = config.fallbackCommandText.trim() || '!use 602';
      const buyCmd = config.buyCommandText.trim() || '!buy 602';

      context.logger.warn(
        `Pérdida de vida extra detectada (${eventType}). Ejecutando "${primaryCmd}".`,
      );
      commandsSent.push(primaryCmd);
      let resp = await context.sendAndWait(primaryCmd, { channelId: message.channelId });
      let respText = context.interactionHelper.messageText(resp);

      // If primary command didn't succeed / item not recognized, try fallback `!use 602`
      if (
        fallbackCmd &&
        fallbackCmd.toLowerCase() !== primaryCmd.toLowerCase() &&
        resp &&
        /no encontr|no existe|inv[aá]lido|desconocido|no tienes/i.test(respText.toLowerCase())
      ) {
        commandsSent.push(fallbackCmd);
        resp = await context.sendAndWait(fallbackCmd, { channelId: message.channelId });
        respText = context.interactionHelper.messageText(resp);
      }

      // Optional `!buy 602` when out of extra lives, then re-equip once
      if (config.autoBuy && resp && indicatesMissingItem(respText)) {
        context.logger.info(`Sin vida extra en inventario; comprando con "${buyCmd}".`);
        commandsSent.push(buyCmd);
        await context.sendAndWait(buyCmd, { channelId: message.channelId });
        boughtExtraLife = true;

        const useAfterBuy = fallbackCmd || primaryCmd;
        commandsSent.push(useAfterBuy);
        await context.sendAndWait(useAfterBuy, { channelId: message.channelId });
      }

      context.logger.success(`Vida extra restaurada (${commandsSent.join(' -> ')}).`);
      return {
        detected: true,
        handled: true,
        commandsSent,
        boughtExtraLife,
      };
    } finally {
      this.inFlightAccounts.delete(accountId);
    }
  }
}
