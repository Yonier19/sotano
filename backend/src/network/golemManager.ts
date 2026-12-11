import type { CommandContext } from '../core/commandContext.js';
import type { BotMessage, DiscordButtonComponent } from '../core/interactionHelper.js';
import type { GolemConfig } from '../data/models.js';

export type GolemKind = 'mine' | 'fish';

export interface ParsedGolemStatus {
  collectedCount: number | null;
  maxCapacity: number | null;
  progressPercent: number | null;
  isActive: boolean;
  needsReactivation: boolean;
}

export interface GolemCheckResult {
  kind: GolemKind;
  checked: boolean;
  status: ParsedGolemStatus | null;
  collected: boolean;
  reactivated: boolean;
  clickedCustomIds: string[];
}

/**
 * Parses Nekotina golem progress messages/embeds:
 * extracts collected item count (e.g. "24/30" or "Objetos: 22"),
 * percentage ("85%" or derived from count/max), and active/inactive state.
 */
export function parseGolemStatus(text: string): ParsedGolemStatus {
  const normalized = text.trim();
  const lower = normalized.toLowerCase();

  let collectedCount: number | null = null;
  let maxCapacity: number | null = null;
  let progressPercent: number | null = null;

  // Match fraction like "24/30" or "24 / 30"
  const fractionMatch = normalized.match(/\b(\d{1,4})\s*\/\s*(\d{1,4})\b/);
  if (fractionMatch?.[1] && fractionMatch[2]) {
    collectedCount = Number(fractionMatch[1]);
    maxCapacity = Number(fractionMatch[2]);
    if (maxCapacity > 0) {
      progressPercent = Math.round((collectedCount / maxCapacity) * 100);
    }
  }

  // Match explicit percentage like "80%" or "85.5%"
  const pctMatch = normalized.match(/\b(\d{1,3}(?:\.\d+)?)\s*%/);
  if (pctMatch?.[1]) {
    progressPercent = Math.round(Number(pctMatch[1]));
  }

  // Match standalone count label if no fraction matched ("Objetos: 21", "Recolectados: 25", "22 minerales")
  if (collectedCount === null) {
    const labeledCount =
      lower.match(
        /(?:objetos|recolectados|acumulados|items|cantidad|almacenados|minados|pescados)\s*[:\-]?\s*(\d{1,4})\b/,
      ) ?? lower.match(/\b(\d{1,4})\s*(?:minerales|peces|objetos|items)\b/);
    if (labeledCount?.[1]) {
      collectedCount = Number(labeledCount[1]);
    }
  }

  const inactiveSignal =
    /inactivo|terminado|finalizado|expirado|sin g[oó]lem|no tienes.*g[oó]lem|descansando|detenido|necesita.*activ/i.test(
      lower,
    );

  const isActive = !inactiveSignal;
  return {
    collectedCount,
    maxCapacity,
    progressPercent,
    isActive,
    needsReactivation: inactiveSignal,
  };
}

export function shouldCollectGolem(status: ParsedGolemStatus, config: GolemConfig): boolean {
  const countThreshold = config.collectThresholdCount ?? 20;
  const percentThreshold = config.collectThresholdPercent ?? 80;
  if (status.collectedCount !== null && status.collectedCount >= countThreshold) {
    return true;
  }
  if (status.progressPercent !== null && status.progressPercent >= percentThreshold) {
    return true;
  }
  return false;
}

function findCollectButton(buttons: DiscordButtonComponent[]): DiscordButtonComponent | null {
  return (
    buttons.find((btn) => {
      if (btn.disabled === true) return false;
      const haystack = `${btn.label ?? ''} ${btn.custom_id ?? ''}`.toLowerCase();
      return /recoger|reclamar|recolectar|collect|claim/.test(haystack);
    }) ?? null
  );
}

function findReactivateButton(buttons: DiscordButtonComponent[]): DiscordButtonComponent | null {
  return (
    buttons.find((btn) => {
      if (btn.disabled === true) return false;
      const haystack = `${btn.label ?? ''} ${btn.custom_id ?? ''}`.toLowerCase();
      return /activar|reactivar|iniciar|encender|usar|activate|start/.test(haystack);
    }) ?? null
  );
}

/**
 * Manages periodic checks for miner (`!use m m`) and fisher (`!use m p`) golems
 * (every 30m by default), threshold-based collection (>=20 or >=80%), and reactivation.
 */
