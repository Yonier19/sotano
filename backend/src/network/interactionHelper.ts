import crypto from 'node:crypto';
import type { LiveMessageEvent, MessageEventSubscriber } from '../core/commandContext.js';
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
export const DEFAULT_CLICK_CONFIRMATION_TIMEOUT_MS = 2_500;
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
  clickConfirmationTimeoutMs?: number;
}

export interface ClickConfirmationParams {
  accountId: string;
  token: string;
  message: BotMessage;
  button: DiscordButtonComponent;
  subscribeMessageEvents?: MessageEventSubscriber;
  confirmationTimeoutMs?: number;
  maxRetries?: number;
}

export interface ClickConfirmationResult {
  confirmed: boolean;
  httpStatus: number;
  attempts: number;
  updatedMessage: BotMessage | null;
  terminalDetected: boolean;
  dryRun: boolean;
}

export interface ScopedAccountHelperOptions {
  subscribeMessageEvents?: MessageEventSubscriber;
  confirmationTimeoutMs?: number;
  maxRetries?: number;
  onButtonConfirmed?: () => void;
}

const TERMINAL_INTERACTION_PATTERN =
  /¡?crash!?|retiro exitoso|has retirado|retiraste|cobro exitoso|ganaste|perdiste|empate|se acab[oó] el tiempo|tiempo agotado|tiempo terminado|nadie acert[oó]|respuesta correcta|acertaste|correcto!?|partida terminada|evento finalizado|has talado|resultado final|ha terminado/i;

function describeButtonForLog(button: DiscordButtonComponent): string {
  const label = button.label?.trim();
  if (label) return label;
  const emoji = button.emoji?.name?.trim();
  if (emoji) return emoji;
  return button.custom_id?.trim() || 'botón';
}

function serializeButtonsSignature(buttons: DiscordButtonComponent[]): string {
  return buttons
    .map(
      (b) =>
        `${b.custom_id ?? ''}|${b.label ?? ''}|${b.style ?? ''}|${b.disabled === true ? '1' : '0'}`,
    )
    .join(';');
}

