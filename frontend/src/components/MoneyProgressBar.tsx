import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  Coins,
  Landmark,
  Pencil,
  RefreshCw,
  Sparkles,
  Target,
  TrendingUp,
  Wallet,
  X,
} from 'lucide-react';
import { toast } from 'sonner';
import { sotanoApi } from '../api';
import { cn } from '../lib/utils';
import type { CasinoSessionSummary, PublicAccount, SotanoBalancesMap } from '../types';

const AUTO_MILESTONES = [
  10_000,
  25_000,
  50_000,
  100_000,
  250_000,
  500_000,
  1_000_000,
  2_500_000,
  5_000_000,
  10_000_000,
  25_000_000,
  50_000_000,
  100_000_000,
];

function computeAutoMilestone(amount: number): number {
  const safe = Math.max(0, amount);
  for (const milestone of AUTO_MILESTONES) {
    if (safe < milestone) return milestone;
  }
  const magnitude = Math.pow(10, Math.floor(Math.log10(Math.max(1, safe))));
  return Math.ceil((safe + 1) / magnitude) * magnitude;
}

function formatCoins(value: number): string {
  return Math.round(value).toLocaleString('es-ES');
}

function getGoalStorageKey(userId: string): string {
  return `farmea_money_goal_${userId}`;
}

function readStoredGoal(userId: string): number | null {
  try {
    const raw = window.localStorage.getItem(getGoalStorageKey(userId));
    if (!raw) return null;
    const parsed = Number(raw);
    return Number.isFinite(parsed) && parsed > 0 ? Math.round(parsed) : null;
  } catch {
    return null;
  }
}

function saveStoredGoal(userId: string, goal: number | null): void {
  try {
    const key = getGoalStorageKey(userId);
    if (goal && goal > 0) {
      window.localStorage.setItem(key, String(Math.round(goal)));
    } else {
      window.localStorage.removeItem(key);
    }
  } catch {
    // Ignore restricted localStorage environments
  }
}

function useAnimatedNumber(target: number, durationMs = 650): number {
  const [displayed, setDisplayed] = useState(target);
  const currentRef = useRef(target);

  useEffect(() => {
    const from = currentRef.current;
    const to = target;
    if (from === to) return;

    let frameId = 0;
    const startTime = performance.now();

    const step = (now: number) => {
      const elapsed = now - startTime;
      const progress = Math.min(1, elapsed / durationMs);
      // Cubic ease-out for crisp counter roll
      const eased = 1 - Math.pow(1 - progress, 3);
      const next = Math.round(from + (to - from) * eased);
      currentRef.current = next;
      setDisplayed(next);
      if (progress < 1) {
        frameId = window.requestAnimationFrame(step);
      } else {
        currentRef.current = to;
        setDisplayed(to);
      }
    };

    frameId = window.requestAnimationFrame(step);
    return () => window.cancelAnimationFrame(frameId);
  }, [target, durationMs]);

  return displayed;
}

interface MoneyProgressBarProps {
  userId: string;
  accounts: PublicAccount[];
  sotanoBalances: SotanoBalancesMap;
  casinoStats: CasinoSessionSummary | null;
}

