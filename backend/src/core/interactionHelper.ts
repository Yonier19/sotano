export interface DiscordEmoji {
  id?: string | null;
  name?: string | null;
  animated?: boolean;
}

export interface DiscordButtonComponent {
  type?: number;
  style?: number; // 1=Primary, 2=Secondary, 3=Success(Green), 4=Danger, 5=Link
  label?: string;
  custom_id?: string;
  disabled?: boolean;
  emoji?: DiscordEmoji;
  components?: DiscordComponentNode[];
  accessory?: DiscordComponentNode;
}

export interface DiscordComponentNode {
  type?: number;
  style?: number;
  label?: string;
  custom_id?: string;
  disabled?: boolean;
  emoji?: DiscordEmoji;
  components?: DiscordComponentNode[];
  accessory?: DiscordComponentNode;
}

export interface DiscordActionRow {
  type?: number;
  components?: DiscordComponentNode[];
  accessory?: DiscordComponentNode;
}

export interface DiscordEmbedField {
  name: string;
  value: string;
}

export interface DiscordEmbedImage {
  url?: string;
  proxy_url?: string;
}

export interface DiscordEmbed {
  title?: string;
  description?: string;
  fields?: DiscordEmbedField[];
  footer?: { text?: string };
  image?: DiscordEmbedImage;
  thumbnail?: DiscordEmbedImage;
}

export interface DiscordAttachment {
  id?: string;
  filename?: string;
  url?: string;
  proxy_url?: string;
  content_type?: string;
}

export interface BotMessage {
  id: string;
  channelId: string;
  guildId?: string;
  authorId?: string;
  authorBot?: boolean;
  authorUsername?: string;
  applicationId?: string;
  flags?: number;
  content: string;
  embeds?: DiscordEmbed[];
  components?: DiscordActionRow[];
  attachments?: DiscordAttachment[];
  timestamp?: number;
}

export interface ButtonMatchCriteria {
  customIds?: string[];
  keywords?: string[];
  style?: number;
  includeDisabled?: boolean;
}

export type ButtonClickTransport = (
  message: BotMessage,
  button: DiscordButtonComponent,
) => Promise<BotMessage | null>;

/**
 * Helper for inspecting Discord messages/embeds/buttons, clicking components,
 * and detecting Nekotina cooldowns from text or Discord relative timestamps.
 */
export class InteractionHelper {
  private readonly clickTransport: ButtonClickTransport;

  constructor(clickTransport?: ButtonClickTransport) {
    this.clickTransport = clickTransport ?? (async () => null);
  }

  extractButtons(message: BotMessage | null | undefined): DiscordButtonComponent[] {
    if (!message?.components) {
      return [];
    }
    const buttons: DiscordButtonComponent[] = [];
    const visit = (node: DiscordComponentNode | DiscordActionRow | null | undefined): void => {
      if (!node || typeof node !== 'object') return;
      const candidate = node as DiscordComponentNode;
      const isExplicitButton = candidate.type === 2;
      const isImplicitButton =
        candidate.type === undefined &&
        (candidate.custom_id !== undefined ||
          candidate.label !== undefined ||
          candidate.style !== undefined ||
          candidate.emoji !== undefined) &&
        !Array.isArray(candidate.components);

      if (isExplicitButton || isImplicitButton) {
        buttons.push({
          type: candidate.type ?? 2,
          style: candidate.style,
          label: candidate.label,
          custom_id: candidate.custom_id,
          disabled: candidate.disabled ?? false,
          emoji: candidate.emoji,
        });
      }

      if (candidate.accessory) {
        visit(candidate.accessory);
      }
      if (Array.isArray(candidate.components)) {
        for (const child of candidate.components) {
          visit(child);
        }
      }
    };

    for (const root of message.components) {
      visit(root);
    }
    return buttons;
  }

  findEnabledButtons(message: BotMessage | null | undefined): DiscordButtonComponent[] {
    return this.extractButtons(message).filter((btn) => btn.disabled !== true);
  }

