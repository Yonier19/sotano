import { EventEmitter } from 'node:events';

export type CasinoGameId = 'spaceman' | 'blackjack' | 'football' | 'ruleta';
export type CasinoOutcome = 'win' | 'loss' | 'draw';

export interface CasinoGameStats {
  played: number;
  wins: number;
  losses: number;
  draws: number;
  netBalance: number;
}

export interface CasinoSessionSummary {
  gamesPlayed: number;
  wins: number;
  losses: number;
  draws: number;
  totalWagered: number;
  totalReturned: number;
  netBalance: number;
  byGame: Record<CasinoGameId, CasinoGameStats>;
  byAccount: Record<
    string,
    {
      gamesPlayed: number;
      wins: number;
      losses: number;
      draws: number;
      netBalance: number;
    }
  >;
  lastUpdatedAt: string;
}

export interface CasinoStatsEvents {
  change: (summary: CasinoSessionSummary) => void;
}

function createEmptyGameStats(): CasinoGameStats {
  return { played: 0, wins: 0, losses: 0, draws: 0, netBalance: 0 };
}

/**
 * In-memory session statistics tracker for EL SÓTANO casino games.
 * Tracks wins, losses, draws, estimated net balance, and stop-loss checks per account.
 */
export class CasinoSessionStatsStore extends EventEmitter {
  private gamesPlayed = 0;
  private wins = 0;
  private losses = 0;
  private draws = 0;
  private totalWagered = 0;
  private totalReturned = 0;
  private lastUpdatedAt = new Date().toISOString();

  private byGame: Record<CasinoGameId, CasinoGameStats> = {
    spaceman: createEmptyGameStats(),
    blackjack: createEmptyGameStats(),
    football: createEmptyGameStats(),
    ruleta: createEmptyGameStats(),
  };

  private readonly byAccount = new Map<
    string,
    { gamesPlayed: number; wins: number; losses: number; draws: number; netBalance: number }
  >();

  private readonly lastGameEndedAt = new Map<string, { timestamp: number; game: CasinoGameId }>();

  recordOutcome(params: {
    accountId: string;
    game: CasinoGameId;
    outcome: CasinoOutcome;
    betAmount: number;
    /** Total returned amount including original stake (e.g. 0 on loss, betAmount on draw, 2*betAmount on 2x win). */
    returnedAmount: number;
    nowMs?: number;
  }): CasinoSessionSummary {
    const { accountId, game, outcome, betAmount, returnedAmount } = params;
    const netDelta = Math.round(returnedAmount - betAmount);

    this.gamesPlayed += 1;
    this.totalWagered += betAmount;
    this.totalReturned += Math.round(returnedAmount);

    if (outcome === 'win') this.wins += 1;
    else if (outcome === 'loss') this.losses += 1;
    else this.draws += 1;

    const gameStats = this.byGame[game];
    gameStats.played += 1;
    gameStats.netBalance += netDelta;
    if (outcome === 'win') gameStats.wins += 1;
    else if (outcome === 'loss') gameStats.losses += 1;
    else gameStats.draws += 1;

    const accStats = this.byAccount.get(accountId) ?? {
      gamesPlayed: 0,
      wins: 0,
      losses: 0,
      draws: 0,
      netBalance: 0,
    };
    accStats.gamesPlayed += 1;
    accStats.netBalance += netDelta;
    if (outcome === 'win') accStats.wins += 1;
    else if (outcome === 'loss') accStats.losses += 1;
    else accStats.draws += 1;
    this.byAccount.set(accountId, accStats);

    this.lastGameEndedAt.set(accountId, { timestamp: params.nowMs ?? Date.now(), game });
    this.lastUpdatedAt = new Date().toISOString();

    const summary = this.getSummary();
    this.emit('change', summary);
    return summary;
  }

  isStopLossReached(accountId: string, stopLossLimit: number): boolean {
    if (stopLossLimit <= 0) return false;
    const acc = this.byAccount.get(accountId);
    if (!acc) return false;
    return acc.netBalance <= -stopLossLimit;
  }

  getRemainingGameCooldownSec(
    accountId: string,
    cooldownBetweenGamesSec: number,
    currentGame?: CasinoGameId,
    nowMs: number = Date.now(),
  ): number {
    if (cooldownBetweenGamesSec <= 0) return 0;
    const last = this.lastGameEndedAt.get(accountId);
    if (last === undefined) return 0;
    // Do not let inter-game cooldown silently override the same game's own intervalSec
    if (currentGame && last.game === currentGame) return 0;
    const elapsedSec = (nowMs - last.timestamp) / 1000;
    return Math.max(0, Math.ceil(cooldownBetweenGamesSec - elapsedSec));
  }

  getSummary(): CasinoSessionSummary {
    const byAccountObj: CasinoSessionSummary['byAccount'] = {};
    for (const [accId, stats] of this.byAccount.entries()) {
      byAccountObj[accId] = { ...stats };
    }

    return {
      gamesPlayed: this.gamesPlayed,
      wins: this.wins,
      losses: this.losses,
      draws: this.draws,
      totalWagered: this.totalWagered,
      totalReturned: this.totalReturned,
      netBalance: this.totalReturned - this.totalWagered,
      byGame: {
        spaceman: { ...this.byGame.spaceman },
        blackjack: { ...this.byGame.blackjack },
        football: { ...this.byGame.football },
        ruleta: { ...this.byGame.ruleta },
      },
      byAccount: byAccountObj,
      lastUpdatedAt: this.lastUpdatedAt,
    };
  }

  reset(): CasinoSessionSummary {
    this.gamesPlayed = 0;
    this.wins = 0;
    this.losses = 0;
    this.draws = 0;
    this.totalWagered = 0;
    this.totalReturned = 0;
    this.byGame = {
      spaceman: createEmptyGameStats(),
      blackjack: createEmptyGameStats(),
      football: createEmptyGameStats(),
      ruleta: createEmptyGameStats(),
    };
    this.byAccount.clear();
    this.lastGameEndedAt.clear();
    this.lastUpdatedAt = new Date().toISOString();

    const summary = this.getSummary();
    this.emit('change', summary);
    return summary;
  }

  override on<K extends keyof CasinoStatsEvents>(
    eventName: K,
    listener: CasinoStatsEvents[K],
  ): this {
    return super.on(eventName, listener);
  }

  override off<K extends keyof CasinoStatsEvents>(
    eventName: K,
    listener: CasinoStatsEvents[K],
  ): this {
    return super.off(eventName, listener);
  }
}
