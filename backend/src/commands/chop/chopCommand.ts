import { BaseCommandModule, type CommandExecutionResult } from '../../core/commandModule.js';
import type { CommandContext } from '../../core/commandContext.js';
import {
  InteractionHelper,
  type BotMessage,
  type DiscordButtonComponent,
} from '../../core/interactionHelper.js';
import type { BotCommand } from '../../data/models.js';

export const NEKO_CHOP_COMMAND_ID = 'neko-chop';
export const DEFAULT_CHOP_INTERVAL_SEC = 60;
const MAX_CHOP_MENU_PAGES = 3;

const textHelper = new InteractionHelper();

function extractText(input: BotMessage | string | null | undefined): string {
  if (!input) return '';
  if (typeof input === 'string') return input;
  return textHelper.messageText(input);
}

/**
 * Detects Nekotina's missing axe error: "Para este bosque necesitas el hacha...".
 */
export function isChopMissingAxeError(input: BotMessage | string | null | undefined): boolean {
  const text = extractText(input);
  if (!text) return false;
  return /para\s+este\s+bosque\s+necesitas\s+el\s+hacha/i.test(text);
}

/**
 * Detects Nekotina's forest selection embed (`Bosques para talar`).
 */
export function isChopForestsMenu(input: BotMessage | string | null | undefined): boolean {
  const text = extractText(input);
  if (!text) return false;
  return /bosques\s+para\s+talar/i.test(text);
}

/**
 * Identifies pagination / close navigation buttons (`<-`, `X`, `->`) that must be ignored
 * when selecting a forest button unless page navigation is explicitly required.
 */
export function isChopPaginationOrCloseButton(button: DiscordButtonComponent): boolean {
  const label = (button.label ?? '').trim().toLowerCase();
  const cid = (button.custom_id ?? '').trim().toLowerCase();
  const emoji = (button.emoji?.name ?? '').trim().toLowerCase();

  if (
    label === '<-' ||
    label === '->' ||
    label === 'x' ||
    label === '←' ||
    label === '→' ||
    label === '⬅' ||
    label === '➡' ||
    label === '◀' ||
    label === '▶' ||
    label === '✖' ||
    label === '❌' ||
    label === 'anterior' ||
    label === 'siguiente' ||
    label === 'cerrar' ||
    label === 'cancelar'
  ) {
    return true;
  }

  if (
    emoji === '⬅️' ||
    emoji === '⬅' ||
    emoji === '➡️' ||
    emoji === '➡' ||
    emoji === '◀️' ||
    emoji === '◀' ||
    emoji === '▶️' ||
    emoji === '▶' ||
    emoji === '✖️' ||
    emoji === '✖' ||
    emoji === '❌' ||
    emoji.includes('arrow_left') ||
    emoji.includes('arrow_right') ||
    emoji.includes('prev') ||
    emoji.includes('next') ||
    emoji.includes('close')
  ) {
    return true;
  }

  if (
    /(?:^|[:._-])(prev|previous|next|back|forward|close|cancel|page_prev|page_next|left|right)(?:$|[:._-])/.test(
      cid,
    )
  ) {
    return true;
  }

  return false;
}

export function isChopNextPageButton(button: DiscordButtonComponent): boolean {
  if (button.disabled === true) return false;
  const label = (button.label ?? '').trim().toLowerCase();
  const cid = (button.custom_id ?? '').trim().toLowerCase();
  const emoji = (button.emoji?.name ?? '').trim().toLowerCase();

  return (
    label === '->' ||
    label === '→' ||
    label === '➡' ||
    label === '▶' ||
    label === 'siguiente' ||
    label === 'next' ||
    emoji === '➡️' ||
    emoji === '➡' ||
    emoji === '▶️' ||
    emoji === '▶' ||
    emoji.includes('arrow_right') ||
    /(?:^|[:._-])(next|forward|page_next|right)(?:$|[:._-])/.test(cid)
  );
}

/**
 * Resolves the configured forest index (1-based: 1, 2, 3, ...) from `!chop <N>`
 * or fallback `buttonKeywords` / `buttonCustomIds`. Defaults to 1.
 */
export function resolveChopForestIndex(commandText: string, command?: BotCommand): number {
  const directMatch = commandText.trim().match(/^!chop\s+(\d+)\b/i);
  if (directMatch?.[1]) {
    const parsed = Number(directMatch[1]);
    if (Number.isInteger(parsed) && parsed >= 1) {
      return parsed;
    }
  }

  const hints = [...(command?.buttonCustomIds ?? []), ...(command?.buttonKeywords ?? [])];
  for (const hint of hints) {
    const m = hint.match(/\b(\d+)\b/);
    if (m?.[1]) {
      const parsed = Number(m[1]);
      if (Number.isInteger(parsed) && parsed >= 1) {
        return parsed;
      }
    }
  }

  return 1;
}

