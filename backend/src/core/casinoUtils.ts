import type { CommandContext } from './commandContext.js';
import type { BotMessage, DiscordButtonComponent } from './interactionHelper.js';
import {
  CASINO_MAX_BET,
  CASINO_MIN_BET,
  type CasinoConfig,
} from '../data/models.js';
import type { CasinoGameId } from '../data/casinoStatsStore.js';

export interface ValidatedBetResult {
  valid: boolean;
  betAmount: number;
  reason?: string;
}

/**
 * Strictly validates that a casino bet is between 10 and 75,000 Sotcoins
 * and never exceeds `casino.maxBet`.
 */
export function validateCasinoBet(config: CasinoConfig, overrideBet?: number): ValidatedBetResult {
  const raw = overrideBet ?? config.betAmount;
  const maxAllowed = Math.min(CASINO_MAX_BET, config.maxBet);

  if (!Number.isFinite(raw) || !Number.isInteger(raw)) {
    return {
      valid: false,
      betAmount: 0,
      reason: `Apuesta inválida (${String(raw)}): debe ser un entero entre ${CASINO_MIN_BET} y ${maxAllowed}.`,
    };
  }
  if (raw < CASINO_MIN_BET) {
    return {
      valid: false,
      betAmount: raw,
      reason: `Apuesta ${raw} inferior al mínimo permitido (${CASINO_MIN_BET} Sotcoins).`,
    };
  }
  if (raw > CASINO_MAX_BET || raw > maxAllowed) {
    return {
      valid: false,
      betAmount: raw,
      reason: `Apuesta ${raw} supera el máximo permitido (${maxAllowed} Sotcoins).`,
    };
  }
  return { valid: true, betAmount: raw };
}

/**
 * Checks stop-loss limit and inter-game cooldown before starting a casino round.
 */
export function checkCasinoPreconditions(
  context: CommandContext,
  gameId: CasinoGameId,
): { ok: true; betAmount: number } | { ok: false; reason: string; nextDelaySec?: number } {
  const casino = context.currentState.casino;
  const betCheck = validateCasinoBet(casino);
  if (!betCheck.valid) {
    context.logger.error(`[${gameId}] ${betCheck.reason}`);
    return { ok: false, reason: betCheck.reason ?? 'Apuesta fuera de rango' };
  }

  if (
    context.casinoStatsStore &&
    context.casinoStatsStore.isStopLossReached(context.account.id, casino.stopLossLimit)
  ) {
    const reason = `Stop-loss alcanzado (-${casino.stopLossLimit} Sotcoins) en cuenta ${context.account.alias}.`;
    context.logger.warn(`[${gameId}] ${reason}`);
    return { ok: false, reason };
  }

  if (
    context.sotanoBalanceStore &&
    context.sotanoBalanceStore.isStopLossBreached(context.account.id, casino.stopLossLimit)
  ) {
    const bal = context.sotanoBalanceStore.getBalance(context.account.id);
    const reason = `Stop-loss por saldo activado (Total=${bal.total.toLocaleString()} Sotcoins, límite=${casino.stopLossLimit.toLocaleString()}) en cuenta ${context.account.alias}.`;
    context.logger.warn(`[${gameId}] ${reason}`);
    return { ok: false, reason };
  }

  if (context.casinoStatsStore) {
    const remaining = context.casinoStatsStore.getRemainingGameCooldownSec(
      context.account.id,
      casino.cooldownBetweenGamesSec,
      gameId,
    );
    if (remaining > 0) {
      return {
        ok: false,
        reason: `Cooldown entre juegos distintos de casino activo (${remaining}s restantes).`,
        nextDelaySec: remaining,
      };
    }
  }

  return { ok: true, betAmount: betCheck.betAmount };
}

export interface InspectedButtonDescriptor {
  label: string | null;
  emoji: string | null;
  custom_id: string | null;
  style: number | null;
  disabled: boolean;
}

export function serializeButtonsForInspector(
  buttons: DiscordButtonComponent[],
): InspectedButtonDescriptor[] {
  return buttons.map((btn) => ({
    label: btn.label ?? null,
    emoji: btn.emoji?.name ?? btn.emoji?.id ?? null,
    custom_id: btn.custom_id ?? null,
    style: btn.style ?? null,
    disabled: btn.disabled === true,
  }));
}

/**
 * Inspector mode: when a casino game embed contains buttons whose label/custom_id
 * do not match configured keywords/customId, automatically logs all button details
 * into DiagnosticEngine (Terminal 3) so the user can tune keywords without touching code.
 */
export function reportUnmatchedCasinoButtons(params: {
  context: CommandContext;
  gameId: CasinoGameId;
  message: BotMessage;
  expectedKeywords: string[];
  expectedCustomId?: string;
}): InspectedButtonDescriptor[] {
  const { context, gameId, message, expectedKeywords, expectedCustomId } = params;
  const allButtons = context.interactionHelper.extractButtons(message);
  if (allButtons.length === 0) {
    return [];
  }

  const descriptors = serializeButtonsForInspector(allButtons);
  const compactList = descriptors
    .map(
      (b) =>
        `{label=${JSON.stringify(b.label)}, emoji=${JSON.stringify(b.emoji)}, custom_id=${JSON.stringify(b.custom_id)}, style=${b.style}, disabled=${b.disabled}}`,
    )
    .join('; ');

  const expectedSummary = [
    expectedCustomId ? `customId="${expectedCustomId}"` : null,
    expectedKeywords.length > 0 ? `keywords=[${expectedKeywords.join(', ')}]` : null,
  ]
    .filter(Boolean)
    .join(' ');

  context.logger.warn(
    `[Inspector:${gameId}] Botones no coincidentes (${expectedSummary}). Registrado en Terminal 3.`,
  );

  context.diagnosticEngine?.recordUnhandled(
    `casino:${gameId}`,
    `Botones no coincidentes en ${gameId}`,
    `Esperado (${expectedSummary || 'ninguno'}) | Botones detectados: ${compactList}`,
    {
      accountId: context.account.id,
      commandId: context.command.id,
      sample: {
        gameId,
        expectedKeywords,
        expectedCustomId: expectedCustomId || null,
        buttons: descriptors,
      },
    },
  );

  return descriptors;
}
