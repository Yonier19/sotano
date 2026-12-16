import { inferBotTarget, type BotCommand } from '../data/models.js';
import type { CommandModule } from './commandModule.js';
import { BlackjackCommandModule } from '../commands/blackjack/blackjackCommand.js';
import {
  NekoBuffCheckCommandModule,
  NekoUseGusanitoCommandModule,
  NekoUseLinternaCommandModule,
  NekoUseScrollCommandModule,
  NekoUseVidaCommandModule,
} from '../commands/buffs/buffsCommand.js';
import { ChopCommandModule } from '../commands/chop/chopCommand.js';
import { ClaimCommandModule } from '../commands/claim/claimCommand.js';
import { CollectCommandModule } from '../commands/collect/collectCommand.js';
import { CrimeCommandModule } from '../commands/crime/crimeCommand.js';
import { FishCommandModule } from '../commands/fish/fishCommand.js';
import { FootballCommandModule } from '../commands/football/footballCommand.js';
import { GenericCommandModule } from '../commands/generic/genericCommand.js';
import { MineCommandModule } from '../commands/mine/mineCommand.js';
import {
  SotanoAnimeCommandModule,
  SotanoEmojiCommandModule,
  SotanoPeliculaCommandModule,
  SotanoTriviaCommandModule,
} from '../commands/minigames/minigameCommand.js';
import { MissionsCommandModule } from '../commands/missions/missionsCommand.js';
import { PetCommandModule } from '../commands/pet/petCommand.js';
import { RuletaCommandModule } from '../commands/ruleta/ruletaCommand.js';
import { SotanoBalCommandModule } from '../commands/sotano-bal/sotanoBalCommand.js';
import { SotanoCofreCommandModule } from '../commands/sotano-cofre/sotanoCofreCommand.js';
import { SotanoDailyCommandModule } from '../commands/sotano-daily/sotanoDailyCommand.js';
import { SotanoDepCommandModule } from '../commands/sotano-dep/sotanoDepCommand.js';
import {
  SotanoJuegoSoloCommandModule,
  SotanoJuegoToggleCommandModule,
} from '../commands/sotano-admin/sotanoAdminCommands.js';
import {
  SotanoCarreraCommandModule,
  SotanoCarreraPremioCommandModule,
  SotanoPuertasCommandModule,
  SotanoSupervivenciaCommandModule,
} from '../commands/sotano-events/sotanoEventsCommands.js';
import {
  SotanoBuscaminasCommandModule,
  SotanoDadosCommandModule,
  SotanoJuegosCommandModule,
  SotanoPptCommandModule,
  SotanoSlotsCommandModule,
} from '../commands/sotano-casino-games/sotanoCasinoGamesCommands.js';
import {
  SotanoBuyCommandModule,
  SotanoShopCommandModule,
} from '../commands/sotano-shop/sotanoShopCommands.js';
import { SotanoWorkCommandModule } from '../commands/sotano-work/sotanoWorkCommand.js';
import { SpacemanCommandModule } from '../commands/spaceman/spacemanCommand.js';
import { WorkCommandModule } from '../commands/work/workCommand.js';

/**
 * Central command module registry indexed by `id`.
 * Resolves built-in modules by ID or `matches(command)` with fallback to `GenericCommandModule`.
 */
export class CommandRegistry {
  private readonly modules = new Map<string, CommandModule>();
  private readonly fallback: CommandModule;

  constructor(fallback: CommandModule = new GenericCommandModule()) {
    this.fallback = fallback;
  }

  register(module: CommandModule): this {
    const key = module.id.trim().toLowerCase();
    if (!key) {
      throw new Error('CommandModule id must be a non-empty string');
    }
    this.modules.set(key, module);
    return this;
  }

  unregister(id: string): boolean {
    return this.modules.delete(id.trim().toLowerCase());
  }

  get(id: string): CommandModule | undefined {
    return this.modules.get(id.trim().toLowerCase());
  }

  has(id: string): boolean {
    return this.modules.has(id.trim().toLowerCase());
  }

  list(): CommandModule[] {
    return Array.from(this.modules.values());
  }

  getFallback(): CommandModule {
    return this.fallback;
  }

  /**
   * Resolves a CommandModule by BotCommand or ID string.
   * Falls back to `GenericCommandModule` when no specialized module matches.
   */
  resolve(commandOrId: BotCommand | string): CommandModule {
    if (typeof commandOrId === 'string') {
      const normalized = commandOrId.trim().toLowerCase();
      const byId = this.modules.get(normalized);
      if (byId) return byId;

      for (const module of this.modules.values()) {
        if (module.chainKey && module.chainKey.toLowerCase() === normalized) {
          return module;
        }
      }
      return this.fallback;
    }

    const byId = this.modules.get(commandOrId.id.trim().toLowerCase());
    if (byId) {
      return byId;
    }

    for (const module of this.modules.values()) {
      if (module.matches(commandOrId)) {
        return module;
      }
    }

    return this.fallback;
  }

  /**
   * Factory producing the default BotCommand list from all registered modules.
   */
  createDefaultCommands(): BotCommand[] {
    return this.list().map((module) => {
      const cmd = module.defaultCommand();
      return {
        ...cmd,
        botTarget: inferBotTarget(cmd),
      };
    });
  }
}

export function createDefaultCommandRegistry(): CommandRegistry {
  const registry = new CommandRegistry(new GenericCommandModule());
  registry
    .register(new MineCommandModule())
    .register(new FishCommandModule())
    .register(new CollectCommandModule())
    .register(new ClaimCommandModule())
    .register(new WorkCommandModule())
    .register(new CrimeCommandModule())
    .register(new PetCommandModule())
    .register(new MissionsCommandModule())
    .register(new NekoBuffCheckCommandModule())
    .register(new NekoUseScrollCommandModule())
    .register(new NekoUseGusanitoCommandModule())
    .register(new NekoUseLinternaCommandModule())
    .register(new NekoUseVidaCommandModule())
    .register(new ChopCommandModule())
    .register(new SpacemanCommandModule())
    .register(new BlackjackCommandModule())
    .register(new FootballCommandModule())
    .register(new RuletaCommandModule())
    .register(new SotanoJuegosCommandModule())
    .register(new SotanoBuscaminasCommandModule())
    .register(new SotanoSlotsCommandModule())
    .register(new SotanoDadosCommandModule())
    .register(new SotanoPptCommandModule())
    .register(new SotanoWorkCommandModule())
    .register(new SotanoDailyCommandModule())
    .register(new SotanoCofreCommandModule())
    .register(new SotanoDepCommandModule())
    .register(new SotanoBalCommandModule())
    .register(new SotanoShopCommandModule())
    .register(new SotanoBuyCommandModule())
    .register(new SotanoJuegoSoloCommandModule())
    .register(new SotanoJuegoToggleCommandModule())
    .register(new SotanoCarreraCommandModule())
    .register(new SotanoCarreraPremioCommandModule())
    .register(new SotanoPuertasCommandModule())
    .register(new SotanoSupervivenciaCommandModule())
    .register(new SotanoTriviaCommandModule())
    .register(new SotanoEmojiCommandModule())
    .register(new SotanoPeliculaCommandModule())
    .register(new SotanoAnimeCommandModule());
  return registry;
}