export function MoneyProgressBar({
  userId,
  accounts,
  sotanoBalances,
  casinoStats,
}: MoneyProgressBarProps) {
  const [customGoal, setCustomGoal] = useState<number | null>(() => readStoredGoal(userId));
  const [editingGoal, setEditingGoal] = useState(false);
  const [goalDraft, setGoalDraft] = useState('');
  const [refreshingBal, setRefreshingBal] = useState(false);
  const [deltaFlash, setDeltaFlash] = useState<{ id: number; amount: number } | null>(null);
  const [pulsing, setPulsing] = useState(false);

  useEffect(() => {
    setCustomGoal(readStoredGoal(userId));
    setEditingGoal(false);
  }, [userId]);

  const totals = useMemo(() => {
    let total = 0;
    let wallet = 0;
    let bank = 0;
    let sessionEarned = 0;
    let trackedAccounts = 0;

    for (const bal of Object.values(sotanoBalances)) {
      if (bal.lastUpdatedAt) {
        total += bal.total;
        wallet += bal.wallet;
        bank += bal.bank;
        sessionEarned += bal.sessionEarned;
        trackedAccounts += 1;
      }
    }

    return { total, wallet, bank, sessionEarned, trackedAccounts };
  }, [sotanoBalances]);

  const animatedTotal = useAnimatedNumber(totals.total, 700);
  const animatedSession = useAnimatedNumber(totals.sessionEarned, 550);

  // Detect live changes to trigger floating delta & glow pulse
  const prevTotalRef = useRef<number | null>(null);
  useEffect(() => {
    if (prevTotalRef.current === null) {
      prevTotalRef.current = totals.total;
      return;
    }
    const diff = totals.total - prevTotalRef.current;
    prevTotalRef.current = totals.total;
    if (diff !== 0) {
      const flashId = Date.now();
      setDeltaFlash({ id: flashId, amount: diff });
      if (diff > 0) {
        setPulsing(true);
      }
      const clearFlash = window.setTimeout(() => {
        setDeltaFlash((prev) => (prev?.id === flashId ? null : prev));
      }, 2250);
      const clearPulse = window.setTimeout(() => {
        setPulsing(false);
      }, 1800);
      return () => {
        window.clearTimeout(clearFlash);
        window.clearTimeout(clearPulse);
      };
    }
  }, [totals.total]);

  const activeGoal = customGoal ?? computeAutoMilestone(totals.total);
  const rawPercent = activeGoal > 0 ? (totals.total / activeGoal) * 100 : 0;
  const clampedPercent = Math.min(100, Math.max(0, rawPercent));
  const visualBarWidth = totals.total > 0 ? Math.max(3, clampedPercent) : 0;
  const goalReached = customGoal !== null && totals.total >= customGoal;
  const casinoNet = casinoStats?.netBalance ?? 0;

  const openGoalEditor = () => {
    setGoalDraft(String(customGoal ?? activeGoal));
    setEditingGoal(true);
  };

  const handleSaveGoal = () => {
    const clean = goalDraft.replace(/[^\d]/g, '');
    if (!clean) {
      saveStoredGoal(userId, null);
      setCustomGoal(null);
      setEditingGoal(false);
      toast.info('Meta restablecida a hitos automáticos');
      return;
    }
    const num = Number(clean);
    if (!Number.isFinite(num) || num <= 0) {
      toast.warning('Ingresa una meta mayor a 0');
      return;
    }
    saveStoredGoal(userId, num);
    setCustomGoal(num);
    setEditingGoal(false);
    toast.success(`Meta de dinero fijada en $${formatCoins(num)} Sotcoins`);
  };

  const handleResetAutoGoal = () => {
    saveStoredGoal(userId, null);
    setCustomGoal(null);
    setEditingGoal(false);
    toast.info('Meta automática activada');
  };

  const handleRefreshBalances = async () => {
    const activeTargets = accounts.filter((a) => a.enabled && !a.pausedByCaptcha);
    const targets = activeTargets.length > 0 ? activeTargets : accounts.slice(0, 1);
    if (targets.length === 0) {
      toast.info('Agrega una cuenta de Discord para consultar tu saldo con *bal');
      return;
    }

    setRefreshingBal(true);
    try {
      const results = await Promise.allSettled(
        targets.map((acc) => sotanoApi.triggerManualSotanoBal(acc.id)),
      );
      const okCount = results.filter((r) => r.status === 'fulfilled').length;
      if (okCount > 0) {
        toast.success(
          okCount === 1
            ? 'Consulta *bal enviada para actualizar tu dinero'
            : `Consulta *bal enviada a ${okCount} cuentas`,
        );
      } else {
        toast.error('No se pudo actualizar *bal. Verifica que el motor esté activo.');
      }
    } finally {
      setRefreshingBal(false);
    }
  };

  return (
    <div className="border-t border-white/[0.06] bg-gradient-to-r from-[#130F23]/95 via-[#1A1430]/95 to-[#130F23]/95">
      <div className="mx-auto max-w-7xl px-4 py-2 sm:px-6">
        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5">
          {/* Left: Animated Total Money + Breakdown */}
          <div className="flex min-w-0 flex-wrap items-center gap-2 sm:gap-3">
            <div className="relative flex items-center gap-2">
              <div
                className={cn(
                  'flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-[#00F5D4]/30 bg-gradient-to-br from-[#FF477E]/25 via-[#9B5DE5]/25 to-[#00F5D4]/25 text-[#00F5D4] transition-transform duration-300',
                  pulsing && 'animate-money-glow scale-110',
                )}
              >
                <Coins className="h-3.5 w-3.5" />
              </div>

              <div className="flex items-baseline gap-1.5">
                <span className="text-[10px] font-medium uppercase tracking-wider text-[#A699C9]">
                  Dinero
                </span>
                <span
                  className={cn(
                    'font-mono-tabular text-sm font-bold tracking-tight transition-colors duration-300 sm:text-[15px]',
                    goalReached ? 'text-[#00F5D4]' : 'text-[#F4F0FF]',
                  )}
                >
                  ${formatCoins(animatedTotal)}
                </span>
                <span className="hidden text-[10px] font-medium text-[#00F5D4]/80 sm:inline">
                  Sotcoins
                </span>
              </div>

              {/* Floating live + / - delta animation */}
              {deltaFlash && (
                <span
                  key={deltaFlash.id}
                  className={cn(
                    'animate-money-float-up pointer-events-none ml-1 inline-flex items-center rounded-full px-1.5 py-0.5 font-mono-tabular text-[10px] font-bold shadow-sm',
                    deltaFlash.amount > 0
                      ? 'border border-[#00F5D4]/45 bg-[#00F5D4]/15 text-[#00F5D4]'
                      : 'border border-[#FF477E]/45 bg-[#FF477E]/15 text-[#FF85AA]',
                  )}
                >
                  {deltaFlash.amount > 0 ? '+' : ''}
                  {formatCoins(deltaFlash.amount)}
                </span>
              )}
            </div>

            {/* Wallet / Bank / Session pills */}
            <div className="hidden items-center gap-1.5 md:flex">
              <span
                className="inline-flex items-center gap-1 rounded-full border border-white/10 bg-[#0F0C1B]/70 px-2 py-0.5 font-mono-tabular text-[10px] text-[#D6CCF2]"
                title="Dinero en cartera"
              >
                <Wallet className="h-2.5 w-2.5 text-[#FF85AA]" />
                {formatCoins(totals.wallet)}
              </span>
              <span
                className="inline-flex items-center gap-1 rounded-full border border-white/10 bg-[#0F0C1B]/70 px-2 py-0.5 font-mono-tabular text-[10px] text-[#D6CCF2]"
                title="Dinero en banco"
              >
                <Landmark className="h-2.5 w-2.5 text-[#9B5DE5]" />
                {formatCoins(totals.bank)}
              </span>
              {totals.sessionEarned > 0 && (
                <span
                  className="inline-flex items-center gap-1 rounded-full border border-[#00F5D4]/30 bg-[#00F5D4]/10 px-2 py-0.5 font-mono-tabular text-[10px] font-semibold text-[#00F5D4]"
                  title="Ganado durante esta sesión"
                >
                  <TrendingUp className="h-2.5 w-2.5" />+{formatCoins(animatedSession)} sesión
                </span>
              )}
              {casinoNet !== 0 && (
                <span
                  className={cn(
                    'hidden items-center gap-1 rounded-full border px-2 py-0.5 font-mono-tabular text-[10px] lg:inline-flex',
                    casinoNet > 0
                      ? 'border-emerald-400/30 bg-emerald-400/10 text-emerald-300'
                      : 'border-rose-400/30 bg-rose-400/10 text-rose-300',
                  )}
                  title="Balance neto del casino en esta sesión"
                >
                  Casino: {casinoNet > 0 ? '+' : ''}
                  {formatCoins(casinoNet)}
                </span>
              )}
            </div>
          </div>

          {/* Right: Goal Editor + Percentage + Quick *bal Refresh */}
          <div className="flex items-center gap-2">
            {editingGoal ? (
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  handleSaveGoal();
                }}
                className="flex items-center gap-1"
              >
                <input
                  type="text"
                  inputMode="numeric"
                  value={goalDraft}
                  onChange={(e) => setGoalDraft(e.target.value)}
                  placeholder="Ej. 500000"
                  autoFocus
                  className="h-6 w-24 rounded-md border border-[#00F5D4]/45 bg-[#0F0C1B] px-2 font-mono-tabular text-[11px] text-[#F4F0FF] outline-none focus:border-[#00F5D4]"
                />
                <button
                  type="submit"
                  className="inline-flex h-6 w-6 items-center justify-center rounded-md border border-[#00F5D4]/40 bg-[#00F5D4]/15 text-[#00F5D4] hover:bg-[#00F5D4]/25"
                  title="Guardar meta"
                >
                  <Check className="h-3 w-3" />
                </button>
                {customGoal !== null && (
                  <button
                    type="button"
                    onClick={handleResetAutoGoal}
                    className="inline-flex h-6 items-center rounded-md border border-white/10 bg-[#1A162B] px-1.5 text-[10px] text-[#A699C9] hover:text-[#F4F0FF]"
                    title="Volver a metas automáticas"
                  >
                    Auto
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => setEditingGoal(false)}
                  className="inline-flex h-6 w-6 items-center justify-center rounded-md border border-white/10 bg-[#1A162B] text-[#A699C9] hover:text-[#F4F0FF]"
                  title="Cancelar"
                >
                  <X className="h-3 w-3" />
                </button>
              </form>
            ) : (
              <button
                type="button"
                onClick={openGoalEditor}
                className="group inline-flex items-center gap-1.5 rounded-full border border-white/10 bg-[#1A162B]/90 px-2.5 py-0.5 text-[10px] text-[#C8BCE6] transition-all hover:border-[#FF477E]/45 hover:text-[#F4F0FF]"
                title="Clic para cambiar tu meta de Sotcoins"
              >
                {goalReached ? (
                  <Sparkles className="h-3 w-3 text-[#00F5D4]" />
                ) : (
                  <Target className="h-3 w-3 text-[#FF477E]" />
                )}
                <span className="font-mono-tabular">
                  {goalReached ? '¡Meta alcanzada!' : `Meta: $${formatCoins(activeGoal)}`}
                </span>
                <span className="font-mono-tabular font-semibold text-[#00F5D4]">
                  {clampedPercent.toFixed(1)}%
                </span>
                <Pencil className="h-2.5 w-2.5 text-[#8778B0] opacity-70 transition-opacity group-hover:opacity-100" />
              </button>
            )}

            <button
              type="button"
              disabled={refreshingBal || accounts.length === 0}
              onClick={() => void handleRefreshBalances()}
              className="inline-flex h-6 items-center gap-1 rounded-full border border-white/10 bg-[#1A162B] px-2 text-[10px] font-medium text-[#A699C9] transition-all active:scale-95 hover:border-[#00F5D4]/45 hover:text-[#00F5D4] disabled:cursor-not-allowed disabled:opacity-40"
              title="Ejecutar *bal para refrescar tu dinero en tiempo real"
            >
              <RefreshCw className={cn('h-2.5 w-2.5', refreshingBal && 'animate-spin text-[#00F5D4]')} />
              <span className="hidden sm:inline">*bal</span>
            </button>
          </div>
        </div>

        {/* Animated Neon Progress Track */}
        <div
          className="relative mt-1.5 h-2 w-full overflow-hidden rounded-full bg-[#0B0816] ring-1 ring-inset ring-white/10"
          role="progressbar"
          aria-label="Progreso de dinero acumulado"
          aria-valuenow={Math.round(clampedPercent)}
          aria-valuemin={0}
          aria-valuemax={100}
        >
          {/* Subtle milestone tick marks (25%, 50%, 75%) */}
          <div className="pointer-events-none absolute inset-y-0 left-1/4 z-10 w-px bg-white/[0.08]" />
          <div className="pointer-events-none absolute inset-y-0 left-1/2 z-10 w-px bg-white/[0.08]" />
          <div className="pointer-events-none absolute inset-y-0 left-3/4 z-10 w-px bg-white/[0.08]" />

          {/* Animated gradient fill bar */}
          <div
            className={cn(
              'relative h-full rounded-full bg-gradient-to-r from-[#FF477E] via-[#9B5DE5] to-[#00F5D4] transition-[width] duration-700 ease-out',
              pulsing && 'brightness-125',
            )}
            style={{ width: `${visualBarWidth}%` }}
          >
            {/* Continuous animated shimmer wave */}
            <div className="animate-money-shimmer pointer-events-none absolute inset-y-0 w-1/3 bg-gradient-to-r from-transparent via-white/55 to-transparent" />

            {/* Glowing tip spark */}
            {visualBarWidth > 0 && (
              <span className="pointer-events-none absolute right-0 top-1/2 h-2.5 w-2.5 -translate-y-1/2 translate-x-1/2 rounded-full bg-[#00F5D4] shadow-[0_0_10px_#00F5D4,0_0_18px_rgba(0,245,212,0.85)]" />
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