  findButton(
    message: BotMessage | null | undefined,
    criteria: ButtonMatchCriteria,
  ): DiscordButtonComponent | null {
    const candidates = criteria.includeDisabled
      ? this.extractButtons(message)
      : this.findEnabledButtons(message);

    if (candidates.length === 0) {
      return null;
    }

    if (criteria.customIds && criteria.customIds.length > 0) {
      for (const target of criteria.customIds) {
        const normalizedTarget = target.trim().toLowerCase();
        if (!normalizedTarget) continue;
        const match = candidates.find((btn) => {
          const cid = btn.custom_id?.toLowerCase();
          return cid !== undefined && (cid === normalizedTarget || cid.includes(normalizedTarget));
        });
        if (match) return match;
      }
    }

    if (criteria.keywords && criteria.keywords.length > 0) {
      for (const keyword of criteria.keywords) {
        const normalized = keyword.trim().toLowerCase();
        if (!normalized) continue;
        const match = candidates.find((btn) => {
          const label = btn.label?.toLowerCase() ?? '';
          const cid = btn.custom_id?.toLowerCase() ?? '';
          const emojiName = btn.emoji?.name?.toLowerCase() ?? '';
          return (
            label.includes(normalized) ||
            cid.includes(normalized) ||
            emojiName.includes(normalized)
          );
        });
        if (match) return match;
      }
    }

    if (criteria.style !== undefined) {
      const styleMatch = candidates.find((btn) => btn.style === criteria.style);
      if (styleMatch) return styleMatch;
    }

    return null;
  }

  async clickButton(
    message: BotMessage,
    button: DiscordButtonComponent,
  ): Promise<BotMessage | null> {
    if (button.disabled === true) {
      return null;
    }
    return this.clickTransport(message, button);
  }

  messageText(message: BotMessage | null | undefined): string {
    if (!message) return '';
    const parts: string[] = [];
    if (message.content) parts.push(message.content);
    for (const embed of message.embeds ?? []) {
      if (embed.title) parts.push(embed.title);
      if (embed.description) parts.push(embed.description);
      for (const field of embed.fields ?? []) {
        parts.push(field.name, field.value);
      }
      if (embed.footer?.text) parts.push(embed.footer.text);
    }
    return parts.join('\n');
  }

  /**
   * Parses cooldown remaining seconds from Nekotina Spanish/English messages
   * or Discord timestamps (<t:UNIX:R>). Returns null if no cooldown is detected.
   */
  detectCooldownSec(
    message: BotMessage | null | undefined,
    nowMs: number = Date.now(),
  ): number | null {
    const text = this.messageText(message);
    if (!text) return null;

    const lower = text.toLowerCase();
    const hasCooldownSignal =
      /cooldown|espera|vuelve (?:en|a intentar)|puedes volver|podr[aá]s (?:regresar|volver|talar|minar|pescar|usar|intentar|explorar|cometer|trabajar|recolectar)|regresar a (?:las minas|los bosques|pescar)|disponible en|intenta(?:lo)? (?:de nuevo|nuevamente) en|wait|try again|reutilizar|todav[ií]a no|a[uú]n no|enfriamiento/.test(
        lower,
      );

    // 1. Check Discord relative timestamp <t:1700000000:R> when message signals cooldown
    if (hasCooldownSignal) {
      const tsMatch = text.match(/<t:(\d{9,12})(?::[tTdDfFR])?>/);
      if (tsMatch?.[1]) {
        const targetSec = Number(tsMatch[1]);
        const diffSec = Math.ceil(targetSec - nowMs / 1000);
        if (diffSec > 0) {
          return diffSec;
        }
      }
    }

    if (!hasCooldownSignal) {
      return null;
    }

    // 2. Parse explicit duration units (e.g. "1h 20m 15s", "(en 14 segundos)", "(en 2 minutos)")
    let totalSec = 0;
    let matchedUnit = false;

    const unitPattern =
      /(\d+)\s*(?:(h|hr|hrs|hora|horas|hour|hours)|(m|min|mins|minuto|minutos|minute|minutes)|(s|sec|secs|seg|segs|segundo|segundos|second|seconds))\b/gi;

    let match: RegExpExecArray | null;
    while ((match = unitPattern.exec(lower)) !== null) {
      const amount = Number(match[1]);
      if (!Number.isFinite(amount)) continue;
      if (match[2]) {
        totalSec += amount * 3600;
        matchedUnit = true;
      } else if (match[3]) {
        totalSec += amount * 60;
        matchedUnit = true;
      } else if (match[4]) {
        totalSec += amount;
        matchedUnit = true;
      }
    }

    return matchedUnit && totalSec > 0 ? totalSec : null;
  }
}
