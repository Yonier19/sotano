import type { BotMessage } from './interactionHelper.js';
import type { CommandContext } from './commandContext.js';

export interface AutoRepairResult {
  triggered: boolean;
  reason?: 'reactive' | 'hybrid-threshold';
  mineCount: number;
}

export interface AutoRepairManager {
  incrementMineCount(accountId: string): number;
  getMineCount(accountId: string): number;
  resetMineCount(accountId: string): void;
  onMineCompleted(
    context: CommandContext,
    mineCount: number,
    response?: BotMessage | null,
  ): Promise<AutoRepairResult>;
}

export interface DefaultAutoRepairOptions {
  /** Optional hybrid mine-count interval to proactively trigger repair (0 disables proactive threshold). */
  hybridEveryNMines?: number;
}

/**
 * Default hybrid/reactive AutoRepairManager:
 * - Tracks per-account mine count in memory.
 * - Reactively triggers repair when Nekotina response matches `autoRepair.triggerKeywords`.
 * - Optionally triggers proactively every `hybridEveryNMines` mines.
 */
export class DefaultAutoRepairManager implements AutoRepairManager {
  private readonly mineCounts = new Map<string, number>();
  private readonly lastRepairAt = new Map<string, number>();
  private readonly hybridEveryNMines: number;

  constructor(options: DefaultAutoRepairOptions = {}) {
    this.hybridEveryNMines = options.hybridEveryNMines ?? 0;
  }

  incrementMineCount(accountId: string): number {
    const next = (this.mineCounts.get(accountId) ?? 0) + 1;
    this.mineCounts.set(accountId, next);
    return next;
  }

  getMineCount(accountId: string): number {
    return this.mineCounts.get(accountId) ?? 0;
  }

  resetMineCount(accountId: string): void {
    this.mineCounts.set(accountId, 0);
  }

  async onMineCompleted(
    context: CommandContext,
    mineCount: number,
    response?: BotMessage | null,
  ): Promise<AutoRepairResult> {
    const config = context.currentState.autoRepair;
    if (!config.enabled || !config.commandText.trim()) {
      return { triggered: false, mineCount };
    }

    const now = Date.now();
    const last = this.lastRepairAt.get(context.account.id) ?? 0;
    if (config.cooldownSec > 0 && now - last < config.cooldownSec * 1000) {
      return { triggered: false, mineCount };
    }

    const responseText = context.interactionHelper.messageText(response).toLowerCase();
    const reactiveMatch =
      responseText.length > 0 &&
      config.triggerKeywords.some((kw) => responseText.includes(kw.toLowerCase()));

    const hybridMatch =
      this.hybridEveryNMines > 0 && mineCount > 0 && mineCount % this.hybridEveryNMines === 0;

    if (!reactiveMatch && !hybridMatch) {
      return { triggered: false, mineCount };
    }

    const reason = reactiveMatch ? 'reactive' : 'hybrid-threshold';
    this.lastRepairAt.set(context.account.id, now);
    context.logger.info(
      `AutoRepair activado (${reason}, minadas=${mineCount}): enviando "${config.commandText}"`,
    );

    const repairResponse = await context.sendAndWait(config.commandText);
    if (config.autoConfirmButton && repairResponse) {
      const btn = context.interactionHelper.findButton(repairResponse, {
        customIds: config.buttonCustomIds,
        keywords: config.buttonKeywords,
        style: 3,
      });
      if (btn) {
        await context.interactionHelper.clickButton(repairResponse, btn);
      }
    }

    return { triggered: true, reason, mineCount };
  }
}

export interface ParsedMissionItem {
  raw: string;
  completed: boolean;
}

export interface MissionParseResult {
  parsedCount: number;
  enqueuedCount: number;
  missions: ParsedMissionItem[];
}

export interface MissionManager {
  parseAndEnqueue(
    context: CommandContext,
    message: BotMessage | null,
  ): Promise<MissionParseResult>;
  getQueue(accountId: string): ParsedMissionItem[];
  clearQueue(accountId: string): void;
}

/**
 * Default MissionManager that parses mission lines from Nekotina `!misiones`
 * responses and queues incomplete missions per account.
 */
export class DefaultMissionManager implements MissionManager {
  private readonly queues = new Map<string, ParsedMissionItem[]>();

  async parseAndEnqueue(
    context: CommandContext,
    message: BotMessage | null,
  ): Promise<MissionParseResult> {
    if (!message) {
      return { parsedCount: 0, enqueuedCount: 0, missions: [] };
    }

    const text = context.interactionHelper.messageText(message);
    const lines = text
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);

    const parsed: ParsedMissionItem[] = [];
    for (const line of lines) {
      // Match progress markers like "(3/10)" or "[5/5]" or bullet/numbered mission lines
      if (/\(\s*\d+\s*\/\s*\d+\s*\)|\[\s*\d+\s*\/\s*\d+\s*\]|^\d+[.)]\s+|^[•\-*]/.test(line)) {
        const progressMatch = line.match(/[(\[]\s*(\d+)\s*\/\s*(\d+)\s*[)\]]/);
        const completed =
          (progressMatch !== null && Number(progressMatch[1]) >= Number(progressMatch[2])) ||
          /✅|completad|reclamad/i.test(line);
        parsed.push({ raw: line, completed });
      }
    }

    const pending = parsed.filter((m) => !m.completed);
    this.queues.set(context.account.id, pending);

    if (pending.length > 0) {
      context.logger.info(`MissionManager encoló ${pending.length} misiones pendientes.`);
    }

    return {
      parsedCount: parsed.length,
      enqueuedCount: pending.length,
      missions: parsed,
    };
  }

  getQueue(accountId: string): ParsedMissionItem[] {
    return [...(this.queues.get(accountId) ?? [])];
  }

  clearQueue(accountId: string): void {
    this.queues.delete(accountId);
  }
}
