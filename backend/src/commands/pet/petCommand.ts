import { BaseCommandModule, type CommandExecutionResult } from '../../core/commandModule.js';
import type { CommandContext } from '../../core/commandContext.js';
import type { BotMessage, DiscordButtonComponent } from '../../core/interactionHelper.js';
import type { BotCommand } from '../../data/models.js';

export const PET_COMMAND_ID = 'pet';
export const DEFAULT_PET_INTERVAL_SEC = 1800;
export const PET_ZONE_SEND_PREFIX = 'nk:pet-zone-send:';
export const PET_ZONES_MENU_MARKER = 'nk.pet-zones-menu.';
export const PET_VIEW_IGNORE_MARKER = 'petview.';
export const PET_EXPLORE_EMOJI_NAME = 'petexplore';
export const PET_ZONES = ['ex_1', 'ex_2', 'ex_3', 'ex_4'] as const;

export type PetZoneId = (typeof PET_ZONES)[number];

/**
 * Returns true if the button is an informational `petview.` button that must be ignored.
 */
export function isPetInfoButton(button: DiscordButtonComponent): boolean {
  const cid = button.custom_id?.toLowerCase() ?? '';
  return cid.includes(PET_VIEW_IGNORE_MARKER);
}

/**
 * Detects a valid pet expedition send button:
 * - NOT a `petview.` informational button
 * - `disabled !== true` (explicitly enabled / `disabled === false`)
 * - `custom_id` starts with `nk:pet-zone-send:` OR `emoji.name === 'petexplore'`
 * - Does NOT require `label` to be present
 */
export function isPetZoneSendButton(button: DiscordButtonComponent): boolean {
  if (button.disabled === true) {
    return false;
  }
  if (isPetInfoButton(button)) {
    return false;
  }
  const cid = button.custom_id ?? '';
  const hasSendPrefix = cid.startsWith(PET_ZONE_SEND_PREFIX);
  const hasExploreEmoji = button.emoji?.name?.toLowerCase() === PET_EXPLORE_EMOJI_NAME;
  return hasSendPrefix || hasExploreEmoji;
}

/**
 * Selects the best enabled pet zone send button from a message, optionally preferring
 * a specific zone (`ex_1`..`ex_4`). Never requires `label`, and ignores `petview.` buttons.
 */
export function selectPetZoneSendButton(
  buttons: DiscordButtonComponent[],
  preferredZone?: PetZoneId | string | null,
): DiscordButtonComponent | null {
  const sendButtons = buttons.filter(isPetZoneSendButton);
  if (sendButtons.length === 0) {
    return null;
  }

  if (preferredZone) {
    const targetZone = preferredZone.trim().toLowerCase();
    const preferred = sendButtons.find((btn) =>
      (btn.custom_id ?? '').toLowerCase().includes(targetZone),
    );
    if (preferred) {
      return preferred;
    }
  }

  // Prefer buttons explicitly matching ex_1..ex_4 in order, otherwise first valid send button
  for (const zone of PET_ZONES) {
    const match = sendButtons.find((btn) => (btn.custom_id ?? '').toLowerCase().includes(zone));
    if (match) {
      return match;
    }
  }

  return sendButtons[0] ?? null;
}

function extractPreferredZone(command: BotCommand): PetZoneId | null {
  const candidates = [...command.buttonCustomIds, ...command.buttonKeywords];
  for (const item of candidates) {
    const lower = item.toLowerCase();
    for (const zone of PET_ZONES) {
      if (lower.includes(zone)) {
        return zone;
      }
    }
  }
  return null;
}

function findPetClaimButton(buttons: DiscordButtonComponent[]): DiscordButtonComponent | null {
  for (const btn of buttons) {
    if (btn.disabled === true || isPetInfoButton(btn) || isPetZoneSendButton(btn)) {
      continue;
    }
    const cid = btn.custom_id?.toLowerCase() ?? '';
    const label = btn.label?.toLowerCase() ?? '';
    if (
      cid.includes('pet-claim') ||
      cid.includes('pet.claim') ||
      cid.includes('claim') ||
      cid.includes('reclamar') ||
      label.includes('reclamar') ||
      label.includes('claim') ||
      label.includes('recoger')
    ) {
      return btn;
    }
  }
  return null;
}

function findPetZonesMenuButton(buttons: DiscordButtonComponent[]): DiscordButtonComponent | null {
  for (const btn of buttons) {
    if (btn.disabled === true || isPetInfoButton(btn)) {
      continue;
    }
    const cid = btn.custom_id?.toLowerCase() ?? '';
    if (cid.includes(PET_ZONES_MENU_MARKER) || cid.includes('pet-zones-menu')) {
      return btn;
    }
  }
  return null;
}

