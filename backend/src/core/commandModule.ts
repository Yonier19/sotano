import type { BotCommand } from '../data/models.js';
import type { CommandContext, CommandLifecycleContext } from './commandContext.js';

export type CommandExecutionStatus = 'ok' | 'cooldown' | 'skipped' | 'error';

export interface CommandExecutionResult {
  status: CommandExecutionStatus;
  message?: string;
  cooldownRemainingSec?: number;
  nextDelaySec?: number;
  chainedCommandId?: string | null;
  clickedCustomId?: string | null;
  metadata?: Record<string, unknown>;
}

/**
 * Contract for isolated, pluggable command modules.
 * Adding or editing a command only requires modifying its own folder under `src/commands/<command>/`.
 */
export interface CommandModule {
  readonly id: string;
  readonly name: string;
  readonly defaultIntervalSec: number;
  readonly chainKey: string | null;

  defaultCommand(): BotCommand;
  matches(command: BotCommand): boolean;
  onInit(context: CommandLifecycleContext): Promise<void> | void;
  execute(context: CommandContext): Promise<CommandExecutionResult>;
  onStop(context: CommandLifecycleContext): Promise<void> | void;
}

/**
 * Convenience base class providing default no-op lifecycle hooks (`onInit`, `onStop`).
 */
export abstract class BaseCommandModule implements CommandModule {
  abstract readonly id: string;
  abstract readonly name: string;
  abstract readonly defaultIntervalSec: number;
  abstract readonly chainKey: string | null;

  abstract defaultCommand(): BotCommand;
  abstract matches(command: BotCommand): boolean;
  abstract execute(context: CommandContext): Promise<CommandExecutionResult>;

  onInit(_context: CommandLifecycleContext): void {
    // Optional lifecycle hook
  }

  onStop(_context: CommandLifecycleContext): void {
    // Optional lifecycle hook
  }
}
