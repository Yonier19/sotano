import { EventEmitter } from 'node:events';

export interface SotanoBalanceState {
  wallet: number;
  bank: number;
  total: number;
  initialTotal: number | null;
  lastUpdatedAt: string | null;
  sessionEarned: number;
}

export type SotanoBalancesMap = Record<string, SotanoBalanceState>;

export interface SotanoBalanceStoreEvents {
  change: (balances: SotanoBalancesMap) => void;
}

function createEmptyBalance(): SotanoBalanceState {
  return {
    wallet: 0,
    bank: 0,
    total: 0,
    initialTotal: null,
    lastUpdatedAt: null,
    sessionEarned: 0,
  };
}

/**
 * In-memory per-account SótanoBotAPP balance & session earnings store.
 * Never persisted to disk; emitted over WebSocket (/ws) in real time.
 */
export class SotanoBalanceStore extends EventEmitter {
  private readonly balances = new Map<string, SotanoBalanceState>();

  private getOrCreate(accountId: string): SotanoBalanceState {
    let existing = this.balances.get(accountId);
    if (!existing) {
      existing = createEmptyBalance();
      this.balances.set(accountId, existing);
    }
    return existing;
  }

  getBalance(accountId: string): SotanoBalanceState {
    const existing = this.balances.get(accountId);
    return existing ? { ...existing } : createEmptyBalance();
  }

  getAll(): SotanoBalancesMap {
    const snapshot: SotanoBalancesMap = {};
    for (const [accountId, state] of this.balances.entries()) {
      snapshot[accountId] = { ...state };
    }
    return snapshot;
  }

  updateBalance(
    accountId: string,
    next: { wallet: number; bank: number; total?: number },
  ): SotanoBalanceState {
    const current = this.getOrCreate(accountId);
    const wallet = Math.max(0, Math.round(next.wallet));
    const bank = Math.max(0, Math.round(next.bank));
    const total = next.total !== undefined ? Math.max(0, Math.round(next.total)) : wallet + bank;

    const updated: SotanoBalanceState = {
      wallet,
      bank,
      total,
      initialTotal: current.initialTotal ?? total,
      lastUpdatedAt: new Date().toISOString(),
      sessionEarned: current.sessionEarned,
    };

    this.balances.set(accountId, updated);
    this.emit('change', this.getAll());
    return { ...updated };
  }

  addSessionEarned(accountId: string, amount: number): SotanoBalanceState {
    const safeAmount = Math.max(0, Math.round(amount));
    const current = this.getOrCreate(accountId);

    const updated: SotanoBalanceState = {
      ...current,
      wallet: current.lastUpdatedAt !== null ? current.wallet + safeAmount : current.wallet + safeAmount,
      total:
        current.lastUpdatedAt !== null
          ? current.total + safeAmount
          : current.wallet + safeAmount + current.bank,
      sessionEarned: current.sessionEarned + safeAmount,
      lastUpdatedAt: new Date().toISOString(),
    };

    this.balances.set(accountId, updated);
    this.emit('change', this.getAll());
    return { ...updated };
  }

  recordDeposit(accountId: string, depositedAmount: number): SotanoBalanceState {
    const safeAmount = Math.max(0, Math.round(depositedAmount));
    const current = this.getOrCreate(accountId);
    const nextWallet = Math.max(0, current.wallet - safeAmount);
    const nextBank = current.bank + safeAmount;
    const nextTotal = Math.max(current.total, nextWallet + nextBank);

    const updated: SotanoBalanceState = {
      ...current,
      wallet: nextWallet,
      bank: nextBank,
      total: nextTotal,
      lastUpdatedAt: new Date().toISOString(),
    };

    this.balances.set(accountId, updated);
    this.emit('change', this.getAll());
    return { ...updated };
  }

  /**
   * Returns true if the account's tracked SótanoBotAPP balance has fallen below `stopLossLimit`
   * (or experienced a total drawdown >= `stopLossLimit` from its initial session `*bal`).
   */
  isStopLossBreached(accountId: string, stopLossLimit: number): boolean {
    if (stopLossLimit <= 0) return false;
    const current = this.balances.get(accountId);
    if (!current || current.lastUpdatedAt === null) {
      return false;
    }
    if (current.total < stopLossLimit) {
      return true;
    }
    if (current.initialTotal !== null && current.initialTotal - current.total >= stopLossLimit) {
      return true;
    }
    return false;
  }

  clearAccount(accountId: string): void {
    this.balances.delete(accountId);
    this.emit('change', this.getAll());
  }

  clearAll(): void {
    this.balances.clear();
    this.emit('change', {});
  }

  override on<K extends keyof SotanoBalanceStoreEvents>(
    eventName: K,
    listener: SotanoBalanceStoreEvents[K],
  ): this {
    return super.on(eventName, listener);
  }

  override off<K extends keyof SotanoBalanceStoreEvents>(
    eventName: K,
    listener: SotanoBalanceStoreEvents[K],
  ): this {
    return super.off(eventName, listener);
  }
}
