import { serializeButtonsForInspector } from '../../core/casinoUtils.js';
import type { CommandContext } from '../../core/commandContext.js';
import { BaseCommandModule, type CommandExecutionResult } from '../../core/commandModule.js';
import type { BotMessage } from '../../core/interactionHelper.js';
import type { BotCommand } from '../../data/models.js';

export const SOTANO_CARRERA_COMMAND_ID = 'sotano-carrera';
export const SOTANO_CARRERA_PREMIO_COMMAND_ID = 'sotano-carrera-premio';
export const SOTANO_PUERTAS_COMMAND_ID = 'sotano-puertas';
export const SOTANO_SUPERVIVENCIA_COMMAND_ID = 'sotano-supervivencia';

function hasUnresolvedPlaceholder(text: string): boolean {
  return /<[^>]+>|\[[^\]]+\]/.test(text);
}

export function validateCarreraCommandText(commandText: string): {
  valid: boolean;
  min?: number;
  max?: number;
  reason?: string;
} {
  const trimmed = commandText.trim();
  if (/^\*carrera$/i.test(trimmed)) {
    return { valid: true };
  }

  if (hasUnresolvedPlaceholder(trimmed)) {
    return {
      valid: false,
      reason: 'Elimina los placeholders [min] [max] o ingresa valores numéricos válidos.',
    };
  }

  const parts = trimmed.split(/\s+/);
  if (parts[0]?.toLowerCase() !== '*carrera') {
    return { valid: false, reason: 'El comando debe iniciar con "*carrera".' };
  }
  if (parts.length !== 3) {
    return {
      valid: false,
      reason: 'Usa "*carrera" sin argumentos o "*carrera <min> <max>" con ambos números.',
    };
  }

  const min = Number(parts[1]);
  const max = Number(parts[2]);
  if (!Number.isFinite(min) || !Number.isFinite(max) || min <= 0 || max <= 0) {
    return { valid: false, reason: 'Los valores min y max de "*carrera" deben ser números positivos.' };
  }
  if (min > max) {
    return { valid: false, reason: `En "*carrera", min (${min}) no puede ser mayor que max (${max}).` };
  }

  return { valid: true, min, max };
}

export function validatePrizeCommandText(
  commandText: string,
  expectedPrefix: '*carrerapremio' | '*supervivencia',
): { valid: boolean; prize?: number; reason?: string } {
  const trimmed = commandText.trim();
  const parts = trimmed.split(/\s+/);
  if (parts[0]?.toLowerCase() !== expectedPrefix) {
    return { valid: false, reason: `El comando debe iniciar con "${expectedPrefix} <premio>".` };
  }
  const rawPrize = parts[1]?.trim() ?? '';
  if (!rawPrize || hasUnresolvedPlaceholder(rawPrize)) {
    return {
      valid: false,
      reason: `Debes indicar un premio numérico válido en "${expectedPrefix} <premio>".`,
    };
  }
  const prize = Number(rawPrize.replace(/,/g, ''));
  if (!Number.isFinite(prize) || prize <= 0) {
    return {
      valid: false,
      reason: `El premio "${rawPrize}" en "${expectedPrefix}" debe ser un número positivo.`,
    };
  }
  return { valid: true, prize };
}

async function handleEventButtonsWithInspector(
  context: CommandContext,
  eventId: string,
  response: BotMessage | null,
): Promise<string | null> {
  if (!response) return null;
  const allButtons = context.interactionHelper.extractButtons(response);
  if (allButtons.length === 0) return null;

  const hasConfiguredRule =
    context.command.buttonCustomIds.length > 0 || context.command.buttonKeywords.length > 0;

  if (hasConfiguredRule) {
    const matched = context.interactionHelper.findButton(response, {
      customIds: context.command.buttonCustomIds,
      keywords: context.command.buttonKeywords,
    });
    if (matched) {
      await context.interactionHelper.clickButton(response, matched);
      return matched.custom_id ?? null;
    }
  }

  const descriptors = serializeButtonsForInspector(allButtons);
  const compactList = descriptors
    .map(
      (b) =>
        `{label=${JSON.stringify(b.label)}, emoji=${JSON.stringify(b.emoji)}, custom_id=${JSON.stringify(b.custom_id)}, style=${b.style}, disabled=${b.disabled}}`,
    )
    .join('; ');

  const detail = `Botones detectados en ${eventId} sin regla coincidente: ${compactList}`;
  context.logger.warn(`[Inspector:${eventId}] ${detail}`);
  context.diagnosticEngine?.recordUnhandled(
    `sotano-events:${eventId}`,
    `Botones sin regla en ${eventId}`,
    detail,
    {
      accountId: context.account.id,
      commandId: context.command.id,
      sample: { eventId, buttons: descriptors },
    },
  );

  return null;
}

