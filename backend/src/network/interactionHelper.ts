import crypto from 'node:crypto';
import {
  InteractionHelper as CoreInteractionHelper,
  type BotMessage,
  type ButtonClickTransport,
  type DiscordButtonComponent,
  type DiscordComponentNode,
} from '../core/interactionHelper.js';
import type { LiveLogStore } from '../data/liveLogStore.js';
import type { DiagnosticEngine } from '../diagnostic/diagnosticEngine.js';

export const DISCORD_INTERACTIONS_URL = 'https://discord.com/api/v9/interactions';
const DISCORD_EPOCH_MS = 1420070400000n;

let nonceSequence = 0n;

/**
 * Generates a Discord Snowflake-style numeric nonce string.
 */
export function generateSnowflakeNonce(nowMs: number = Date.now()): string {
  const timestampPart = BigInt(Math.max(0, nowMs)) - DISCORD_EPOCH_MS;
  const randomBits = BigInt(crypto.randomBytes(2).readUInt16BE(0)) & 0x3ffn;
  nonceSequence = (nonceSequence + 1n) & 0xfffn;
  const snowflake = (timestampPart << 22n) | (randomBits << 12n) | nonceSequence;
  return snowflake.toString();
}

export interface DiscordInteractionPayload {
  type: 3;
  nonce: string;
  guild_id?: string;
  channel_id: string;
  message_flags: number;
  message_id: string;
  application_id?: string;
  session_id: string;
  data: {
    component_type: 2;
    custom_id: string;
  };
}

export type FetchLike = (
  input: string,
  init?: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
  },
) => Promise<{ ok: boolean; status: number; text(): Promise<string> }>;

export class DiscordInteractionHttpError extends Error {
  public readonly status: number;
  public readonly responseBody: string;

  constructor(status: number, responseBody: string) {
    super(`Discord interaction failed with HTTP ${status}: ${responseBody}`);
    this.name = 'DiscordInteractionHttpError';
    this.status = status;
    this.responseBody = responseBody;
  }
}

export interface NetworkInteractionHelperOptions {
  fetchFn?: FetchLike;
  dryRun?: () => boolean;
  liveLogStore?: LiveLogStore;
  diagnosticEngine?: DiagnosticEngine;
  onAfterClickWait?: (accountId: string, message: BotMessage) => Promise<BotMessage | null>;
  clickTransport?: ButtonClickTransport;
}

/**
 * Network-capable InteractionHelper:
 * - Tracks `session_id` per account (captured on Discord Gateway READY).
 * - Recursively extracts buttons from Components v1 (ActionRow/Button) and Components v2
 *   (Container, Section/accessory, nested component trees).
 * - Dispatches button clicks to `POST https://discord.com/api/v9/interactions`
 *   with `type: 3`, `component_type: 2`, and Snowflake-style `nonce`.
 */
export class NetworkInteractionHelper extends CoreInteractionHelper {
  private readonly sessionIds = new Map<string, string>();
  private readonly fetchFn: FetchLike;
  private readonly isDryRun: () => boolean;
  private readonly liveLogStore?: LiveLogStore;
  private readonly diagnosticEngine?: DiagnosticEngine;
  private readonly onAfterClickWait?: (
    accountId: string,
    message: BotMessage,
  ) => Promise<BotMessage | null>;

  constructor(options: NetworkInteractionHelperOptions = {}) {
    super(options.clickTransport);
    this.fetchFn =
      options.fetchFn ??
      ((url, init) =>
        globalThis.fetch(url, init) as Promise<{
          ok: boolean;
          status: number;
          text(): Promise<string>;
        }>);
    this.isDryRun = options.dryRun ?? (() => false);
    this.liveLogStore = options.liveLogStore;
    this.diagnosticEngine = options.diagnosticEngine;
    this.onAfterClickWait = options.onAfterClickWait;
  }

  setSessionId(accountId: string, sessionId: string): void {
    const trimmedAccount = accountId.trim();
    const trimmedSession = sessionId.trim();
    if (!trimmedAccount || !trimmedSession) {
      throw new Error('accountId and sessionId must be non-empty strings');
    }
    this.sessionIds.set(trimmedAccount, trimmedSession);
  }

  getSessionId(accountId: string): string | null {
    return this.sessionIds.get(accountId.trim()) ?? null;
  }

  clearSessionId(accountId: string): boolean {
    return this.sessionIds.delete(accountId.trim());
  }

  /**
   * Recursively extracts buttons from arbitrary Components v1 and Components v2 trees.
   */
  extractButtonsFromComponents(components: DiscordComponentNode[] | undefined): DiscordButtonComponent[] {
    if (!components || components.length === 0) {
      return [];
    }
    return this.extractButtons({
      id: 'virtual',
      channelId: 'virtual',
      content: '',
      components,
    });
  }

