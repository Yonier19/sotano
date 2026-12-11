import type { CommandContext } from '../core/commandContext.js';
import type { BotMessage, DiscordButtonComponent } from '../core/interactionHelper.js';
import type { AutoRepairManager, AutoRepairResult } from '../core/managers.js';

export const REPAIR_MENU_PREFIX = 'nk:repair-menu:';
export const REPAIR_REFRESH_PREFIX = 'nk:repair-refresh:';

export interface InteractiveAutoRepairResult extends AutoRepairResult {
  repaired: boolean;
  stoppedByDisabledButton?: boolean;
  stoppedByLoopGuard?: boolean;
  disabledReason?: string;
  clickedCustomId?: string | null;
}

export function isRepairMenuButton(button: DiscordButtonComponent): boolean {
  const cid = button.custom_id ?? '';
  return cid.startsWith(REPAIR_MENU_PREFIX);
}

export function isRepairRefreshButton(button: DiscordButtonComponent): boolean {
  const cid = button.custom_id ?? '';
  return cid.startsWith(REPAIR_REFRESH_PREFIX);
}

/**
 * Hybrid (mine-counter threshold + reactive keyword detection) AutoRepairManager
 * with interactive `!repair` handling (`nk:repair-menu:` enabled/disabled, ignoring `nk:repair-refresh:`)
 * and anti-loop guard per account.
 */
export class HybridAutoRepairManager implements AutoRepairManager {
  private readonly mineCounts = new Map<string, number>();
  private readonly loopGuardUntil = new Map<string, number>();
  private readonly inFlightAccounts = new Set<string>();
  private readonly nowFn: () => number;

  constructor(options: { nowFn?: () => number } = {}) {
    this.nowFn = options.nowFn ?? Date.now;
  }

  incrementMineCount(accountId: string): number {
    const next = (this.mineCounts.get(accountId) ?? 0) + 1;
    this.mineCounts.set(accountId, next);
    return next;
  }

  getMineCount(accountId: string): number {
    return this.mineCounts.get(accountId) ?? 0;
  }

  resetMineCount(accountId: string): void {
    this.mineCounts.set(accountId, 0);
  }

  isLoopGuarded(accountId: string): boolean {
    const until = this.loopGuardUntil.get(accountId) ?? 0;
    return this.nowFn() < until;
  }

  clearLoopGuard(accountId: string): void {
    this.loopGuardUntil.delete(accountId);
  }

  async onMineCompleted(
    context: CommandContext,
    mineCount: number,
    response?: BotMessage | null,
  ): Promise<InteractiveAutoRepairResult> {
    const config = context.currentState.autoRepair;
    const accountId = context.account.id;

    if (!config.enabled) {
      return { triggered: false, repaired: false, mineCount };
    }

    if (this.inFlightAccounts.has(accountId) || this.isLoopGuarded(accountId)) {
      return {
        triggered: false,
        repaired: false,
        mineCount,
        stoppedByLoopGuard: true,
      };
    }

    const responseText = context.interactionHelper.messageText(response).toLowerCase();
    const reactiveMatch =
      responseText.length > 0 &&
      config.triggerKeywords.some((kw) => responseText.includes(kw.toLowerCase()));

    const threshold = config.mineThreshold ?? 15;
    const hybridMatch = threshold > 0 && mineCount > 0 && mineCount >= threshold;

    if (!reactiveMatch && !hybridMatch) {
      return { triggered: false, repaired: false, mineCount };
    }

    const reason: 'reactive' | 'hybrid-threshold' = reactiveMatch
      ? 'reactive'
      : 'hybrid-threshold';

    const repairCmd = config.commandText.trim() || '!repair';
    const guardMs = Math.max(config.cooldownSec, 10) * 1000;

    this.inFlightAccounts.add(accountId);
    try {
      context.logger.info(
        `AutoRepair activado (${reason}, minadas=${mineCount}): enviando "${repairCmd}"`,
      );
      const repairResponse = await context.sendAndWait(repairCmd);

      if (!repairResponse) {
        this.loopGuardUntil.set(accountId, this.nowFn() + guardMs);
        context.logger.warn('AutoRepair sin respuesta de Nekotina; activando guarda anti-bucles.');
        return {
          triggered: true,
          reason,
          repaired: false,
          mineCount,
          stoppedByLoopGuard: true,
        };
      }

      // Inspect all buttons (including disabled) while explicitly ignoring nk:repair-refresh:
      const allButtons = context.interactionHelper
        .extractButtons(repairResponse)
        .filter((btn) => !isRepairRefreshButton(btn));

      const repairMenuBtn = allButtons.find(isRepairMenuButton);

      if (repairMenuBtn) {
        if (repairMenuBtn.disabled === true) {
          const disabledReason =
            context.interactionHelper.messageText(repairResponse).trim() ||
            'Botón nk:repair-menu: deshabilitado';
          this.loopGuardUntil.set(accountId, this.nowFn() + guardMs);
          context.logger.warn(
            `AutoRepair detenido (nk:repair-menu: disabled=true). Motivo: ${disabledReason}`,
          );
          return {
            triggered: true,
            reason,
            repaired: false,
            mineCount,
            stoppedByDisabledButton: true,
            stoppedByLoopGuard: true,
            disabledReason,
            clickedCustomId: null,
          };
        }

        await context.interactionHelper.clickButton(repairResponse, repairMenuBtn);
        this.resetMineCount(accountId);
        this.loopGuardUntil.set(accountId, this.nowFn() + Math.max(config.cooldownSec, 1) * 1000);
        context.logger.success(
          `AutoRepair completado (${repairMenuBtn.custom_id}); contador de minadas reiniciado a 0.`,
        );
        return {
          triggered: true,
          reason,
          repaired: true,
          mineCount: 0,
          clickedCustomId: repairMenuBtn.custom_id ?? null,
        };
      }

      // Fallback when autoConfirmButton is set and another non-refresh button matches
      if (config.autoConfirmButton) {
        const enabledNonRefresh = allButtons.filter((btn) => btn.disabled !== true);
        const fallbackBtn =
          enabledNonRefresh.find((btn) =>
            config.buttonCustomIds.some((cid) =>
              (btn.custom_id ?? '').toLowerCase().includes(cid.toLowerCase()),
            ),
          ) ??
          enabledNonRefresh.find((btn) =>
            config.buttonKeywords.some((kw) =>
              `${btn.label ?? ''} ${btn.custom_id ?? ''}`.toLowerCase().includes(kw.toLowerCase()),
            ),
          ) ??
          null;

        if (fallbackBtn) {
          await context.interactionHelper.clickButton(repairResponse, fallbackBtn);
          this.resetMineCount(accountId);
          this.loopGuardUntil.set(accountId, this.nowFn() + guardMs);
          return {
            triggered: true,
            reason,
            repaired: true,
            mineCount: 0,
            clickedCustomId: fallbackBtn.custom_id ?? null,
          };
        }
      }

      this.loopGuardUntil.set(accountId, this.nowFn() + guardMs);
      return {
        triggered: true,
        reason,
        repaired: false,
        mineCount,
        clickedCustomId: null,
      };
    } finally {
      this.inFlightAccounts.delete(accountId);
    }
  }
}