export interface ChopButtonSelection {
  button: DiscordButtonComponent | null;
  matchedDisabled: boolean;
  forestButtonsCount: number;
}

/**
 * Selects the forest button corresponding to 1-based `forestIndex` from a `Bosques para talar`
 * message while ignoring pagination/close buttons (`<-`, `X`, `->`).
 */
export function selectChopForestButton(
  buttons: DiscordButtonComponent[],
  forestIndex: number,
  pageOffset = 0,
): ChopButtonSelection {
  const forestButtons = buttons.filter((btn) => !isChopPaginationOrCloseButton(btn));
  if (forestButtons.length === 0) {
    return { button: null, matchedDisabled: false, forestButtonsCount: 0 };
  }

  const idxStr = String(forestIndex);
  const explicitLabelRegex = new RegExp(`(?:^|\\b)(?:bosque\\s*)?${idxStr}(?:\\b|[.):-])`, 'i');
  const explicitCidRegex = new RegExp(`(?:^|[:._-])(?:forest|bosque|chop)?[_:-]?${idxStr}$`, 'i');

  const explicitMatch = forestButtons.find((btn) => {
    const label = (btn.label ?? '').trim();
    const cid = (btn.custom_id ?? '').trim();
    return (
      label === idxStr ||
      explicitLabelRegex.test(label) ||
      explicitCidRegex.test(cid)
    );
  });

  if (explicitMatch) {
    if (explicitMatch.disabled === true) {
      return {
        button: null,
        matchedDisabled: true,
        forestButtonsCount: forestButtons.length,
      };
    }
    return {
      button: explicitMatch,
      matchedDisabled: false,
      forestButtonsCount: forestButtons.length,
    };
  }

  // Positional 1-based mapping across pages
  const relativeIndex = forestIndex - 1 - pageOffset;
  if (relativeIndex >= 0 && relativeIndex < forestButtons.length) {
    const positional = forestButtons[relativeIndex]!;
    if (positional.disabled === true) {
      return {
        button: null,
        matchedDisabled: true,
        forestButtonsCount: forestButtons.length,
      };
    }
    return {
      button: positional,
      matchedDisabled: false,
      forestButtonsCount: forestButtons.length,
    };
  }

  return {
    button: null,
    matchedDisabled: false,
    forestButtonsCount: forestButtons.length,
  };
}

export class ChopCommandModule extends BaseCommandModule {
  readonly id = NEKO_CHOP_COMMAND_ID;
  readonly name = 'Talar (!chop)';
  readonly defaultIntervalSec = DEFAULT_CHOP_INTERVAL_SEC;
  readonly chainKey = null;

