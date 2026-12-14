import {
  checkCasinoPreconditions,
  serializeButtonsForInspector,
} from '../../core/casinoUtils.js';
import type { CommandContext, LiveMessageEvent } from '../../core/commandContext.js';
import { BaseCommandModule, type CommandExecutionResult } from '../../core/commandModule.js';
import type { BotMessage, DiscordButtonComponent } from '../../core/interactionHelper.js';
import type { BotCommand, SpacemanConfig } from '../../data/models.js';

export const SPACEMAN_COMMAND_ID = 'spaceman';
export const DEFAULT_SPACEMAN_INTERVAL_SEC = 45;
const DEFAULT_ROUND_TIMEOUT_MS = 28_000;

export function stripSpacemanMarkdown(text: string): string {
  return text.replace(/[*_`~]/g, '');
}

/**
 * Combines `content`, `embed.title`, `embed.description`, all `embed.fields` (`name: value`),
 * and `embed.footer.text` for Spaceman inspection.
 */
export function extractSpacemanRawText(message: BotMessage | null | undefined): string {
  if (!message) return '';
  const lines: string[] = [];
  if (message.content) lines.push(message.content);
  for (const embed of message.embeds ?? []) {
    if (embed.title) lines.push(embed.title);
    if (embed.description) lines.push(embed.description);
    for (const field of embed.fields ?? []) {
      const name = field.name?.trim() ?? '';
      const value = field.value?.trim() ?? '';
      if (name && value) lines.push(`${name}: ${value}`);
      else if (name) lines.push(name);
      else if (value) lines.push(value);
    }
    if (embed.footer?.text) lines.push(embed.footer.text);
  }
  return lines.join('\n');
}

/**
 * Parses Spaceman multiplier accepting both `.` and `,` decimal separators (e.g. `1.55x`, `**1,55x**`).
 */
export function parseSpacemanMultiplier(input: string | BotMessage): number | null {
  const raw = typeof input === 'string' ? input : extractSpacemanRawText(input);
  const cleaned = stripSpacemanMarkdown(raw);
  const decimalMatch = cleaned.match(/(\d+[.,]\d+)\s*x/i);
  if (decimalMatch?.[1]) {
    const normalized = decimalMatch[1].replace(',', '.');
    const parsed = Number.parseFloat(normalized);
    if (Number.isFinite(parsed) && parsed > 0) {
      return parsed;
    }
  }
  const intMatch = cleaned.match(/\b(\d+)\s*x\b/i);
  if (intMatch?.[1]) {
    const parsed = Number.parseFloat(intMatch[1]);
    if (Number.isFinite(parsed) && parsed > 0) {
      return parsed;
    }
  }
  return null;
}

export function detectSpacemanOutcome(text: string): 'win' | 'loss' | null {
  const normalized = stripSpacemanMarkdown(text).toLowerCase();
  if (/retiro exitoso|has retirado|retiraste|cobro exitoso|ganaste/i.test(normalized)) {
    return 'win';
  }
  if (/¡?crash!?|se estrell[oó]|explot[oó]|perdiste/i.test(normalized)) {
    return 'loss';
  }
  return null;
}

/**
 * Finds the cashout button in priority order:
 * 1. `cashoutCustomId` (enabled)
 * 2. `cashoutButtonKeywords` (enabled)
 * 3. Single-enabled-button fallback when the Spaceman embed has exactly 1 enabled button
 */
export function findSpacemanCashoutButton(
  context: CommandContext,
  message: BotMessage,
  config: SpacemanConfig,
): DiscordButtonComponent | null {
  const matched = context.interactionHelper.findButton(message, {
    customIds: config.cashoutCustomId ? [config.cashoutCustomId] : undefined,
    keywords: config.cashoutButtonKeywords,
  });
  if (matched) {
    return matched;
  }

  const enabledButtons = context.interactionHelper.findEnabledButtons(message);
  if (enabledButtons.length === 1) {
    return enabledButtons[0] ?? null;
  }

  return null;
}

function recordSpacemanDiagnostic(params: {
  context: CommandContext;
  title: string;
  rawText: string;
  maxMultiplier: number | null;
  buttons: DiscordButtonComponent[];
  httpStatus?: number | null;
  errorMessage?: string;
}): void {
  const { context, title, rawText, maxMultiplier, buttons, httpStatus, errorMessage } = params;
  const descriptors = serializeButtonsForInspector(buttons);
  const compactButtons = descriptors
    .map(
      (b) =>
        `{label=${JSON.stringify(b.label)}, emoji=${JSON.stringify(b.emoji)}, custom_id=${JSON.stringify(b.custom_id)}, disabled=${b.disabled}}`,
    )
    .join('; ');
  const compactText = rawText.replace(/\s+/g, ' ').trim().slice(0, 280);
  const detail = `maxMult=${maxMultiplier !== null ? `${maxMultiplier.toFixed(2)}x` : 'null'} | http=${
    httpStatus ?? 'n/a'
  }${errorMessage ? ` (${errorMessage})` : ''} | texto="${compactText || '(vacío)'}" | botones(${
    descriptors.length
  }): ${compactButtons || 'ninguno'}`;

  context.logger.warn(`[Spaceman:Diagnóstico] ${title} — ${detail}`, {
    rawText,
    maxMultiplier,
    httpStatus: httpStatus ?? null,
    buttons: descriptors,
  });

  context.diagnosticEngine?.recordUnhandled('casino:spaceman', title, detail, {
    accountId: context.account.id,
    commandId: context.command.id,
    sample: {
      rawText,
      maxMultiplier,
      httpStatus: httpStatus ?? null,
      errorMessage: errorMessage ?? null,
      buttons: descriptors,
    },
  });
}

function extractHttpStatus(err: unknown): number | null {
  if (typeof err === 'object' && err !== null && 'status' in err) {
    const status = (err as { status?: unknown }).status;
    if (typeof status === 'number') return status;
  }
  const msg = err instanceof Error ? err.message : String(err);
  const match = msg.match(/HTTP\s+(\d{3})/i);
  return match?.[1] ? Number(match[1]) : null;
}

export class SpacemanCommandModule extends BaseCommandModule {
  readonly id = SPACEMAN_COMMAND_ID;
  readonly name = 'Spaceman';
  readonly defaultIntervalSec = DEFAULT_SPACEMAN_INTERVAL_SEC;
  readonly chainKey = null;

  private readonly roundTimeoutMs: number;

  constructor(options: { roundTimeoutMs?: number } = {}) {
    super();
    this.roundTimeoutMs = options.roundTimeoutMs ?? DEFAULT_ROUND_TIMEOUT_MS;
  }

  defaultCommand(): BotCommand {
    return {
      id: this.id,
      name: this.name,
      commandText: '*spaceman',
      botTarget: 'Sotano',
      intervalSec: this.defaultIntervalSec,
      enabled: false,
      autoConfirmButton: true,
      buttonKeywords: ['retirar', 'cobrar', 'saltar', 'cashout'],
      buttonCustomIds: [],
      chainAfterId: null,
      chainDelayMinSec: 0,
      chainDelayMaxSec: 0,
    };
  }

  matches(command: BotCommand): boolean {
    if (command.id.toLowerCase() === this.id) return true;
    const text = command.commandText.trim().toLowerCase();
    return text === '*spaceman' || text.startsWith('*spaceman ');
  }

  async execute(context: CommandContext): Promise<CommandExecutionResult> {
    const pre = checkCasinoPreconditions(context, 'spaceman');
    if (!pre.ok) {
      return {
        status: pre.nextDelaySec ? 'cooldown' : 'skipped',
        message: pre.reason,
        nextDelaySec: pre.nextDelaySec,
      };
    }

    const betAmount = pre.betAmount;
    const spacemanCfg = context.currentState.casino.spaceman;
    const fullCommand = `*spaceman ${betAmount}`;

    if (context.isDryRun) {
      await context.sendMessage(fullCommand);
      const returned = Math.round(betAmount * spacemanCfg.targetMultiplier);
      context.casinoStatsStore?.recordOutcome({
        accountId: context.account.id,
        game: 'spaceman',
        outcome: 'win',
        betAmount,
        returnedAmount: returned,
      });
      context.logger.info(
        `[DRY-RUN] Spaceman simulado: ${fullCommand} -> retiro en ${spacemanCfg.targetMultiplier.toFixed(2)}x`,
      );
      return {
        status: 'ok',
        message: `Dry-run Spaceman (${spacemanCfg.targetMultiplier}x)`,
        metadata: { dryRun: true, betAmount, targetMultiplier: spacemanCfg.targetMultiplier },
      };
    }

    context.logger.info(
      `Iniciando Spaceman: "${fullCommand}" (objetivo ${spacemanCfg.targetMultiplier.toFixed(2)}x)`,
    );

    let trackedMessageId: string | null = null;
    let trackedMeta: { guildId?: string; applicationId?: string; authorId?: string } = {};
    let cashoutSent = false;
    let cashedOutMultiplier = spacemanCfg.targetMultiplier;
    let lastMultiplier: number | null = null;
    let maxParsedMultiplier: number | null = null;
    let lastRawText = '';
    let lastButtons: DiscordButtonComponent[] = [];
    let lastClickHttpStatus: number | null = null;
    let clickedCustomId: string | null = null;
    let settled = false;

    return new Promise<CommandExecutionResult>((resolve) => {
      let unsubscribe: () => void = () => undefined;

      const finish = (result: CommandExecutionResult) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeoutHandle);
        unsubscribe();
        resolve(result);
      };

      const timeoutHandle = setTimeout(() => {
        context.logger.warn('Spaceman excedió el tiempo máximo de espera; liberando lock.');
        finish({
          status: 'error',
          message: 'Timeout esperando finalización de Spaceman',
          clickedCustomId,
          metadata: { betAmount, lastMultiplier, maxParsedMultiplier, cashoutSent },
        });
      }, this.roundTimeoutMs);

      const inspectMessage = async (incoming: BotMessage) => {
        if (settled) return;
        if (incoming.channelId !== context.channelId) return;
        if (trackedMessageId && incoming.id !== trackedMessageId) return;

        // Preserve guildId / applicationId / authorId across partial MESSAGE_UPDATE events
        const msg: BotMessage = {
          ...incoming,
          guildId: incoming.guildId ?? trackedMeta.guildId,
          applicationId: incoming.applicationId ?? trackedMeta.applicationId,
          authorId: incoming.authorId ?? trackedMeta.authorId,
        };

        const rawText = extractSpacemanRawText(msg);
        const multiplier = parseSpacemanMultiplier(rawText);
        const outcome = detectSpacemanOutcome(rawText);
        const buttons = context.interactionHelper.extractButtons(msg);

        if (!trackedMessageId) {
          const looksLikeSpaceman =
            multiplier !== null ||
            outcome !== null ||
            /spaceman|astronauta|multiplicador/i.test(stripSpacemanMarkdown(rawText)) ||
            buttons.length > 0;
          if (!looksLikeSpaceman) return;
          trackedMessageId = msg.id;
          trackedMeta = {
            guildId: msg.guildId,
            applicationId: msg.applicationId,
            authorId: msg.authorId,
          };
        } else {
          trackedMeta = {
            guildId: msg.guildId ?? trackedMeta.guildId,
            applicationId: msg.applicationId ?? trackedMeta.applicationId,
            authorId: msg.authorId ?? trackedMeta.authorId,
          };
        }

        lastRawText = rawText;
        if (buttons.length > 0) {
          lastButtons = buttons;
        }
        if (multiplier !== null) {
          lastMultiplier = multiplier;
          if (maxParsedMultiplier === null || multiplier > maxParsedMultiplier) {
            maxParsedMultiplier = multiplier;
          }
        }

        // Terminal win
        if (outcome === 'win') {
          const effectiveMult = multiplier ?? cashedOutMultiplier;
          const returned = Math.round(betAmount * effectiveMult);
          context.casinoStatsStore?.recordOutcome({
            accountId: context.account.id,
            game: 'spaceman',
            outcome: 'win',
            betAmount,
            returnedAmount: returned,
          });
          context.logger.success(
            `Spaceman RETIRO EXITOSO en ${effectiveMult.toFixed(2)}x (+${returned - betAmount} Sotcoins).`,
          );
          finish({
            status: 'ok',
            clickedCustomId,
            message: `RETIRO EXITOSO (${effectiveMult.toFixed(2)}x)`,
            metadata: { betAmount, multiplier: effectiveMult, outcome: 'win', returned },
          });
          return;
        }

        // Terminal crash
        if (outcome === 'loss') {
          context.casinoStatsStore?.recordOutcome({
            accountId: context.account.id,
            game: 'spaceman',
            outcome: 'loss',
            betAmount,
            returnedAmount: 0,
          });
          context.logger.warn(
            `Spaceman ¡CRASH! en ${lastMultiplier?.toFixed(2) ?? '?'}x (-${betAmount} Sotcoins).`,
          );

          if (!cashoutSent) {
            recordSpacemanDiagnostic({
              context,
              title: 'Spaceman ¡CRASH! sin intento de retiro',
              rawText: lastRawText,
              maxMultiplier: maxParsedMultiplier,
              buttons: lastButtons,
              httpStatus: lastClickHttpStatus,
            });
          }

          finish({
            status: 'ok',
            clickedCustomId,
            message: '¡CRASH!',
            metadata: {
              betAmount,
              multiplier: lastMultiplier,
              maxParsedMultiplier,
              outcome: 'loss',
              returned: 0,
              cashoutSent,
            },
          });
          return;
        }

        // Instant zero-delay cashout trigger as soon as multiplier >= targetMultiplier
        if (!cashoutSent && multiplier !== null && multiplier >= spacemanCfg.targetMultiplier) {
          const cashoutBtn = findSpacemanCashoutButton(context, msg, spacemanCfg);
          if (cashoutBtn) {
            cashoutSent = true;
            cashedOutMultiplier = multiplier;
            clickedCustomId = cashoutBtn.custom_id ?? null;

            context.logger.info(
              `Spaceman alcanzó ${multiplier.toFixed(2)}x >= ${spacemanCfg.targetMultiplier.toFixed(2)}x -> retiro inmediato (${cashoutBtn.custom_id ?? cashoutBtn.label ?? 'único botón'}).`,
            );

            try {
              const afterClick = await context.interactionHelper.clickButton(msg, cashoutBtn);
              if (afterClick && !settled) {
                await inspectMessage(afterClick);
              }
            } catch (err) {
              const httpStatus = extractHttpStatus(err);
              lastClickHttpStatus = httpStatus;
              recordSpacemanDiagnostic({
                context,
                title: `Error al pulsar retiro en Spaceman${httpStatus ? ` (HTTP ${httpStatus})` : ''}`,
                rawText: lastRawText,
                maxMultiplier: maxParsedMultiplier,
                buttons: buttons.length > 0 ? buttons : lastButtons,
                httpStatus,
                errorMessage: err instanceof Error ? err.message : String(err),
              });
            }
          } else if (buttons.length > 0) {
            recordSpacemanDiagnostic({
              context,
              title: 'Botón de retiro en Spaceman no encontrado',
              rawText: lastRawText,
              maxMultiplier: maxParsedMultiplier,
              buttons,
              httpStatus: null,
            });
          }
        }
      };

      const onEvent = (event: LiveMessageEvent) => {
        void inspectMessage(event.message);
      };

      unsubscribe = context.subscribeToMessageEvents(onEvent);

      void (async () => {
        try {
          await context.sendMessage(fullCommand);
          if (!trackedMessageId && !settled) {
            const initial = await context.waitForNekotinaResponse({
              timeoutMs: Math.min(8_000, this.roundTimeoutMs),
            });
            if (initial && !settled) {
              await inspectMessage(initial);
            }
          }
        } catch (err) {
          finish({
            status: 'error',
            message: err instanceof Error ? err.message : String(err),
          });
        }
      })();
    });
  }
}