export class SotanoCarreraCommandModule extends BaseCommandModule {
  readonly id = SOTANO_CARRERA_COMMAND_ID;
  readonly name = 'Evento: Carrera con apuestas (x5)';
  readonly defaultIntervalSec = 1800;
  readonly chainKey = null;

  defaultCommand(): BotCommand {
    return {
      id: this.id,
      name: this.name,
      commandText: '*carrera',
      category: 'sotano-events',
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
    return text === '*carrera' || text.startsWith('*carrera ');
  }

  async execute(context: CommandContext): Promise<CommandExecutionResult> {
    const check = validateCarreraCommandText(context.commandText);
    if (!check.valid) {
      context.logger.warn(`[sotano-carrera] ${check.reason}`);
      return { status: 'skipped', message: check.reason };
    }

    context.logger.info(`Lanzando evento: "${context.commandText}"`);
    const response = await context.sendAndWait(context.commandText);
    const clickedCustomId = await handleEventButtonsWithInspector(context, 'carrera', response);
    return {
      status: 'ok',
      clickedCustomId,
      message: 'Evento *carrera enviado',
      metadata: { min: check.min, max: check.max },
    };
  }
}

export class SotanoCarreraPremioCommandModule extends BaseCommandModule {
  readonly id = SOTANO_CARRERA_PREMIO_COMMAND_ID;
  readonly name = 'Evento Admin: Carrera GRATIS';
  readonly defaultIntervalSec = 3600;
  readonly chainKey = null;

  defaultCommand(): BotCommand {
    return {
      id: this.id,
      name: this.name,
      commandText: '*carrerapremio 25000',
      category: 'sotano-events',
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
    return text === '*carrerapremio' || text.startsWith('*carrerapremio ');
  }

  async execute(context: CommandContext): Promise<CommandExecutionResult> {
    const check = validatePrizeCommandText(context.commandText, '*carrerapremio');
    if (!check.valid) {
      context.logger.warn(`[sotano-carrera-premio] ${check.reason}`);
      return { status: 'skipped', message: check.reason };
    }

    context.logger.info(`Lanzando evento admin: "${context.commandText}"`);
    await context.sendAndWait(context.commandText);
    return {
      status: 'ok',
      message: `Carrera gratis (${check.prize?.toLocaleString()}) lanzada`,
      metadata: { prize: check.prize },
    };
  }
}

export class SotanoPuertasCommandModule extends BaseCommandModule {
  readonly id = SOTANO_PUERTAS_COMMAND_ID;
  readonly name = 'Evento: Las 20 Puertas Misteriosas';
  readonly defaultIntervalSec = 1800;
  readonly chainKey = null;

  defaultCommand(): BotCommand {
    return {
      id: this.id,
      name: this.name,
      commandText: '*puertas',
      category: 'sotano-events',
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
    return text === '*puertas' || text.startsWith('*puertas ');
  }

  async execute(context: CommandContext): Promise<CommandExecutionResult> {
    context.logger.info(`Lanzando evento: "${context.commandText}"`);
    const response = await context.sendAndWait(context.commandText);
    const clickedCustomId = await handleEventButtonsWithInspector(context, 'puertas', response);
    return {
      status: 'ok',
      clickedCustomId,
      message: 'Evento *puertas enviado',
    };
  }
}

export class SotanoSupervivenciaCommandModule extends BaseCommandModule {
  readonly id = SOTANO_SUPERVIVENCIA_COMMAND_ID;
  readonly name = 'Torneo: Puertas Eliminatorias';
  readonly defaultIntervalSec = 3600;
  readonly chainKey = null;

  defaultCommand(): BotCommand {
    return {
      id: this.id,
      name: this.name,
      commandText: '*supervivencia 50000',
      category: 'sotano-events',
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
    return text === '*supervivencia' || text.startsWith('*supervivencia ');
  }

  async execute(context: CommandContext): Promise<CommandExecutionResult> {
    const check = validatePrizeCommandText(context.commandText, '*supervivencia');
    if (!check.valid) {
      context.logger.warn(`[sotano-supervivencia] ${check.reason}`);
      return { status: 'skipped', message: check.reason };
    }

    context.logger.info(`Lanzando torneo: "${context.commandText}"`);
    const response = await context.sendAndWait(context.commandText);
    const clickedCustomId = await handleEventButtonsWithInspector(
      context,
      'supervivencia',
      response,
    );
    return {
      status: 'ok',
      clickedCustomId,
      message: `Torneo *supervivencia (${check.prize?.toLocaleString()}) lanzado`,
      metadata: { prize: check.prize },
    };
  }
}