  defaultCommand(): BotCommand {
    return {
      id: this.id,
      name: this.name,
      commandText: '!chop 1',
      category: 'nekotina',
      botTarget: 'Nekotina',
      intervalSec: this.defaultIntervalSec,
      enabled: false,
      autoConfirmButton: true,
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
    return text === '!chop' || text.startsWith('!chop ');
  }

  async execute(context: CommandContext): Promise<CommandExecutionResult> {
    const trimmedCmd = context.commandText.trim();
    const isDirectCommand = /^!chop\s+\d+\b/i.test(trimmedCmd);
    const forestIndex = resolveChopForestIndex(trimmedCmd, context.command);

    context.logger.info(
      `Ejecutando "${trimmedCmd}" (modo=${isDirectCommand ? 'directo' : 'menú'}, bosque=${forestIndex}) en canal ${context.channelId}`,
    );

    let currentMessage: BotMessage | null = await context.sendAndWait(trimmedCmd);

    const cooldownSec = context.interactionHelper.detectCooldownSec(currentMessage);
    if (cooldownSec !== null) {
      context.logger.warn(`Chop en cooldown: ${cooldownSec}s restantes.`);
      return {
        status: 'cooldown',
        cooldownRemainingSec: cooldownSec,
        nextDelaySec: cooldownSec,
        message: `Cooldown detectado (${cooldownSec}s)`,
      };
    }

    if (!currentMessage) {
      context.logger.warn('Chop no recibió respuesta de Nekotina.');
      return { status: 'ok', message: 'Sin respuesta de Nekotina' };
    }

    if (isChopMissingAxeError(currentMessage)) {
      const excerpt = context.interactionHelper.messageText(currentMessage).slice(0, 200);
      context.logger.warn(
        `Alerta en !chop (bosque ${forestIndex}): "${excerpt}". Reintento automático pausado para evitar bucle infinito.`,
        { missingAxe: true, forestIndex, pauseSchedule: true },
      );
      return {
        status: 'skipped',
        message: 'Necesitas el hacha adecuada para este bosque — reintento pausado',
        metadata: {
          mode: isDirectCommand ? 'direct' : 'menu',
          forestIndex,
          missingAxe: true,
          pauseSchedule: true,
        },
      };
    }

    // Menu mode: Nekotina replied with "Bosques para talar" (or bare `!chop` with forest buttons)
    const shouldHandleMenu =
      isChopForestsMenu(currentMessage) ||
      (!isDirectCommand && context.interactionHelper.extractButtons(currentMessage).length > 0);

    if (shouldHandleMenu) {
      let pageOffset = 0;

      for (let page = 0; page < MAX_CHOP_MENU_PAGES; page += 1) {
        const buttons = context.interactionHelper.extractButtons(currentMessage);
        const selection = selectChopForestButton(buttons, forestIndex, pageOffset);

        if (selection.button) {
          const afterClick = await context.interactionHelper.clickButton(
            currentMessage,
            selection.button,
          );
          const clickedId = selection.button.custom_id ?? null;

          if (afterClick) {
            const postCooldown = context.interactionHelper.detectCooldownSec(afterClick);
            if (postCooldown !== null) {
              context.logger.warn(`Chop en cooldown tras seleccionar bosque: ${postCooldown}s.`);
              return {
                status: 'cooldown',
                cooldownRemainingSec: postCooldown,
                nextDelaySec: postCooldown,
                clickedCustomId: clickedId,
                message: `Cooldown detectado (${postCooldown}s)`,
              };
            }

            if (isChopMissingAxeError(afterClick)) {
              const excerpt = context.interactionHelper.messageText(afterClick).slice(0, 200);
              context.logger.warn(
                `Alerta en !chop (bosque ${forestIndex}): "${excerpt}". Reintento automático pausado para evitar bucle infinito.`,
                { missingAxe: true, forestIndex, pauseSchedule: true },
              );
              return {
                status: 'skipped',
                clickedCustomId: clickedId,
                message: 'Necesitas el hacha adecuada para este bosque — reintento pausado',
                metadata: {
                  mode: 'menu',
                  forestIndex,
                  missingAxe: true,
                  pauseSchedule: true,
                },
              };
            }
          }

          context.logger.success(
            `Chop menú: bosque ${forestIndex} seleccionado (${selection.button.label ?? clickedId ?? 'botón'}).`,
          );
          return {
            status: 'ok',
            clickedCustomId: clickedId,
            message: `Bosque ${forestIndex} talado`,
            metadata: {
              mode: 'menu',
              forestIndex,
              clickedLabel: selection.button.label ?? null,
              page,
            },
          };
        }

        if (selection.matchedDisabled) {
          context.logger.warn(
            `Chop menú: el botón del bosque ${forestIndex} está deshabilitado; no se pulsará.`,
          );
          return {
            status: 'skipped',
            clickedCustomId: null,
            message: `Botón de bosque ${forestIndex} deshabilitado`,
            metadata: { mode: 'menu', forestIndex, disabledButton: true },
          };
        }

        // Only use `->` pagination if the requested forest index is beyond this page
        pageOffset += selection.forestButtonsCount;
        if (forestIndex > pageOffset) {
          const nextBtn = buttons.find(isChopNextPageButton);
          if (nextBtn) {
            context.logger.info(`Chop menú: avanzando de página para buscar bosque ${forestIndex}.`);
            const nextPageMsg = await context.interactionHelper.clickButton(currentMessage, nextBtn);
            if (!nextPageMsg) break;
            currentMessage = nextPageMsg;
            continue;
          }
        }
        break;
      }

      context.logger.warn(
        `Chop menú: no se encontró botón habilitado para el bosque ${forestIndex}.`,
      );
      return {
        status: 'ok',
        clickedCustomId: null,
        message: `Sin botón habilitado para bosque ${forestIndex}`,
        metadata: { mode: 'menu', forestIndex },
      };
    }

    context.logger.success(`Chop directo completado (bosque ${forestIndex}).`);
    return {
      status: 'ok',
      message: `Tala completada (bosque ${forestIndex})`,
      metadata: {
        mode: 'direct',
        forestIndex,
      },
    };
  }
}
