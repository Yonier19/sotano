import { BaseCommandModule, type CommandExecutionResult } from '../../core/commandModule.js';
import type { CommandContext } from '../../core/commandContext.js';
import type { BotMessage, DiscordButtonComponent } from '../../core/interactionHelper.js';
import type { BotCommand } from '../../data/models.js';

export const MISSIONS_COMMAND_ID = 'missions';
export const DEFAULT_MISSIONS_INTERVAL_SEC = 1800;
const MAX_CLAIM_CLICKS = 10;

const DEFAULT_CLAIM_KEYWORDS = ['reclamar', 'claim', 'cobrar', 'recoger'];

function findNextClaimButton(
  context: CommandContext,
  message: BotMessage,
  alreadyClickedIds: Set<string>,
): DiscordButtonComponent | null {
  const keywords =
    context.command.buttonKeywords.length > 0
      ? context.command.buttonKeywords
      : DEFAULT_CLAIM_KEYWORDS;

  const enabled = context.interactionHelper.findEnabledButtons(message).filter((btn) => {
    const cid = btn.custom_id;
    return cid === undefined || !alreadyClickedIds.has(cid);
  });

  if (enabled.length === 0) return null;

  // 1. Explicit buttonCustomIds
  for (const target of context.command.buttonCustomIds) {
    const normalized = target.trim().toLowerCase();
    if (!normalized) continue;
    const found = enabled.find((btn) => btn.custom_id?.toLowerCase().includes(normalized));
    if (found) return found;
  }

  // 2. Claim keywords
  for (const kw of keywords) {
    const normalized = kw.trim().toLowerCase();
    if (!normalized) continue;
    const found = enabled.find((btn) => {
      const label = btn.label?.toLowerCase() ?? '';
      const cid = btn.custom_id?.toLowerCase() ?? '';
      return label.includes(normalized) || cid.includes(normalized);
    });
    if (found) return found;
  }

  // 3. Green enabled claim button (style === 3)
  return enabled.find((btn) => btn.style === 3) ?? null;
}

export class MissionsCommandModule extends BaseCommandModule {
  readonly id = MISSIONS_COMMAND_ID;
  readonly name = 'Missions';
  readonly defaultIntervalSec = DEFAULT_MISSIONS_INTERVAL_SEC;
  readonly chainKey = null;

  defaultCommand(): BotCommand {
    return {
      id: this.id,
      name: this.name,
      commandText: '!misiones',
      botTarget: 'Nekotina',
      intervalSec: this.defaultIntervalSec,
      enabled: true,
      autoConfirmButton: true,
      buttonKeywords: [...DEFAULT_CLAIM_KEYWORDS],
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
      text === '!misiones' ||
      text.startsWith('!misiones ') ||
      text === '!missions' ||
      text.startsWith('!missions ')
    );
  }

  async execute(context: CommandContext): Promise<CommandExecutionResult> {
    context.logger.info(`Ejecutando "${context.commandText}" en canal ${context.channelId}`);
    let currentMessage = await context.sendAndWait(context.commandText);

    const cooldownSec = context.interactionHelper.detectCooldownSec(currentMessage);
    if (cooldownSec !== null) {
      context.logger.warn(`Misiones en cooldown: ${cooldownSec}s restantes.`);
      return {
        status: 'cooldown',
        cooldownRemainingSec: cooldownSec,
        nextDelaySec: cooldownSec,
        message: `Cooldown detectado (${cooldownSec}s)`,
      };
    }

    if (!currentMessage) {
      context.logger.warn('Misiones no recibió respuesta de Nekotina.');
      return { status: 'ok', message: 'Sin respuesta de misiones' };
    }

    const clickedCustomIds: string[] = [];
    const seenIds = new Set<string>();

    for (let attempt = 0; attempt < MAX_CLAIM_CLICKS; attempt += 1) {
      const claimButton = findNextClaimButton(context, currentMessage, seenIds);
      if (!claimButton) {
        break;
      }

      if (claimButton.custom_id) {
        seenIds.add(claimButton.custom_id);
        clickedCustomIds.push(claimButton.custom_id);
      }

      context.logger.info(
        `Reclamando misión (${claimButton.custom_id ?? claimButton.label ?? 'button'})`,
      );
      const updated = await context.interactionHelper.clickButton(currentMessage, claimButton);
      if (!updated) {
        break;
      }
      currentMessage = updated;
    }

    const parseResult = await context.missionManager.parseAndEnqueue(context, currentMessage);
    context.logger.success(
      `Misiones procesadas: ${clickedCustomIds.length} reclamadas, ${parseResult.enqueuedCount} pendientes encoladas.`,
    );

    return {
      status: 'ok',
      clickedCustomId: clickedCustomIds[clickedCustomIds.length - 1] ?? null,
      metadata: {
        claimedCount: clickedCustomIds.length,
        clickedCustomIds,
        parsedMissions: parseResult.parsedCount,
        enqueuedMissions: parseResult.enqueuedCount,
      },
    };
  }
}