  buildButtonInteractionPayload(
    accountId: string,
    message: BotMessage,
    button: DiscordButtonComponent,
  ): DiscordInteractionPayload {
    const sessionId = this.getSessionId(accountId);
    if (!sessionId) {
      throw new Error(`Missing Gateway session_id for account "${accountId}"`);
    }
    if (!button.custom_id) {
      throw new Error('Cannot send button interaction without custom_id');
    }

    const payload: DiscordInteractionPayload = {
      type: 3,
      nonce: generateSnowflakeNonce(),
      channel_id: message.channelId,
      message_flags: message.flags ?? 0,
      message_id: message.id,
      session_id: sessionId,
      data: {
        component_type: 2,
        custom_id: button.custom_id,
      },
    };

    if (message.guildId) {
      payload.guild_id = message.guildId;
    }

    // Always derive application_id dynamically from the received message (never hardcoded to Nekotina)
    const rawMsg = message as BotMessage & {
      application_id?: string;
      author?: { id?: string };
    };
    const appId =
      message.applicationId ||
      rawMsg.application_id ||
      message.authorId ||
      rawMsg.author?.id;
    if (appId) {
      payload.application_id = appId;
    }

    return payload;
  }

  async sendButtonClick(params: {
    accountId: string;
    token: string;
    message: BotMessage;
    button: DiscordButtonComponent;
  }): Promise<{ ok: boolean; status: number; payload: DiscordInteractionPayload; dryRun: boolean }> {
    const { accountId, token, message, button } = params;
    if (button.disabled === true) {
      throw new Error('Refusing to click a disabled button');
    }

    if (this.isDryRun()) {
      const simulatedPayload: DiscordInteractionPayload = {
        type: 3,
        nonce: generateSnowflakeNonce(),
        guild_id: message.guildId,
        channel_id: message.channelId,
        message_flags: message.flags ?? 0,
        message_id: message.id,
        application_id: message.applicationId || message.authorId,
        session_id: this.getSessionId(accountId) ?? 'dry-run-session',
        data: {
          component_type: 2,
          custom_id: button.custom_id ?? 'dry-run-button',
        },
      };
      return { ok: true, status: 204, payload: simulatedPayload, dryRun: true };
    }

    const payload = this.buildButtonInteractionPayload(accountId, message, button);

    const response = await this.fetchFn(DISCORD_INTERACTIONS_URL, {
      method: 'POST',
      headers: {
        Authorization: token,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
    });

    if (response.status !== 204 && response.status !== 200) {
      const bodyText = await response.text().catch(() => '');
      const logLevel = response.status >= 400 ? 'error' : 'warn';
      const detail = `POST /api/v9/interactions respondió HTTP ${response.status} (app_id=${payload.application_id ?? 'none'}, guild_id=${payload.guild_id ?? 'none'}, custom_id=${payload.data.custom_id}): ${bodyText || '(sin cuerpo)'}`;

      this.liveLogStore?.append({
        level: logLevel,
        source: 'interactionHelper',
        accountId,
        message: detail,
        metadata: {
          status: response.status,
          custom_id: payload.data.custom_id,
          application_id: payload.application_id,
          guild_id: payload.guild_id,
        },
      });

      this.diagnosticEngine?.recordError(
        'interactionHelper',
        `Discord interaction HTTP ${response.status}`,
        detail,
        {
          accountId,
          sample: {
            status: response.status,
            application_id: payload.application_id,
            guild_id: payload.guild_id,
            channel_id: payload.channel_id,
            message_id: payload.message_id,
            custom_id: payload.data.custom_id,
            body: bodyText,
          },
        },
      );

      if (!response.ok) {
        throw new DiscordInteractionHttpError(response.status, bodyText);
      }
    }

    return { ok: true, status: response.status, payload, dryRun: false };
  }

  /**
   * Creates a scoped CoreInteractionHelper bound to an account + token for use in CommandContext.
   */
  forAccount(accountId: string, getToken: () => Promise<string | null>): CoreInteractionHelper {
    return new CoreInteractionHelper(async (message, button) => {
      if (this.isDryRun()) {
        await this.sendButtonClick({
          accountId,
          token: 'dry-run',
          message,
          button,
        });
        return this.onAfterClickWait ? this.onAfterClickWait(accountId, message) : null;
      }

      const token = await getToken();
      if (!token) {
        throw new Error(`No token available for account "${accountId}" to click button`);
      }

      await this.sendButtonClick({
        accountId,
        token,
        message,
        button,
      });

      return this.onAfterClickWait ? this.onAfterClickWait(accountId, message) : null;
    });
  }
}

export { CoreInteractionHelper as InteractionHelper };