export function isTerminalInteractionMessage(
  original: BotMessage,
  candidate: BotMessage,
  helper: CoreInteractionHelper,
): boolean {
  const text = helper.messageText(candidate).replace(/[*_`~]/g, '');
  if (TERMINAL_INTERACTION_PATTERN.test(text)) {
    return true;
  }
  const origButtons = helper.extractButtons(original);
  if (origButtons.length > 0 && candidate.id === original.id) {
    const nextEnabled = helper.findEnabledButtons(candidate);
    if (nextEnabled.length === 0) {
      return true;
    }
  }
  return false;
}

export function didMessageConfirmButtonClick(
  original: BotMessage,
  updated: BotMessage,
  button: DiscordButtonComponent,
  helper: CoreInteractionHelper,
): boolean {
  if (updated.id === original.id) {
    const origButtons = helper.extractButtons(original);
    const nextButtons = helper.extractButtons(updated);

    // Clicked button removed or disabled
    if (button.custom_id) {
      const targetAfter = nextButtons.find((b) => b.custom_id === button.custom_id);
      if (!targetAfter || targetAfter.disabled === true) {
        return true;
      }
    }

    // Component tree or text state changed
    if (serializeButtonsSignature(origButtons) !== serializeButtonsSignature(nextButtons)) {
      return true;
    }
    if (helper.messageText(original).trim() !== helper.messageText(updated).trim()) {
      return true;
    }
    return false;
  }

  // Separate follow-up message in the same channel from the same bot (or embed reply)
  if (updated.channelId === original.channelId) {
    const sameAuthor =
      !updated.authorId || !original.authorId || updated.authorId === original.authorId;
    if (sameAuthor && helper.messageText(updated).trim().length > 0) {
      return true;
    }
  }

  return false;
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
  private readonly clickConfirmationTimeoutMs: number;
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
    this.clickConfirmationTimeoutMs =
      options.clickConfirmationTimeoutMs ?? DEFAULT_CLICK_CONFIRMATION_TIMEOUT_MS;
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
   * Sends a button click verifying HTTP 200/204, confirms its effect via MESSAGE_UPDATE
   * (or state/disabled change) within a short window, retries once on failure/timeout
   * unless the round/event already ended, logs confirmation in LiveLogStore,
   * and reports any failure (custom_id + HTTP status) to DiagnosticEngine (Terminal 3).
   */
  async clickButtonWithConfirmation(
    params: ClickConfirmationParams,
  ): Promise<ClickConfirmationResult> {
    const { accountId, token, message, button, subscribeMessageEvents } = params;
    const buttonLabel = describeButtonForLog(button);
    const customId = button.custom_id ?? 'sin-custom-id';
    const timeoutMs = params.confirmationTimeoutMs ?? this.clickConfirmationTimeoutMs;
    const maxRetries = Math.max(0, params.maxRetries ?? 1);
    const totalAttempts = 1 + maxRetries;

    if (this.isDryRun()) {
      const sim = await this.sendButtonClick({ accountId, token, message, button });
      this.liveLogStore?.append({
        level: 'success',
        source: 'interactionHelper',
        accountId,
        message: `Botón "${buttonLabel}" presionado y confirmado [HTTP ${sim.status}] (dry-run)`,
        metadata: {
          custom_id: customId,
          label: buttonLabel,
          status: sim.status,
          attempts: 1,
          dryRun: true,
        },
      });
      return {
        confirmed: true,
        httpStatus: sim.status,
        attempts: 1,
        updatedMessage: null,
        terminalDetected: false,
        dryRun: true,
      };
    }

    let lastHttpStatus = 0;
    let lastError: unknown = null;

    for (let attempt = 1; attempt <= totalAttempts; attempt += 1) {
      let terminalObserved = false;
      let latestUpdated: BotMessage | null = null;
      let unsubscribe: () => void = () => undefined;
      let confirmTimer: ReturnType<typeof setTimeout> | null = null;
      let resolveConfirmation: ((msg: BotMessage | null) => void) | null = null;
      let confirmationSettled = false;

      const settleConfirmation = (msg: BotMessage | null) => {
        if (confirmationSettled) return;
        confirmationSettled = true;
        if (confirmTimer) {
          clearTimeout(confirmTimer);
          confirmTimer = null;
        }
        unsubscribe();
        resolveConfirmation?.(msg);
      };

      const confirmationPromise: Promise<BotMessage | null> | null = subscribeMessageEvents
        ? new Promise<BotMessage | null>((resolve) => {
            resolveConfirmation = resolve;
            unsubscribe = subscribeMessageEvents((event: LiveMessageEvent) => {
              if (event.message.channelId !== message.channelId) return;
              if (
                event.type === 'MESSAGE_UPDATE' &&
                event.message.id === message.id
              ) {
                latestUpdated = event.message;
                if (isTerminalInteractionMessage(message, event.message, this)) {
                  terminalObserved = true;
                }
                if (didMessageConfirmButtonClick(message, event.message, button, this)) {
                  settleConfirmation(event.message);
                }
              } else if (
                event.type === 'MESSAGE_CREATE' &&
                event.message.id !== message.id &&
                didMessageConfirmButtonClick(message, event.message, button, this)
              ) {
                latestUpdated = event.message;
                if (isTerminalInteractionMessage(message, event.message, this)) {
                  terminalObserved = true;
                }
                settleConfirmation(event.message);
              }
            });
          })
        : null;

      try {
        const res = await this.sendButtonClick({ accountId, token, message, button });
        lastHttpStatus = res.status;

        if (!confirmationPromise) {
          this.liveLogStore?.append({
            level: 'success',
            source: 'interactionHelper',
            accountId,
            message: `Botón "${buttonLabel}" presionado y confirmado [HTTP ${res.status}]`,
            metadata: {
              custom_id: customId,
              label: buttonLabel,
              status: res.status,
              attempts: attempt,
              confirmedBy: 'http',
            },
          });
          return {
            confirmed: true,
            httpStatus: res.status,
            attempts: attempt,
            updatedMessage: null,
            terminalDetected: false,
            dryRun: false,
          };
        }

        // Wait within the short confirmation window for MESSAGE_UPDATE / state change
        if (!confirmationSettled) {
          confirmTimer = setTimeout(() => {
            settleConfirmation(null);
          }, timeoutMs);
        }

        const confirmedMsg = await confirmationPromise;
        if (confirmedMsg) {
          this.liveLogStore?.append({
            level: 'success',
            source: 'interactionHelper',
            accountId,
            message: `Botón "${buttonLabel}" presionado y confirmado [HTTP ${res.status}]`,
            metadata: {
              custom_id: customId,
              label: buttonLabel,
              status: res.status,
              attempts: attempt,
              confirmedBy: 'message_update',
              terminalDetected: terminalObserved,
            },
          });
          return {
            confirmed: true,
            httpStatus: res.status,
            attempts: attempt,
            updatedMessage: confirmedMsg,
            terminalDetected: terminalObserved,
            dryRun: false,
          };
        }

        // Timed out without MESSAGE_UPDATE confirmation
        if (terminalObserved) {
          this.liveLogStore?.append({
            level: 'info',
            source: 'interactionHelper',
            accountId,
            message: `Botón "${buttonLabel}" [HTTP ${res.status}]: partida/evento finalizado antes de reintentar.`,
            metadata: { custom_id: customId, status: res.status, attempts: attempt },
          });
          return {
            confirmed: false,
            httpStatus: res.status,
            attempts: attempt,
            updatedMessage: latestUpdated,
            terminalDetected: true,
            dryRun: false,
          };
        }

        if (attempt < totalAttempts) {
          this.liveLogStore?.append({
            level: 'warn',
            source: 'interactionHelper',
            accountId,
            message: `Botón "${buttonLabel}" sin confirmación MESSAGE_UPDATE [HTTP ${res.status}] (custom_id=${customId}); reintentando (${attempt + 1}/${totalAttempts})...`,
            metadata: { custom_id: customId, status: res.status, attempt },
          });
          continue;
        }

        const timeoutDetail = `Botón "${buttonLabel}" (custom_id=${customId}) no recibió confirmación MESSAGE_UPDATE tras ${attempt} intento(s) [HTTP ${res.status}].`;
        this.liveLogStore?.append({
          level: 'warn',
          source: 'interactionHelper',
          accountId,
          message: timeoutDetail,
          metadata: { custom_id: customId, status: res.status, attempts: attempt },
        });
        this.diagnosticEngine?.recordError(
          'interactionHelper',
          `Clic sin confirmación (${customId}) [HTTP ${res.status}]`,
          timeoutDetail,
          {
            accountId,
            sample: {
              custom_id: customId,
              label: buttonLabel,
              httpStatus: res.status,
              attempts: attempt,
              messageId: message.id,
              channelId: message.channelId,
            },
          },
        );

        return {
          confirmed: false,
          httpStatus: res.status,
          attempts: attempt,
          updatedMessage: null,
          terminalDetected: false,
          dryRun: false,
        };
      } catch (err) {
        settleConfirmation(null);
        lastError = err;
        lastHttpStatus = err instanceof DiscordInteractionHttpError ? err.status : 0;

        if (terminalObserved) {
          this.liveLogStore?.append({
            level: 'info',
            source: 'interactionHelper',
            accountId,
            message: `Reintento omitido para botón "${buttonLabel}" (custom_id=${customId}): partida/evento ya finalizado.`,
            metadata: { custom_id: customId, status: lastHttpStatus, attempts: attempt },
          });
          return {
            confirmed: false,
            httpStatus: lastHttpStatus,
            attempts: attempt,
            updatedMessage: latestUpdated,
            terminalDetected: true,
            dryRun: false,
          };
        }

        if (attempt < totalAttempts) {
          this.liveLogStore?.append({
            level: 'warn',
            source: 'interactionHelper',
            accountId,
            message: `Fallo al presionar "${buttonLabel}" (custom_id=${customId}, HTTP ${lastHttpStatus || 'ERR'}); reintentando (${attempt + 1}/${totalAttempts})...`,
            metadata: { custom_id: customId, status: lastHttpStatus, attempt },
          });
          continue;
        }

        const errMessage = err instanceof Error ? err.message : String(err);
        this.diagnosticEngine?.recordError(
          'interactionHelper',
          `Fallo definitivo al presionar botón (${customId}) [HTTP ${lastHttpStatus || 'ERR'}]`,
          `Botón "${buttonLabel}" (custom_id=${customId}) falló tras ${attempt} intento(s) con HTTP ${lastHttpStatus || 'ERR'}: ${errMessage}`,
          {
            accountId,
            sample: {
              custom_id: customId,
              label: buttonLabel,
              httpStatus: lastHttpStatus,
              attempts: attempt,
              error: errMessage,
            },
          },
        );
        throw err;
      }
    }

    if (lastError) {
      throw lastError;
    }

    return {
      confirmed: false,
      httpStatus: lastHttpStatus,
      attempts: totalAttempts,
      updatedMessage: null,
      terminalDetected: false,
      dryRun: false,
    };
  }

  /**
   * Creates a scoped CoreInteractionHelper bound to an account + token for use in CommandContext.
   */
  forAccount(
    accountId: string,
    getToken: () => Promise<string | null>,
    options: ScopedAccountHelperOptions = {},
  ): CoreInteractionHelper {
    return new CoreInteractionHelper(async (message, button) => {
      if (this.isDryRun()) {
        const simRes = await this.clickButtonWithConfirmation({
          accountId,
          token: 'dry-run',
          message,
          button,
          confirmationTimeoutMs: options.confirmationTimeoutMs,
          maxRetries: options.maxRetries,
        });
        if (simRes.confirmed) {
          options.onButtonConfirmed?.();
        }
        return this.onAfterClickWait ? this.onAfterClickWait(accountId, message) : null;
      }

      const token = await getToken();
      if (!token) {
        throw new Error(`No token available for account "${accountId}" to click button`);
      }

      const result = await this.clickButtonWithConfirmation({
        accountId,
        token,
        message,
        button,
        subscribeMessageEvents: options.subscribeMessageEvents,
        confirmationTimeoutMs: options.confirmationTimeoutMs,
        maxRetries: options.maxRetries,
      });

      if (result.confirmed) {
        options.onButtonConfirmed?.();
      }

      if (result.updatedMessage) {
        return result.updatedMessage;
      }
      return this.onAfterClickWait ? this.onAfterClickWait(accountId, message) : null;
    });
  }
}

export { CoreInteractionHelper as InteractionHelper };
