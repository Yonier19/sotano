import type { CommandContext } from '../../core/commandContext.js';
import { BaseCommandModule, type CommandExecutionResult } from '../../core/commandModule.js';
import type { AppState, BotCommand } from '../../data/models.js';

export const SOTANO_DEP_COMMAND_ID = 'sotano-dep';
export const DEFAULT_SOTANO_DEP_INTERVAL_SEC = 3600;
const CASINO_GAME_IDS = new Set(['spaceman', 'blackjack', 'football', 'ruleta']);

export function parseSotanoDepositAmount(text: string): number | null {
  const match = text.match(/Guardaste\s+([\d,]+)\s+Sotcoins\s+en el banco/i);
  if (!match?.[1]) return null;
  const parsed = Number(match[1].replace(/,/g, ''));
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

export function isCasinoActiveForAccount(state: AppState, accountId: string): boolean {
  const account = state.accounts.find((a) => a.id === accountId);
  for (const cmd of state.commands) {
    if (!CASINO_GAME_IDS.has(cmd.id)) continue;
    const override = account?.commandOverrides[cmd.id];
    const effectiveEnabled = override?.enabled ?? cmd.enabled;
    if (effectiveEnabled) return true;
  }
  return Boolean(
    account?.customCommands.some((c) => CASINO_GAME_IDS.has(c.id) && c.enabled),
  );
}

export function resolveDepositCommandText(context: CommandContext): {
  commandText: string | null;
  surplus?: number;
  skipReason?: string;
} {
  const { keepWalletReserve } = context.currentState.sotanoEconomy;
  if (keepWalletReserve <= 0) {
    return { commandText: '*dep all' };
  }

  const casinoActive = isCasinoActiveForAccount(context.currentState, context.account.id);
  if (!casinoActive) {
    return { commandText: '*dep all' };
  }

  const balance = context.sotanoBalanceStore?.getBalance(context.account.id);
  if (!balance || balance.lastUpdatedAt === null) {
    return {
      commandText: null,
      skipReason: `Reserva de cartera activa (${keepWalletReserve.toLocaleString()}), pero no hay *bal previo registrado.`,
    };
  }

  const surplus = balance.wallet - keepWalletReserve;
  if (surplus <= 0) {
    return {
      commandText: null,
      surplus: 0,
      skipReason: `Cartera (${balance.wallet.toLocaleString()}) no supera la reserva configurada (${keepWalletReserve.toLocaleString()}).`,
    };
  }

  return {
    commandText: `*dep ${surplus}`,
    surplus,
  };
}

export class SotanoDepCommandModule extends BaseCommandModule {
  readonly id = SOTANO_DEP_COMMAND_ID;
  readonly name = 'Sótano Depósito';
  readonly defaultIntervalSec = DEFAULT_SOTANO_DEP_INTERVAL_SEC;
  readonly chainKey = 'sotano-dep';

  defaultCommand(): BotCommand {
    return {
      id: this.id,
      name: this.name,
      commandText: '*dep all',
      botTarget: 'Sotano',
      intervalSec: this.defaultIntervalSec,
      enabled: false,
      autoConfirmButton: false,
      buttonKeywords: [],
      buttonCustomIds: [],
      chainAfterId: null,
      chainDelayMinSec: 0,
      chainDelayMaxSec: 0,
    };
  }

  matches(command: BotCommand): boolean {
    if (command.id.toLowerCase() === this.id) return true;
    const text = command.commandText.trim().toLowerCase();
    return text === '*dep' || text.startsWith('*dep ');
  }

  async execute(context: CommandContext): Promise<CommandExecutionResult> {
    const resolved = resolveDepositCommandText(context);
    if (!resolved.commandText) {
      context.logger.info(`Depósito omitido: ${resolved.skipReason}`);
      return {
        status: 'skipped',
        message: resolved.skipReason,
      };
    }

    context.logger.info(`Ejecutando "${resolved.commandText}" (SótanoBotAPP)`);
    const response = await context.sendAndWait(resolved.commandText);

    const cooldownSec = context.interactionHelper.detectCooldownSec(response);
    if (cooldownSec !== null) {
      context.logger.warn(`*dep en cooldown: ${cooldownSec}s restantes.`);
      return {
        status: 'cooldown',
        cooldownRemainingSec: cooldownSec,
        nextDelaySec: cooldownSec,
        message: `Cooldown detectado (${cooldownSec}s)`,
      };
    }

    const text = context.interactionHelper.messageText(response);
    const deposited = parseSotanoDepositAmount(text);

    if (deposited !== null) {
      context.sotanoBalanceStore?.recordDeposit(context.account.id, deposited);
      context.logger.success(`Depositados ${deposited.toLocaleString()} Sotcoins en el banco.`);
    } else {
      context.logger.info(`Comando "${resolved.commandText}" enviado.`);
    }

    return {
      status: 'ok',
      metadata: {
        commandSent: resolved.commandText,
        deposited: deposited ?? 0,
        surplus: resolved.surplus,
      },
    };
  }
}
