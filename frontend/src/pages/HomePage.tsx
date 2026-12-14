import { useMemo, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  Crown,
  Dices,
  Edit3,
  Hash,
  KeyRound,
  Pickaxe,
  Plus,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  SlidersHorizontal,
  Trash2,
  TrendingUp,
  Users,
  Wallet,
} from 'lucide-react';
import {
  Area,
  AreaChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip as RechartsTooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { toast } from 'sonner';
import { sotanoApi } from '../api';
import { Badge } from '../components/ui/badge';
import { Button } from '../components/ui/button';
import {
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from '../components/ui/card';
import { Input } from '../components/ui/input';
import { Label } from '../components/ui/label';
import { Separator } from '../components/ui/separator';
import {
  Sheet,
  SheetBody,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from '../components/ui/sheet';
import { Switch } from '../components/ui/switch';
import type { SessionChartPoint } from '../hooks/useSotanoSocket';
import { cn } from '../lib/utils';
import type {
  AccountEngineStatus,
  CasinoSessionSummary,
  ConnectionState,
  PublicAccount,
  SotanoBalancesMap,
} from '../types';

const MAX_ACCOUNTS = 10;

interface HomePageProps {
  connected: boolean;
  reconnecting: boolean;
  accounts: PublicAccount[];
  engineStatuses: AccountEngineStatus[];
  mineCountByAccountId: Record<string, number>;
  casinoStats: CasinoSessionSummary | null;
  sotanoBalances: SotanoBalancesMap;
  sessionHistory: SessionChartPoint[];
  onOpenAccountCommands: (accountId: string) => void;
}

interface AccountDraft {
  isNew: boolean;
  id: string;
  alias: string;
  channelId: string;
  token: string;
  tokenDirty: boolean;
  enabled: boolean;
  isDonor: boolean;
  hasToken: boolean;
  original?: PublicAccount;
}

function getGatewayTone(
  state: ConnectionState | undefined,
  pausedByCaptcha: boolean,
  enabled: boolean,
): { label: string; tone: 'success' | 'warning' | 'danger' | 'neutral'; dot: string } {
  if (pausedByCaptcha) {
    return { label: 'Captcha', tone: 'danger', dot: 'bg-rose-400 animate-pulse' };
  }
  if (!enabled) {
    return { label: 'Inactiva', tone: 'neutral', dot: 'bg-zinc-500' };
  }
  if (state === 'CONNECTED') {
    return { label: 'Conectado', tone: 'success', dot: 'bg-emerald-400 animate-pulse' };
  }
  if (state === 'CONNECTING') {
    return { label: 'Conectando', tone: 'warning', dot: 'bg-amber-400 animate-pulse' };
  }
  return { label: 'En espera', tone: 'neutral', dot: 'bg-zinc-500' };
}

export function HomePage({
  connected,
  reconnecting,
  accounts,
  engineStatuses,
  mineCountByAccountId,
  casinoStats,
  sotanoBalances,
  sessionHistory,
  onOpenAccountCommands,
}: HomePageProps) {
  const [resumingId, setResumingId] = useState<string | null>(null);
  const [checkingBalId, setCheckingBalId] = useState<string | null>(null);
  const [chartMetric, setChartMetric] = useState<'casinoNet' | 'totalBalance'>('casinoNet');
  const [draft, setDraft] = useState<AccountDraft | null>(null);
  const [savingDraft, setSavingDraft] = useState(false);

  const statusByAccount = useMemo(() => {
    const map = new Map<string, AccountEngineStatus>();
    for (const st of engineStatuses) {
      map.set(st.accountId, st);
    }
    return map;
  }, [engineStatuses]);

  const activeCount = useMemo(
    () => accounts.filter((a) => a.enabled && !a.pausedByCaptcha).length,
    [accounts],
  );
  const connectedGateways = useMemo(
    () => engineStatuses.filter((e) => e.connectionState === 'CONNECTED').length,
    [engineStatuses],
  );
  const totalSotanoBalance = useMemo(() => {
    let sum = 0;
    for (const bal of Object.values(sotanoBalances)) {
      if (bal.lastUpdatedAt) sum += bal.total;
    }
    return sum;
  }, [sotanoBalances]);

  const casinoNet = casinoStats?.netBalance ?? 0;

  const handleResumeCaptcha = async (accountId: string, alias: string) => {
    setResumingId(accountId);
    try {
      await sotanoApi.resumeAccountFromCaptcha(accountId);
      toast.success(`Cuenta "${alias}" reanudada`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Error al reanudar cuenta');
    } finally {
      setResumingId(null);
    }
  };

  const handleManualBal = async (accountId: string, alias: string) => {
    setCheckingBalId(accountId);
    try {
      await sotanoApi.triggerManualSotanoBal(accountId);
      toast.success(`Saldo *bal actualizado para "${alias}"`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Error consultando *bal');
    } finally {
      setCheckingBalId(null);
    }
  };

  const openNewAccountSheet = () => {
    if (accounts.length >= MAX_ACCOUNTS) {
      toast.warning(`Límite máximo alcanzado (${MAX_ACCOUNTS} cuentas)`);
      return;
    }
    setDraft({
      isNew: true,
      id: `acc-${Date.now().toString(36)}`,
      alias: `Cuenta ${accounts.length + 1}`,
      channelId: '',
      token: '',
      tokenDirty: false,
      enabled: true,
      isDonor: false,
      hasToken: false,
    });
  };

  const openEditAccountSheet = (acc: PublicAccount) => {
    setDraft({
      isNew: false,
      id: acc.id,
      alias: acc.alias,
      channelId: acc.channelId,
      token: '',
      tokenDirty: false,
      enabled: acc.enabled,
      isDonor: acc.isDonor,
      hasToken: acc.hasToken,
      original: acc,
    });
  };

  const handleSaveDraft = async () => {
    if (!draft) return;
    const cleanId = draft.id.trim();
    const cleanAlias = draft.alias.trim();
    if (!cleanId || !cleanAlias) {
      toast.error('El ID y el alias son obligatorios');
      return;
    }

    setSavingDraft(true);
    try {
      const baseProfile = {
        id: cleanId,
        alias: cleanAlias,
        channelId: draft.channelId.trim(),
        enabled: draft.enabled,
        isDonor: draft.isDonor,
        pausedByCaptcha: draft.original?.pausedByCaptcha ?? false,
        commandOverrides: draft.original?.commandOverrides ?? {},
        customCommands: draft.original?.customCommands ?? [],
      };

      const payload =
        draft.tokenDirty && draft.token.trim().length > 0
          ? { ...baseProfile, token: draft.token.trim() }
          : baseProfile;

      if (draft.isNew) {
        await sotanoApi.createAccount(payload);
        toast.success(`Cuenta "${cleanAlias}" creada`);
      } else {
        await sotanoApi.updateAccount(cleanId, payload);
        toast.success(`Cuenta "${cleanAlias}" actualizada`);
      }
      setDraft(null);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Error guardando cuenta');
    } finally {
      setSavingDraft(false);
    }
  };

  const handleDeleteAccount = async (acc: PublicAccount) => {
    try {
      await sotanoApi.deleteAccount(acc.id);
      toast.warning(`Cuenta "${acc.alias}" eliminada`);
      if (draft?.id === acc.id) setDraft(null);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Error eliminando cuenta');
    }
  };

  return (
    <div className="space-y-6">
      {/* Row 1: Compact KPIs */}
      <section className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <Card className="p-4">
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-medium uppercase tracking-wider text-zinc-400">
              Cuentas activas
            </span>
            <Users className="h-4 w-4 text-zinc-500" />
          </div>
          <p className="mt-2 font-mono text-2xl font-semibold tabular-nums text-zinc-100">
            {activeCount}
            <span className="text-sm font-normal text-zinc-500">/{accounts.length}</span>
          </p>
          <p className="mt-1 text-[11px] text-zinc-500">Capacidad máxima: {MAX_ACCOUNTS}</p>
        </Card>

        <Card className="p-4">
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-medium uppercase tracking-wider text-zinc-400">
              Saldo SótanoBotAPP
            </span>
            <Wallet className="h-4 w-4 text-emerald-400" />
          </div>
          <p className="mt-2 font-mono text-2xl font-semibold tabular-nums text-zinc-100">
            {totalSotanoBalance.toLocaleString()}
          </p>
          <p className="mt-1 text-[11px] text-zinc-500">Total combinado (Cartera + Banco)</p>
        </Card>

        <Card className="p-4">
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-medium uppercase tracking-wider text-zinc-400">
              Balance Casino
            </span>
            <Dices className="h-4 w-4 text-[#FF477E]" />
          </div>
          <p
            className={cn(
              'mt-2 font-mono text-2xl font-semibold tabular-nums',
              casinoNet > 0
                ? 'text-emerald-400'
                : casinoNet < 0
                  ? 'text-rose-400'
                  : 'text-zinc-100',
            )}
          >
            {casinoNet > 0 ? '+' : ''}
            {casinoNet.toLocaleString()}
          </p>
          <p className="mt-1 font-mono text-[11px] tabular-nums text-zinc-500">
            {casinoStats?.gamesPlayed ?? 0} partidas ({casinoStats?.wins ?? 0}G /{' '}
            {casinoStats?.losses ?? 0}P)
          </p>
        </Card>

        <Card className="p-4">
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-medium uppercase tracking-wider text-zinc-400">
              Estado Gateway
            </span>
            <Activity className="h-4 w-4 text-zinc-500" />
          </div>
          <div className="mt-2 flex items-center gap-2">
            <span
              className={cn(
                'h-2.5 w-2.5 rounded-full',
                connected
                  ? 'bg-emerald-400'
                  : reconnecting
                    ? 'animate-pulse bg-amber-400'
                    : 'bg-rose-500',
              )}
            />
            <span className="font-mono text-2xl font-semibold tabular-nums text-zinc-100">
              {connectedGateways}
            </span>
            <span className="text-xs text-zinc-500">en línea</span>
          </div>
          <p className="mt-1 text-[11px] text-zinc-500">
            WS servidor: {connected ? 'conectado' : reconnecting ? 'reconectando' : 'caído'}
          </p>
        </Card>
      </section>

      {/* Row 2: Live Recharts Session Evolution Chart */}
      <Card>
        <CardHeader className="flex-row flex-wrap items-center justify-between gap-3 pb-3">
          <div className="space-y-0.5">
            <CardTitle className="flex items-center gap-2">
              <TrendingUp className="h-4 w-4 text-[#00F5D4]" />
              Evolución de sesión en vivo
            </CardTitle>
            <CardDescription>
              Actualización en tiempo real al recibir resultados de casino o consultas{' '}
              <code className="font-mono text-zinc-300">*bal</code> por WebSocket.
            </CardDescription>
          </div>

          <div className="flex items-center gap-2">
            <div className="inline-flex rounded-lg border border-white/10 bg-[#120E21] p-0.5 text-[11px]">
              <button
                type="button"
                onClick={() => setChartMetric('casinoNet')}
                className={cn(
                  'rounded-md px-2.5 py-1 font-medium transition-all active:scale-95',
                  chartMetric === 'casinoNet'
                    ? 'bg-[#231D3A] text-[#F4F0FF] ring-1 ring-[#FF477E]/40'
                    : 'text-[#A699C9] hover:text-[#F4F0FF]',
                )}
              >
                Neto Casino
              </button>
              <button
                type="button"
                onClick={() => setChartMetric('totalBalance')}
                className={cn(
                  'rounded-md px-2.5 py-1 font-medium transition-all active:scale-95',
                  chartMetric === 'totalBalance'
                    ? 'bg-[#231D3A] text-[#F4F0FF] ring-1 ring-[#00F5D4]/40'
                    : 'text-[#A699C9] hover:text-[#F4F0FF]',
                )}
              >
                Saldo Total
              </button>
            </div>

            <Button
              variant="outline"
              size="sm"
              onClick={async () => {
                try {
                  await sotanoApi.resetCasinoStats();
                  toast.info('Estadísticas de casino reiniciadas');
                } catch {
                  toast.error('No se pudieron reiniciar las estadísticas');
                }
              }}
            >
              <RotateCcw className="h-3 w-3" />
              Reiniciar
            </Button>
          </div>
        </CardHeader>

        <CardContent>
          {sessionHistory.length === 0 ? (
            <div className="flex h-48 flex-col items-center justify-center rounded-xl border border-dashed border-white/15 bg-[#120E21]/70 px-4 text-center">
              <TrendingUp className="mb-2 h-5 w-5 text-[#FF477E]/70" />
              <p className="text-xs font-medium text-[#D6CCF2]">
                Aún no hay puntos registrados en esta sesión
              </p>
              <p className="mt-1 text-[11px] text-[#A699C9]">
                Ejecuta una consulta <code className="font-mono text-[#00F5D4]">*bal</code> o
                inicia una partida de casino para ver la curva en tiempo real.
              </p>
            </div>
          ) : (
            <div className="h-52 w-full">
              <ResponsiveContainer width="100%" height="100%">
                <AreaChart
                  data={sessionHistory}
                  margin={{ top: 8, right: 8, left: 0, bottom: 0 }}
                >
                  <defs>
                    <linearGradient id="farmeaAreaGradient" x1="0" y1="0" x2="0" y2="1">
                      <stop
                        offset="5%"
                        stopColor={chartMetric === 'casinoNet' ? '#FF477E' : '#00F5D4'}
                        stopOpacity={0.38}
                      />
                      <stop
                        offset="95%"
                        stopColor={chartMetric === 'casinoNet' ? '#FF477E' : '#00F5D4'}
                        stopOpacity={0}
                      />
                    </linearGradient>
                  </defs>
                  <CartesianGrid stroke="rgba(244,240,255,0.06)" vertical={false} />
                  <XAxis
                    dataKey="time"
                    stroke="#8778B0"
                    fontSize={10}
                    tickLine={false}
                    axisLine={false}
                  />
                  <YAxis
                    stroke="#8778B0"
                    fontSize={10}
                    tickLine={false}
                    axisLine={false}
                    width={58}
                    tickFormatter={(v: number) => v.toLocaleString()}
                  />
                  <RechartsTooltip
                    contentStyle={{
                      backgroundColor: '#1A162B',
                      border: '1px solid rgba(255,71,126,0.35)',
                      borderRadius: '10px',
                      fontSize: '12px',
                      fontFamily: 'JetBrains Mono, monospace',
                    }}
                    labelStyle={{ color: '#A699C9', marginBottom: '4px' }}
                    formatter={(value: number) => [
                      `${value.toLocaleString()} Sotcoins`,
                      chartMetric === 'casinoNet' ? 'Balance Casino' : 'Saldo Total',
                    ]}
                  />
                  <Area
                    type="monotone"
                    dataKey={chartMetric}
                    stroke={chartMetric === 'casinoNet' ? '#FF477E' : '#00F5D4'}
                    strokeWidth={2}
                    fill="url(#farmeaAreaGradient)"
                    isAnimationActive={false}
                  />
                </AreaChart>
              </ResponsiveContainer>
            </div>
          )}
        </CardContent>
      </Card>

      {/* Row 3: Accounts Grid (up to 10 accounts) */}
      <section className="space-y-3.5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-sm font-semibold tracking-tight text-zinc-100">
              Cuentas conectadas
            </h2>
            <p className="text-xs text-zinc-400">
              Cada cuenta opera en un motor aislado con token cifrado AES-256-GCM y cola propia.
            </p>
          </div>

          <Button
            variant="primary"
            size="md"
            disabled={accounts.length >= MAX_ACCOUNTS}
            onClick={openNewAccountSheet}
          >
            <Plus className="h-3.5 w-3.5" />
            Agregar cuenta ({accounts.length}/{MAX_ACCOUNTS})
          </Button>
        </div>

        {accounts.length === 0 ? (
          <Card className="border-dashed p-10 text-center">
            <p className="text-sm font-medium text-zinc-300">No hay cuentas configuradas</p>
            <p className="mt-1 text-xs text-zinc-500">
              Añade hasta {MAX_ACCOUNTS} cuentas para automatizar Nekotina y EL SÓTANO.
            </p>
            <Button variant="primary" className="mt-4" onClick={openNewAccountSheet}>
              <Plus className="h-3.5 w-3.5" />
              Crear primera cuenta
            </Button>
          </Card>
        ) : (
          <div className="grid gap-3.5 sm:grid-cols-2 xl:grid-cols-3">
            {accounts.map((acc) => {
              const eng = statusByAccount.get(acc.id);
              const gw = getGatewayTone(eng?.connectionState, acc.pausedByCaptcha, acc.enabled);
              const mineCount = mineCountByAccountId[acc.id] ?? 0;
              const bal = sotanoBalances[acc.id];

              return (
                <Card
                  key={acc.id}
                  className={cn(
                    'flex flex-col justify-between transition-colors',
                    acc.pausedByCaptcha
                      ? 'border-rose-500/60 bg-[#1A162B]'
                      : 'hover:border-[#FF477E]/35',
                  )}
                >
                  <div className="space-y-3.5 p-4">
                    {/* Card Header */}
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <div className="flex items-center gap-1.5">
                          <h3 className="truncate text-sm font-semibold text-zinc-100">
                            {acc.alias}
                          </h3>
                          {acc.isDonor && (
                            <Badge tone="accent" className="px-1.5 py-0 text-[10px]">
                              <Crown className="h-2.5 w-2.5" />
                              Donor
                            </Badge>
                          )}
                        </div>
                        <p className="mt-0.5 truncate font-mono text-[11px] text-zinc-500">
                          {acc.id}
                        </p>
                      </div>

                      <Badge tone={gw.tone} className="shrink-0">
                        <span className={cn('h-1.5 w-1.5 rounded-full', gw.dot)} />
                        {gw.label}
                      </Badge>
                    </div>

                    {/* Core Metrics */}
                    <div className="grid grid-cols-3 gap-2 rounded-lg border border-white/10 bg-[#120E21] p-2.5 text-[11px]">
                      <div className="min-w-0">
                        <span className="flex items-center gap-1 text-[10px] text-zinc-500">
                          <Hash className="h-3 w-3" /> Canal
                        </span>
                        <p className="mt-0.5 truncate font-mono text-zinc-200">
                          {acc.channelId || '—'}
                        </p>
                      </div>
                      <div>
                        <span className="flex items-center gap-1 text-[10px] text-zinc-500">
                          <Pickaxe className="h-3 w-3" /> Minadas
                        </span>
                        <p className="mt-0.5 font-mono font-semibold tabular-nums text-zinc-100">
                          {mineCount}
                        </p>
                      </div>
                      <div>
                        <span className="flex items-center gap-1 text-[10px] text-zinc-500">
                          <KeyRound className="h-3 w-3" /> Token
                        </span>
                        <p
                          className={cn(
                            'mt-0.5 font-medium',
                            acc.hasToken ? 'text-emerald-400' : 'text-amber-400',
                          )}
                        >
                          {acc.hasToken ? 'Cifrado' : 'Sin token'}
                        </p>
                      </div>
                    </div>

                    {/* SótanoBotAPP Balance Block */}
                    <div className="rounded-lg border border-white/10 bg-[#120E21]/90 p-2.5">
                      <div className="mb-1.5 flex items-center justify-between">
                        <span className="flex items-center gap-1 text-[10px] font-medium uppercase tracking-wider text-[#A699C9]">
                          <Wallet className="h-3 w-3 text-[#00F5D4]" />
                          SótanoBotAPP
                        </span>
                        <button
                          type="button"
                          disabled={checkingBalId === acc.id}
                          onClick={() => handleManualBal(acc.id, acc.alias)}
                          className="inline-flex items-center gap-1 rounded-md border border-white/10 bg-[#231D3A] px-2 py-0.5 font-mono text-[10px] font-medium text-[#00F5D4] transition-all active:scale-95 hover:border-[#00F5D4]/50 hover:bg-[#00F5D4]/15 disabled:opacity-50"
                        >
                          <RefreshCw
                            className={cn(
                              'h-2.5 w-2.5',
                              checkingBalId === acc.id && 'animate-spin',
                            )}
                          />
                          *bal
                        </button>
                      </div>
                      <div className="grid grid-cols-2 gap-2 font-mono text-xs tabular-nums">
                        <div>
                          <span className="block text-[10px] text-zinc-500">Cartera</span>
                          <span className="text-zinc-200">
                            {bal?.lastUpdatedAt ? bal.wallet.toLocaleString() : '—'}
                          </span>
                        </div>
                        <div>
                          <span className="block text-[10px] text-zinc-500">Banco</span>
                          <span className="text-zinc-200">
                            {bal?.lastUpdatedAt ? bal.bank.toLocaleString() : '—'}
                          </span>
                        </div>
                      </div>
                    </div>

                    {/* Captcha Quick Resume Action */}
                    {acc.pausedByCaptcha && (
                      <div className="flex items-center justify-between gap-2 rounded-lg border border-rose-500/40 bg-rose-950/40 px-3 py-2">
                        <span className="flex items-center gap-1.5 text-xs font-medium text-rose-200">
                          <ShieldAlert className="h-3.5 w-3.5 text-rose-400" />
                          Pausada por captcha
                        </span>
                        <Button
                          variant="destructive"
                          size="sm"
                          disabled={resumingId === acc.id}
                          onClick={() => handleResumeCaptcha(acc.id, acc.alias)}
                        >
                          <RefreshCw
                            className={cn('h-3 w-3', resumingId === acc.id && 'animate-spin')}
                          />
                          Reanudar cuenta
                        </Button>
                      </div>
                    )}
                  </div>

                  <CardFooter className="py-2.5">
                    <Button
                      variant="ghost"
                      size="sm"
                      className="text-[#FF85AA] hover:bg-[#FF477E]/15 hover:text-[#F4F0FF]"
                      onClick={() => onOpenAccountCommands(acc.id)}
                    >
                      <SlidersHorizontal className="h-3.5 w-3.5" />
                      Comandos
                    </Button>

                    <div className="flex items-center gap-1">
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() => openEditAccountSheet(acc)}
                      >
                        <Edit3 className="h-3 w-3" />
                        Editar
                      </Button>
                      <Button
                        variant="ghost"
                        size="icon"
                        className="h-7 w-7 text-zinc-500 hover:bg-rose-500/10 hover:text-rose-400"
                        onClick={() => handleDeleteAccount(acc)}
                        aria-label={`Eliminar ${acc.alias}`}
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </Button>
                    </div>
                  </CardFooter>
                </Card>
              );
            })}
          </div>
        )}
      </section>

      {/* Account Add / Edit Sheet Drawer */}
      <Sheet open={draft !== null} onOpenChange={(open) => !open && setDraft(null)}>
        <SheetContent>
          {draft && (
            <>
              <SheetHeader>
                <SheetTitle>
                  {draft.isNew ? 'Nueva cuenta' : `Editar cuenta — ${draft.alias}`}
                </SheetTitle>
                <SheetDescription>
                  Los tokens se cifran en disco con AES-256-GCM y nunca se exponen en GET.
                </SheetDescription>
              </SheetHeader>

              <SheetBody>
                <div className="space-y-1.5">
                  <Label htmlFor="acc-alias">Alias</Label>
                  <Input
                    id="acc-alias"
                    value={draft.alias}
                    onChange={(e) => setDraft({ ...draft, alias: e.target.value })}
                    placeholder="Ej. Cuenta Principal"
                  />
                </div>

                <div className="space-y-1.5">
                  <Label htmlFor="acc-id">Identificador interno</Label>
                  <Input
                    id="acc-id"
                    disabled={!draft.isNew}
                    value={draft.id}
                    onChange={(e) => setDraft({ ...draft, id: e.target.value })}
                    className="font-mono"
                  />
                </div>

                <div className="space-y-1.5">
                  <div className="flex items-center justify-between">
                    <Label htmlFor="acc-token">Token de Discord</Label>
                    {draft.hasToken && !draft.tokenDirty && (
                      <Badge tone="success" className="px-2 py-0 text-[10px]">
                        Guardado
                      </Badge>
                    )}
                  </div>
                  <Input
                    id="acc-token"
                    type="password"
                    autoComplete="new-password"
                    value={draft.token}
                    onChange={(e) =>
                      setDraft({
                        ...draft,
                        token: e.target.value,
                        tokenDirty: e.target.value.length > 0,
                      })
                    }
                    placeholder={
                      draft.hasToken
                        ? '•••••••••••• (vacío para conservar el actual)'
                        : 'Pega el token aquí'
                    }
                    className="font-mono"
                  />
                  <p className="flex items-center gap-1 text-[11px] text-zinc-500">
                    <AlertTriangle className="h-3 w-3 text-amber-400" />
                    Solo se envía al backend si modificas este campo.
                  </p>
                </div>

                <div className="space-y-1.5">
                  <Label htmlFor="acc-channel">ID de canal principal (channelId)</Label>
                  <Input
                    id="acc-channel"
                    value={draft.channelId}
                    onChange={(e) => setDraft({ ...draft, channelId: e.target.value })}
                    placeholder="1234567890123456789"
                    className="font-mono"
                  />
                </div>

                <Separator />

                <div className="space-y-3 rounded-lg border border-white/10 bg-[#120E21] p-3.5">
                  <div className="flex items-center justify-between gap-3">
                    <div>
                      <p className="text-xs font-medium text-zinc-100">Cuenta habilitada</p>
                      <p className="text-[11px] text-zinc-400">
                        Se conecta automáticamente al iniciar el servicio.
                      </p>
                    </div>
                    <Switch
                      checked={draft.enabled}
                      onCheckedChange={(checked) => setDraft({ ...draft, enabled: checked })}
                    />
                  </div>

                  <Separator />

                  <div className="flex items-center justify-between gap-3">
                    <div>
                      <p className="text-xs font-medium text-zinc-100">Flag Donor (isDonor)</p>
                      <p className="text-[11px] text-zinc-400">
                        Habilita <code className="font-mono text-indigo-300">!claim</code> cada 12h.
                      </p>
                    </div>
                    <Switch
                      checked={draft.isDonor}
                      onCheckedChange={(checked) => setDraft({ ...draft, isDonor: checked })}
                    />
                  </div>
                </div>

                {!draft.isNew && (
                  <Button
                    variant="outline"
                    className="w-full border-indigo-500/30 text-indigo-300 hover:bg-indigo-500/10"
                    onClick={() => {
                      const target = draft.id;
                      setDraft(null);
                      onOpenAccountCommands(target);
                    }}
                  >
                    <SlidersHorizontal className="h-3.5 w-3.5" />
                    Abrir comandos y overrides de esta cuenta
                  </Button>
                )}
              </SheetBody>

              <SheetFooter className="justify-end">
                <Button variant="outline" onClick={() => setDraft(null)}>
                  Cancelar
                </Button>
                <Button variant="primary" disabled={savingDraft} onClick={handleSaveDraft}>
                  {savingDraft ? 'Guardando...' : 'Guardar cuenta'}
                </Button>
              </SheetFooter>
            </>
          )}
        </SheetContent>
      </Sheet>
    </div>
  );
}