export class PetCommandModule extends BaseCommandModule {
  readonly id = PET_COMMAND_ID;
  readonly name = 'Pet';
  readonly defaultIntervalSec = DEFAULT_PET_INTERVAL_SEC;
  readonly chainKey = null;

  private readonly defaultZone: PetZoneId | null;

  constructor(defaultZone: PetZoneId | null = null) {
    super();
    this.defaultZone = defaultZone;
  }

  defaultCommand(): BotCommand {
    return {
      id: this.id,
      name: this.name,
      commandText: '!pet',
      intervalSec: this.defaultIntervalSec,
      enabled: true,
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
    return text === '!pet' || text.startsWith('!pet ');
  }

  async execute(context: CommandContext): Promise<CommandExecutionResult> {
    context.logger.info(`Ejecutando "${context.commandText}" en canal ${context.channelId}`);
    let currentMessage: BotMessage | null = await context.sendAndWait(context.commandText);

    const cooldownSec = context.interactionHelper.detectCooldownSec(currentMessage);
    if (cooldownSec !== null) {
      context.logger.warn(`Pet en cooldown: ${cooldownSec}s restantes.`);
      return {
        status: 'cooldown',
        cooldownRemainingSec: cooldownSec,
        nextDelaySec: cooldownSec,
        message: `Cooldown detectado (${cooldownSec}s)`,
      };
    }

    if (!currentMessage) {
      context.logger.warn('Pet no recibió respuesta de Nekotina.');
      return { status: 'ok', message: 'Sin respuesta de Nekotina' };
    }

    let claimed = false;
    let openedZonesMenu = false;
    let lastClickedCustomId: string | null = null;

    // 1. Claim completed pet expedition if a claim button is available
    const initialButtons = context.interactionHelper.extractButtons(currentMessage);
    const claimBtn = findPetClaimButton(initialButtons);
    if (claimBtn) {
      context.logger.info(`Reclamando expedición de pet (${claimBtn.custom_id ?? claimBtn.label})`);
      const afterClaim = await context.interactionHelper.clickButton(currentMessage, claimBtn);
      claimed = true;
      lastClickedCustomId = claimBtn.custom_id ?? null;
      if (afterClaim) {
        currentMessage = afterClaim;
      }
    }

    // 2. Open zones menu (`nk.pet-zones-menu.`) if present and send button isn't already shown
    const buttonsBeforeMenu = context.interactionHelper.extractButtons(currentMessage);
    const preferredZone = extractPreferredZone(context.command) ?? this.defaultZone;
    let sendBtn = selectPetZoneSendButton(buttonsBeforeMenu, preferredZone);

    if (!sendBtn) {
      const menuBtn = findPetZonesMenuButton(buttonsBeforeMenu);
      if (menuBtn) {
        context.logger.info(`Abriendo menú de zonas de pet (${menuBtn.custom_id})`);
        const menuMessage = await context.interactionHelper.clickButton(currentMessage, menuBtn);
        openedZonesMenu = true;
        lastClickedCustomId = menuBtn.custom_id ?? null;
        if (menuMessage) {
          currentMessage = menuMessage;
        }
        const menuButtons = context.interactionHelper.extractButtons(currentMessage);
        sendBtn = selectPetZoneSendButton(menuButtons, preferredZone);
      }
    }

    // 3. Click expedition send button (`nk:pet-zone-send:` or `emoji === "petexplore"`, disabled === false)
    if (sendBtn && currentMessage) {
      await context.interactionHelper.clickButton(currentMessage, sendBtn);
      lastClickedCustomId = sendBtn.custom_id ?? null;
      context.logger.success(
        `Pet enviado a zona (${sendBtn.custom_id ?? sendBtn.emoji?.name ?? 'petexplore'}).`,
      );
      return {
        status: 'ok',
        clickedCustomId: lastClickedCustomId,
        metadata: {
          claimed,
          openedZonesMenu,
          sentZoneCustomId: sendBtn.custom_id ?? null,
          preferredZone,
        },
      };
    }

    context.logger.info('Pet revisado sin botón de envío disponible.');
    return {
      status: 'ok',
      clickedCustomId: lastClickedCustomId,
      metadata: {
        claimed,
        openedZonesMenu,
        sentZoneCustomId: null,
      },
    };
  }
}