export class GolemManager {
  private readonly lastCheckByAccountAndKind = new Map<string, number>();
  private readonly nowFn: () => number;

  constructor(options: { nowFn?: () => number } = {}) {
    this.nowFn = options.nowFn ?? Date.now;
  }

  private key(accountId: string, kind: GolemKind): string {
    return `${accountId}:${kind}`;
  }

  isDue(accountId: string, kind: GolemKind, config: GolemConfig): boolean {
    if (!config.enabled) return false;
    if (config.accountIds.length > 0 && !config.accountIds.includes(accountId)) {
      return false;
    }
    const intervalMs = (config.checkIntervalMin ?? 30) * 60 * 1000;
    const last = this.lastCheckByAccountAndKind.get(this.key(accountId, kind));
    if (last === undefined) return true;
    return this.nowFn() - last >= intervalMs;
  }

  getNextCheckTimestamp(accountId: string, kind: GolemKind, config: GolemConfig): number {
    const intervalMs = (config.checkIntervalMin ?? 30) * 60 * 1000;
    const last = this.lastCheckByAccountAndKind.get(this.key(accountId, kind)) ?? this.nowFn();
    return last + intervalMs;
  }

  async checkSingleGolem(context: CommandContext, kind: GolemKind): Promise<GolemCheckResult> {
    const config = context.currentState.golem;
    const accountId = context.account.id;
    const commandText =
      kind === 'mine' ? config.mineGolemCommand || '!use m m' : config.fishGolemCommand || '!use m p';
    const targetChannel = config.channelId.trim() || context.channelId;

    this.lastCheckByAccountAndKind.set(this.key(accountId, kind), this.nowFn());
    context.logger.info(`Consultando gólem (${kind}): "${commandText}"`);

    let message: BotMessage | null = await context.sendAndWait(commandText, {
      channelId: targetChannel,
    });

    if (!message) {
      context.logger.warn(`Gólem (${kind}) sin respuesta de Nekotina.`);
      return {
        kind,
        checked: true,
        status: null,
        collected: false,
        reactivated: false,
        clickedCustomIds: [],
      };
    }

    const clickedCustomIds: string[] = [];
    const status = parseGolemStatus(context.interactionHelper.messageText(message));
    let collected = false;
    let reactivated = false;

    if (shouldCollectGolem(status, config)) {
      const buttons = context.interactionHelper.extractButtons(message);
      const collectBtn =
        findCollectButton(buttons) ??
        context.interactionHelper.findButton(message, {
          customIds: config.buttonCustomIds,
          keywords: config.buttonKeywords,
          style: 3,
        });

      if (collectBtn) {
        const afterCollect = await context.interactionHelper.clickButton(message, collectBtn);
        collected = true;
        if (collectBtn.custom_id) clickedCustomIds.push(collectBtn.custom_id);
        context.logger.success(
          `Gólem (${kind}) recolectado (count=${status.collectedCount ?? '?'}, pct=${status.progressPercent ?? '?'}%).`,
        );
        if (afterCollect) {
          message = afterCollect;
        }
      }
    }

    const updatedStatus = parseGolemStatus(context.interactionHelper.messageText(message));
    if (config.autoReactivate && (status.needsReactivation || updatedStatus.needsReactivation)) {
      const buttons = context.interactionHelper.extractButtons(message);
      const reactivateBtn = findReactivateButton(buttons);
      if (reactivateBtn) {
        await context.interactionHelper.clickButton(message, reactivateBtn);
        reactivated = true;
        if (reactivateBtn.custom_id) clickedCustomIds.push(reactivateBtn.custom_id);
        context.logger.success(`Gólem (${kind}) reactivado vía botón.`);
      } else {
        await context.sendAndWait(commandText, { channelId: targetChannel });
        reactivated = true;
        context.logger.success(`Gólem (${kind}) reactivado vía comando "${commandText}".`);
      }
    }

    return {
      kind,
      checked: true,
      status,
      collected,
      reactivated,
      clickedCustomIds,
    };
  }

  async checkDueGolems(context: CommandContext): Promise<GolemCheckResult[]> {
    const config = context.currentState.golem;
    const results: GolemCheckResult[] = [];
    for (const kind of ['mine', 'fish'] as const) {
      if (this.isDue(context.account.id, kind, config)) {
        results.push(await this.checkSingleGolem(context, kind));
      }
    }
    return results;
  }
}
