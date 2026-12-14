import {
  checkCasinoPreconditions,
  serializeButtonsForInspector,
} from '../../core/casinoUtils.js';
import type { CommandContext, LiveMessageEvent } from '../../core/commandContext.js';
import { BaseCommandModule, type CommandExecutionResult } from '../../core/commandModule.js';
import type { BotMessage, DiscordButtonComponent } from '../../core/interactionHelper.js';
import type { BlackjackConfig, BotCommand } from '../../data/models.js';

export const BLACKJACK_COMMAND_ID = 'blackjack';
export const DEFAULT_BLACKJACK_INTERVAL_SEC = 45;
const DEFAULT_ROUND_TIMEOUT_MS = 35_000;
const DEFAULT_CLICK_DELAY_RANGE_MS: [number, number] = [600, 1200];
const MAX_ACTIONS_PER_HAND = 12;

export interface ParsedBlackjackState {
  playerTotal: number | null;
  isSoft: boolean;
  dealerUpcard: number | null;
  outcome: 'win' | 'blackjack' | 'loss' | 'draw' | null;
}

/**
 * Strips common Discord Markdown formatting (`*`, `_`, `` ` ``, `~`) without altering text content.
 */
export function stripDiscordMarkdown(text: string): string {
  return text.replace(/[*_`~]/g, '');
}

/**
 * Extracts complete raw text combining `content`, `embed.title`, `embed.description`,
 * all `embed.fields` (`name: value`), and `embed.footer.text`.
 */
export function extractBlackjackRawText(message: BotMessage | null | undefined): string {
  if (!message) return '';
  const lines: string[] = [];
  if (message.content) lines.push(message.content);
  for (const embed of message.embeds ?? []) {
    if (embed.title) lines.push(embed.title);
    if (embed.description) lines.push(embed.description);
    for (const field of embed.fields ?? []) {
      const name = field.name?.trim() ?? '';
      const value = field.value?.trim() ?? '';
      if (name && value) {
        lines.push(`${name}: ${value}`);
      } else if (name) {
        lines.push(name);
      } else if (value) {
        lines.push(value);
      }
    }
    if (embed.footer?.text) lines.push(embed.footer.text);
  }
  return lines.join('\n');
}

function resolveSoftPair(low: number, high: number): { total: number; isSoft: boolean } {
  const candidates = [low, high].filter((n) => Number.isInteger(n) && n >= 2 && n <= 31);
  const validUnder21 = candidates.filter((n) => n <= 21);
  if (validUnder21.length > 0) {
    const best = Math.max(...validUnder21);
    const min = Math.min(...candidates);
    return { total: best, isSoft: best > min && best <= 21 };
  }
  return { total: Math.min(...candidates), isSoft: false };
}

function parseCardValue(token: string): number | null {
  const clean = token.trim().toUpperCase();
  if (clean === 'A' || clean === 'AS') return 11;
  if (clean === 'K' || clean === 'Q' || clean === 'J' || clean === '10') return 10;
  const num = Number(clean);
  if (Number.isInteger(num) && num >= 2 && num <= 11) return num;
  return null;
}

function parsePlayerSegment(segment: string): { total: number; isSoft: boolean } | null {
  // 1. Soft Ace notation like "7/17" or "(7/17)"
  const softMatch = segment.match(/\b(\d{1,2})\s*\/\s*(\d{1,2})\b/);
  if (softMatch?.[1] && softMatch[2]) {
    const a = Number(softMatch[1]);
    const b = Number(softMatch[2]);
    if (a >= 2 && b >= 2 && Math.abs(b - a) === 10) {
      return resolveSoftPair(a, b);
    }
  }

  // 2. Parenthesized/bracketed score like "(15)" or "[18]"
  const parenMatch = segment.match(/[(\[]\s*(\d{1,2})\s*[)\]]/);
  if (parenMatch?.[1]) {
    const val = Number(parenMatch[1]);
    if (val >= 2 && val <= 31) {
      return { total: val, isSoft: false };
    }
  }

  // 3. Explicit labeled number like "Puntos: 15", "Total: 15", "Tu mano: 15"
  const labeledMatch = segment.match(/(?:puntos|puntaje|total|valor)\s*[:=\-]?\s*(\d{1,2})\b/i);
  if (labeledMatch?.[1]) {
    const val = Number(labeledMatch[1]);
    if (val >= 2 && val <= 31) {
      return { total: val, isSoft: false };
    }
  }

  // 4. Plain number right after label like "Tu mano: 15" (only when not followed by a suit symbol)
  const plainMatch = segment.match(/:\s*(\d{1,2})(?!\s*[♠♥♦♣])\b/);
  if (plainMatch?.[1]) {
    const val = Number(plainMatch[1]);
    if (val >= 2 && val <= 31) {
      return { total: val, isSoft: false };
    }
  }

  return null;
}

/**
 * Parses Blackjack player score (supporting soft Ace notation like `7/17`, `Tu mano: 15`,
 * `Puntos: 15`, `Total: 15`, and embed `fields`), visible dealer upcard, and terminal outcome.
 */
export function parseBlackjackHand(input: string | BotMessage): ParsedBlackjackState {
  const raw = typeof input === 'string' ? input : extractBlackjackRawText(input);
  const cleaned = stripDiscordMarkdown(raw);
  const lower = cleaned.toLowerCase();

  let outcome: ParsedBlackjackState['outcome'] = null;
  if (/blackjack natural|¡?blackjack!?.*ganaste|ganaste.*blackjack/i.test(lower)) {
    outcome = 'blackjack';
  } else if (/empate|push|tablas|\btie\b/i.test(lower)) {
    outcome = 'draw';
  } else if (/ganaste|victoria|you win|crupier.*pas[oó]|dealer.*bust/i.test(lower)) {
    outcome = 'win';
  } else if (/perdiste|derrota|te pasaste|\bbust\b|you lose|gana el crupier|casa gana/i.test(lower)) {
    outcome = 'loss';
  }

  let playerTotal: number | null = null;
  let isSoft = false;

  const lines = cleaned
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);

  // Inspect player-scoped lines first so we never confuse dealer score with player score
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (/(?:crupier|dealer|banca|casa)\b/i.test(line)) continue;

    if (/(?:tu mano|jugador|player|tus cartas|tus puntos|puntos|puntaje|total)\b/i.test(line)) {
      const combined =
        i + 1 < lines.length && !/(?:crupier|dealer|banca|casa)\b/i.test(lines[i + 1]!)
          ? `${line} ${lines[i + 1]}`
          : line;
      const found = parsePlayerSegment(line) ?? parsePlayerSegment(combined);
      if (found) {
        playerTotal = found.total;
        isSoft = found.isSoft;
        break;
      }
    }
  }

  // Fallback across whole non-dealer text for soft pair (e.g. "7/17") or "Puntos: 15" / "Total: 15"
  if (playerTotal === null) {
    const nonDealerText = lines
      .filter((l) => !/(?:crupier|dealer|banca|casa)\b/i.test(l))
      .join('\n');
    const softGlobal = nonDealerText.match(/\b(\d{1,2})\s*\/\s*(\d{1,2})\b/);
    if (softGlobal?.[1] && softGlobal[2]) {
      const a = Number(softGlobal[1]);
      const b = Number(softGlobal[2]);
      if (a >= 2 && b >= 2 && Math.abs(b - a) === 10) {
        const resolved = resolveSoftPair(a, b);
        playerTotal = resolved.total;
        isSoft = resolved.isSoft;
      }
    }
  }

  if (playerTotal === null) {
    const nonDealerText = lines
      .filter((l) => !/(?:crupier|dealer|banca|casa)\b/i.test(l))
      .join('\n');
    const genericScore = nonDealerText.match(
      /(?:tu mano|puntos|puntaje|total|jugador)\s*[:=\-]?\s*(\d{1,2})\b/i,
    );
    if (genericScore?.[1]) {
      const val = Number(genericScore[1]);
      if (val >= 2 && val <= 31) {
        playerTotal = val;
      }
    }
  }

  // Parse visible dealer upcard
  let dealerUpcard: number | null = null;
  for (const line of lines) {
    if (!/(?:crupier|dealer|banca|casa)\b/i.test(line)) continue;

    const softDealer = line.match(/\b(\d{1,2})\s*\/\s*(\d{1,2})\b/);
    if (softDealer?.[1] && softDealer[2]) {
      const resolved = resolveSoftPair(Number(softDealer[1]), Number(softDealer[2]));
      dealerUpcard = resolved.total <= 11 ? resolved.total : Number(softDealer[1]);
      break;
    }

    const parenDealer = line.match(/[(\[]\s*(\d{1,2})\s*[)\]]/);
    if (parenDealer?.[1]) {
      const val = Number(parenDealer[1]);
      if (val >= 2 && val <= 11) {
        dealerUpcard = val;
        break;
      }
    }

    const cardMatch = line.match(
      /(?:crupier|dealer|banca|casa)\b[^0-9AKQJ]*(10|[2-9]|11|A|K|Q|J)\b/i,
    );
    if (cardMatch?.[1]) {
      const parsed = parseCardValue(cardMatch[1]);
      if (parsed !== null) {
        dealerUpcard = parsed;
        break;
      }
    }
  }

  if (!isSoft) {
    isSoft = /soft|suave/i.test(cleaned);
  }

  return { playerTotal, isSoft, dealerUpcard, outcome };
}

export function decideBlackjackAction(
  parsed: ParsedBlackjackState,
  config: BlackjackConfig,
): 'hit' | 'stand' {
  const total = parsed.playerTotal;
  if (total === null) {
    return 'stand';
  }
  if (total >= 21) {
    return 'stand';
  }

  if (config.useBasicStrategy && parsed.dealerUpcard !== null) {
    const dealer = parsed.dealerUpcard;
    if (parsed.isSoft) {
      if (total <= 17) return 'hit';
      if (total === 18) return dealer >= 9 ? 'hit' : 'stand';
      return 'stand';
    }
    // Classic hard-hand basic strategy
    if (total <= 11) return 'hit';
    if (total === 12) return dealer >= 4 && dealer <= 6 ? 'stand' : 'hit';
    if (total >= 13 && total <= 16) return dealer >= 2 && dealer <= 6 ? 'stand' : 'hit';
    return total < config.standOn ? 'hit' : 'stand';
  }

  return total < config.standOn ? 'hit' : 'stand';
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function recordBlackjackDiagnostic(params: {
  context: CommandContext;
  reasonTitle: string;
  rawText: string;
  buttons: DiscordButtonComponent[];
}): void {
  const { context, reasonTitle, rawText, buttons } = params;
  const descriptors = serializeButtonsForInspector(buttons);
  const compactButtons = descriptors
    .map(
      (b) =>
        `{label=${JSON.stringify(b.label)}, emoji=${JSON.stringify(b.emoji)}, custom_id=${JSON.stringify(b.custom_id)}, style=${b.style}, disabled=${b.disabled}}`,
    )
    .join('; ');

  const compactText = rawText.replace(/\s+/g, ' ').trim().slice(0, 350);
  const detail = `Embed/Texto: "${compactText || '(vacío)'}" | Botones (${descriptors.length}): ${
    compactButtons || 'ninguno'
  }`;

  context.logger.error(`[Blackjack:Diagnóstico] ${reasonTitle} — ${detail}`, {
    rawText,
    buttons: descriptors,
  });

  context.diagnosticEngine?.recordUnhandled('casino:blackjack', reasonTitle, detail, {
    accountId: context.account.id,
    commandId: context.command.id,
    sample: {
      rawText,
      buttons: descriptors,
    },
  });
}

export class BlackjackCommandModule extends BaseCommandModule {
  readonly id = BLACKJACK_COMMAND_ID;
  readonly name = 'Blackjack';
  readonly defaultIntervalSec = DEFAULT_BLACKJACK_INTERVAL_SEC;
  readonly chainKey = null;

  private readonly roundTimeoutMs: number;
  private readonly clickDelayRangeMs: [number, number];
  private readonly randomFn: () => number;

  constructor(
    options: {
      roundTimeoutMs?: number;
      clickDelayRangeMs?: [number, number];
      randomFn?: () => number;
    } = {},
  ) {
    super();
    this.roundTimeoutMs = options.roundTimeoutMs ?? DEFAULT_ROUND_TIMEOUT_MS;
    this.clickDelayRangeMs = options.clickDelayRangeMs ?? DEFAULT_CLICK_DELAY_RANGE_MS;
    this.randomFn = options.randomFn ?? Math.random;
  }

  defaultCommand(): BotCommand {
    return {
      id: this.id,
      name: this.name,
      commandText: '*blackjack',
      botTarget: 'Sotano',
      intervalSec: this.defaultIntervalSec,
      enabled: false,
      autoConfirmButton: true,
      buttonKeywords: ['pedir', 'carta', 'hit', 'plantarse', 'quedarse', 'stand'],
      buttonCustomIds: [],
      chainAfterId: null,
      chainDelayMinSec: 0,
      chainDelayMaxSec: 0,
    };
  }

  matches(command: BotCommand): boolean {
    if (command.id.toLowerCase() === this.id) return true;
    const text = command.commandText.trim().toLowerCase();
    return (
      text === '*blackjack' ||
      text.startsWith('*blackjack ') ||
      text === '*bj' ||
      text.startsWith('*bj ')
    );
  }

  async execute(context: CommandContext): Promise<CommandExecutionResult> {
    const pre = checkCasinoPreconditions(context, 'blackjack');
    if (!pre.ok) {
      return {
        status: pre.nextDelaySec ? 'cooldown' : 'skipped',
        message: pre.reason,
        nextDelaySec: pre.nextDelaySec,
      };
    }

    const betAmount = pre.betAmount;
    const bjCfg = context.currentState.casino.blackjack;
    const fullCommand = `*blackjack ${betAmount}`;

    if (context.isDryRun) {
      await context.sendMessage(fullCommand);
      context.casinoStatsStore?.recordOutcome({
        accountId: context.account.id,
        game: 'blackjack',
        outcome: 'win',
        betAmount,
        returnedAmount: betAmount * 2,
      });
      context.logger.info(
        `[DRY-RUN] Blackjack simulado: ${fullCommand} (standOn=${bjCfg.standOn})`,
      );
      return {
        status: 'ok',
        message: 'Dry-run Blackjack completado',
        metadata: { dryRun: true, betAmount },
      };
    }

    context.logger.info(
      `Iniciando Blackjack: "${fullCommand}" (standOn=${bjCfg.standOn}, basicStrategy=${bjCfg.useBasicStrategy})`,
    );

    let trackedMessageId: string | null = null;
    let trackedMeta: { guildId?: string; applicationId?: string; authorId?: string } = {};
    let actionCount = 0;
    let lastClickedCustomId: string | null = null;
    let lastProcessedSignature = '';
    let settled = false;
    let eventChain: Promise<void> = Promise.resolve();
    const actionsTaken: Array<'hit' | 'stand'> = [];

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
        context.logger.warn('Blackjack excedió el tiempo máximo de espera; liberando lock.');
        finish({
          status: 'error',
          message: 'Timeout en partida de Blackjack',
          clickedCustomId: lastClickedCustomId,
          metadata: { betAmount, actionsTaken },
        });
      }, this.roundTimeoutMs);

      const handleGameMessage = async (incoming: BotMessage) => {
        if (settled) return;
        if (incoming.channelId !== context.channelId) return;
        if (trackedMessageId && incoming.id !== trackedMessageId) return;

        // Preserve guildId / applicationId / authorId across MESSAGE_UPDATE events
        const msg: BotMessage = {
          ...incoming,
          guildId: incoming.guildId ?? trackedMeta.guildId,
          applicationId: incoming.applicationId ?? trackedMeta.applicationId,
          authorId: incoming.authorId ?? trackedMeta.authorId,
        };

        const rawText = extractBlackjackRawText(msg);
        const parsed = parseBlackjackHand(rawText);
        const allButtons = context.interactionHelper.extractButtons(msg);
        const enabledButtons = allButtons.filter((b) => b.disabled !== true);

        if (!trackedMessageId) {
          const looksLikeBj =
            parsed.playerTotal !== null ||
            parsed.outcome !== null ||
            /blackjack|crupier|tu mano|puntos/i.test(stripDiscordMarkdown(rawText)) ||
            allButtons.length > 0;
          if (!looksLikeBj) return;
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

        // Prevent re-processing identical state twice
        const signature = `${msg.id}|${rawText}|${enabledButtons.map((b) => b.custom_id ?? b.label).join(',')}`;
        if (signature === lastProcessedSignature) return;
        lastProcessedSignature = signature;

        // Terminal outcome or all buttons disabled
        if (parsed.outcome !== null || (allButtons.length > 0 && enabledButtons.length === 0)) {
          const finalOutcome =
            parsed.outcome === 'blackjack' || parsed.outcome === 'win'
              ? 'win'
              : parsed.outcome === 'draw'
                ? 'draw'
                : 'loss';

          const returned =
            parsed.outcome === 'blackjack'
              ? Math.round(betAmount * 2.5)
              : finalOutcome === 'win'
                ? betAmount * 2
                : finalOutcome === 'draw'
                  ? betAmount
                  : 0;

          context.casinoStatsStore?.recordOutcome({
            accountId: context.account.id,
            game: 'blackjack',
            outcome: finalOutcome,
            betAmount,
            returnedAmount: returned,
          });

          context.logger.info(
            `Blackjack finalizado (${parsed.outcome ?? 'botones deshabilitados'}): ${finalOutcome.toUpperCase()} (balance ${returned - betAmount >= 0 ? '+' : ''}${returned - betAmount}).`,
          );

          finish({
            status: 'ok',
            clickedCustomId: lastClickedCustomId,
            message: `Blackjack ${finalOutcome}`,
            metadata: {
              betAmount,
              outcome: finalOutcome,
              playerTotal: parsed.playerTotal,
              dealerUpcard: parsed.dealerUpcard,
              actionsTaken,
              returned,
            },
          });
          return;
        }

        if (enabledButtons.length === 0 || actionCount >= MAX_ACTIONS_PER_HAND) {
          return;
        }

        // Diagnostic capture if score could not be parsed
        if (parsed.playerTotal === null) {
          recordBlackjackDiagnostic({
            context,
            reasonTitle: 'No se pudo parsear el puntaje en Blackjack',
            rawText,
            buttons: allButtons,
          });
          finish({
            status: 'error',
            message: 'Puntaje de Blackjack no reconocido (registrado en Terminal 3)',
            metadata: { betAmount, actionsTaken, rawText },
          });
          return;
        }

        const action = decideBlackjackAction(parsed, bjCfg);
        const preferredCustomId =
          action === 'hit' ? bjCfg.hitCustomId : bjCfg.standCustomId;
        const keywords = action === 'hit' ? bjCfg.hitKeywords : bjCfg.standKeywords;

        // Priority: explicit hitCustomId/standCustomId -> hitKeywords/standKeywords
        const targetBtn = context.interactionHelper.findButton(msg, {
          customIds: preferredCustomId ? [preferredCustomId] : undefined,
          keywords,
        });

        if (!targetBtn) {
          recordBlackjackDiagnostic({
            context,
            reasonTitle: `Botón de Blackjack (${action}) no reconocido`,
            rawText,
            buttons: allButtons,
          });
          finish({
            status: 'error',
            message: `Botón de Blackjack (${action}) no reconocido (registrado en Terminal 3)`,
            metadata: { betAmount, actionsTaken },
          });
          return;
        }

        // Natural pre-click delay (600-1200ms) so Discord/bot finishes processing the embed
        const [minDelay, maxDelay] = this.clickDelayRangeMs;
        if (maxDelay > 0) {
          const waitMs =
            minDelay + Math.floor(this.randomFn() * Math.max(1, maxDelay - minDelay + 1));
          if (waitMs > 0) {
            await sleep(waitMs);
          }
        }
        if (settled) return;

        actionCount += 1;
        actionsTaken.push(action);
        lastClickedCustomId = targetBtn.custom_id ?? null;

        context.logger.info(
          `Blackjack mano=${parsed.playerTotal}${parsed.isSoft ? ' (suave)' : ''} vs crupier=${parsed.dealerUpcard ?? '?'} -> ${action.toUpperCase()} (${targetBtn.label ?? targetBtn.custom_id})`,
        );

        const afterClick = await context.interactionHelper.clickButton(msg, targetBtn);
        if (afterClick && !settled) {
          await handleGameMessage(afterClick);
        }
      };

      const onEvent = (event: LiveMessageEvent) => {
        eventChain = eventChain.then(
          () => handleGameMessage(event.message),
          () => handleGameMessage(event.message),
        );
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
              eventChain = eventChain.then(
                () => handleGameMessage(initial),
                () => handleGameMessage(initial),
              );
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
