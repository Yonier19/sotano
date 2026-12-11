import { useCallback, useMemo, useState } from 'react';
import {
  FlaskConical,
  Home,
  Play,
  Radio,
  Settings,
  ShieldAlert,
  SlidersHorizontal,
  Square,
  Terminal,
  Users,
  X,
} from 'lucide-react';
import { Toaster, toast } from 'sonner';
import { sotanoApi } from './api';
import { Badge } from './components/ui/badge';
import { Button } from './components/ui/button';
import { TooltipProvider } from './components/ui/tooltip';
import { useSotanoSocket } from './hooks/useSotanoSocket';
import { cn } from './lib/utils';
import { CommandsPage } from './pages/CommandsPage';
import { ConsolePage } from './pages/ConsolePage';
import { HomePage } from './pages/HomePage';
import { SettingsPage } from './pages/SettingsPage';
import type { NavTab } from './types';

const NAV_ITEMS: Array<{ id: NavTab; label: string; subtitle: string; icon: typeof Home }> = [
  { id: 'home', label: 'Inicio', subtitle: 'Resumen, gráfica y cuentas', icon: Home },
  {
    id: 'commands',
    label: 'Comandos',
    subtitle: 'Nekotina, Casino y Economía EL SÓTANO',
    icon: SlidersHorizontal,
  },
  { id: 'console', label: 'Consola', subtitle: 'Logs en vivo, diagnóstico y Terminal 3', icon: Terminal },
  { id: 'settings', label: 'Ajustes', subtitle: 'Bots, retardos y respaldo JSON', icon: Settings },
];

export default function App() {
  const socket = useSotanoSocket();
  const [activeTab, setActiveTab] = useState<NavTab>('home');
  const [selectedAccountId, setSelectedAccountId] = useState<string | null>(null);
  const [busyService, setBusyService] = useState(false);
  const [busyDryRun, setBusyDryRun] = useState(false);

  const dryRun = socket.state?.dryRun ?? false;

  const activeAccountsCount = useMemo(
    () => socket.accounts.filter((acc) => acc.enabled && !acc.pausedByCaptcha).length,
    [socket.accounts],
  );

  const activeNavMeta = useMemo(
    () => NAV_ITEMS.find((n) => n.id === activeTab) ?? NAV_ITEMS[0]!,
    [activeTab],
  );

  const handleOpenAccountCommands = useCallback((accountId: string) => {
    setSelectedAccountId(accountId);
    setActiveTab('commands');
  }, []);

  const handleToggleService = async () => {
    setBusyService(true);
    try {
      if (socket.serviceRunning) {
        await sotanoApi.stopService();
        toast.warning('Servicio Sótano detenido');
      } else {
        await sotanoApi.startService();
        toast.success('Servicio Sótano iniciado');
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Error al cambiar el estado del servicio');
    } finally {
      setBusyService(false);
    }
  };

  const handleToggleDryRun = async () => {
    setBusyDryRun(true);
    try {
      await sotanoApi.setDryRun(!dryRun);
      toast.info(!dryRun ? 'Modo simulación (dry-run) activado' : 'Modo simulación desactivado');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Error al cambiar modo simulación');
    } finally {
      setBusyDryRun(false);
    }
  };

  return (
    <TooltipProvider delayDuration={200}>
      <div className="flex min-h-screen bg-[#09090B] text-zinc-100">
        {/* Desktop Fixed Sidebar (>= md) */}
        <aside className="fixed inset-y-0 left-0 z-30 hidden w-56 flex-col border-r border-white/10 bg-[#09090B] md:flex">
          <div className="flex h-14 items-center gap-2.5 border-b border-white/10 px-4">
            <div className="flex h-7 w-7 items-center justify-center rounded-lg bg-indigo-500/15 font-mono text-xs font-bold text-indigo-400 ring-1 ring-inset ring-indigo-500/35">
              S
            </div>
            <div className="min-w-0">
              <p className="truncate text-sm font-semibold tracking-tight text-zinc-100">Sótano</p>
              <p className="truncate text-[10px] text-zinc-500">Multi-Bot Automation</p>
            </div>
          </div>

          <nav className="flex-1 space-y-1 p-2.5">
            {NAV_ITEMS.map((item) => {
              const Icon = item.icon;
              const isActive = activeTab === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => setActiveTab(item.id)}
                  className={cn(
                    'flex w-full items-center justify-between rounded-lg px-3 py-2 text-xs font-medium transition-colors',
                    isActive
                      ? 'bg-[#18181B] text-zinc-100 ring-1 ring-inset ring-white/10'
                      : 'text-zinc-400 hover:bg-white/[0.04] hover:text-zinc-200',
                  )}
                >
                  <span className="flex items-center gap-2.5">
                    <Icon
                      className={cn('h-4 w-4', isActive ? 'text-indigo-400' : 'text-zinc-500')}
                    />
                    {item.label}
                  </span>

                  {item.id === 'console' && socket.incidents.length > 0 && (
                    <span className="rounded-full bg-rose-500/20 px-1.5 py-0.5 font-mono text-[10px] tabular-nums text-rose-300">
                      {socket.incidents.length}
                    </span>
                  )}
                </button>
              );
            })}
          </nav>

          {/* Sidebar Live WS Status Footer */}
          <div className="border-t border-white/10 p-3">
            <div className="flex items-center justify-between rounded-lg border border-white/10 bg-[#111114] px-2.5 py-2">
              <div className="flex items-center gap-2">
                <span
                  className={cn(
                    'h-2 w-2 rounded-full',
                    socket.connected
                      ? 'bg-emerald-400'
                      : socket.reconnecting
                        ? 'animate-pulse bg-amber-400'
                        : 'bg-rose-500',
                  )}
                />
                <span className="text-[11px] font-medium text-zinc-300">
                  {socket.connected
                    ? 'WS en vivo'
                    : socket.reconnecting
                      ? 'Reconectando...'
                      : 'Desconectado'}
                </span>
              </div>
              <Radio className="h-3.5 w-3.5 text-zinc-500" />
            </div>
          </div>
        </aside>

        {/* Main Shell (offset by sidebar on desktop) */}
        <div className="flex min-h-screen flex-1 flex-col pb-16 md:pl-56 md:pb-0">
          {/* Global Sticky Topbar */}
          <header className="sticky top-0 z-20 border-b border-white/10 bg-[#09090B]/90 backdrop-blur-md">
            <div className="mx-auto flex h-14 max-w-7xl items-center justify-between gap-3 px-4 sm:px-6">
              <div className="flex min-w-0 items-center gap-3">
                {/* Mobile Brand Mark */}
                <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-indigo-500/15 font-mono text-xs font-bold text-indigo-400 ring-1 ring-indigo-500/35 md:hidden">
                  S
                </div>
                <div className="min-w-0">
                  <h1 className="truncate text-sm font-semibold tracking-tight text-zinc-100">
                    {activeNavMeta.label}
                  </h1>
                  <p className="hidden truncate text-[11px] text-zinc-500 sm:block">
                    {activeNavMeta.subtitle}
                  </p>
                </div>
              </div>

              <div className="flex shrink-0 items-center gap-2">
                {/* Active Accounts Counter */}
                <Badge tone="neutral" className="hidden font-mono tabular-nums sm:inline-flex">
                  <Users className="h-3 w-3 text-zinc-400" />
                  {activeAccountsCount}/{socket.accounts.length} activas
                </Badge>

                {/* Service Status Indicator */}
                <Badge tone={socket.serviceRunning ? 'success' : 'neutral'} className="hidden lg:inline-flex">
                  <span
                    className={cn(
                      'h-1.5 w-1.5 rounded-full',
                      socket.serviceRunning ? 'animate-pulse bg-emerald-400' : 'bg-zinc-500',
                    )}
                  />
                  {socket.serviceRunning ? 'En ejecución' : 'Detenido'}
                </Badge>

                {/* Interactive Dry-Run Pill */}
                <button
                  type="button"
                  disabled={busyDryRun}
                  onClick={handleToggleDryRun}
                  className={cn(
                    'inline-flex h-8 items-center gap-1.5 rounded-full border px-2.5 text-[11px] font-medium transition-colors disabled:opacity-50',
                    dryRun
                      ? 'border-amber-500/40 bg-amber-500/15 text-amber-300 hover:bg-amber-500/20'
                      : 'border-white/10 bg-[#111114] text-zinc-400 hover:border-white/20 hover:text-zinc-200',
                  )}
                  title="Alternar modo simulación sin llamadas a Discord"
                >
                  <FlaskConical className="h-3.5 w-3.5" />
                  <span className="hidden sm:inline">Dry-run</span>
                  <span
                    className={cn(
                      'h-1.5 w-1.5 rounded-full',
                      dryRun ? 'bg-amber-400' : 'bg-zinc-600',
                    )}
                  />
                </button>

                {/* Primary Start / Stop Button */}
                <Button
                  variant={socket.serviceRunning ? 'destructive' : 'success'}
                  size="md"
                  disabled={busyService}
                  onClick={handleToggleService}
                >
                  {socket.serviceRunning ? (
                    <Square className="h-3.5 w-3.5" />
                  ) : (
                    <Play className="h-3.5 w-3.5" />
                  )}
                  <span>{socket.serviceRunning ? 'Detener' : 'Iniciar'}</span>
                </Button>
              </div>
            </div>
          </header>

          {/* Persistent Captcha Alert Banner */}
          {socket.captchaAlerts.length > 0 && (
            <div className="border-b border-rose-500/30 bg-rose-950/50">
              <div className="mx-auto max-w-7xl space-y-2 px-4 py-2.5 sm:px-6">
                {socket.captchaAlerts.map((alert) => (
                  <div
                    key={alert.accountId}
                    className="flex flex-wrap items-start justify-between gap-3 rounded-lg border border-rose-500/25 bg-rose-950/60 px-3 py-2"
                  >
                    <div className="flex min-w-0 flex-1 items-start gap-2.5 text-xs text-rose-100">
                      <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-rose-400" />
                      <div className="min-w-0 space-y-1">
                        <p>
                          <strong>Captcha detectado en {alert.alias}</strong> — cuenta pausada
                          automáticamente para resolución manual.
                        </p>
                        {alert.excerpt && (
                          <p className="line-clamp-2 font-mono text-[11px] text-rose-200/90">
                            {alert.excerpt}
                          </p>
                        )}
                        {alert.buttons && alert.buttons.length > 0 && (
                          <div className="flex flex-wrap items-center gap-1 pt-0.5">
                            <span className="text-[10px] text-rose-300/80">Botones:</span>
                            {alert.buttons.map((btn, idx) => (
                              <span
                                key={`${alert.accountId}-btn-${idx}`}
                                className="rounded border border-rose-400/30 bg-rose-900/40 px-1.5 py-0.5 font-mono text-[10px] text-rose-100"
                              >
                                {btn.label}
                              </span>
                            ))}
                          </div>
                        )}
                        {alert.imageUrl && (
                          <div className="pt-1">
                            <a
                              href={alert.imageUrl}
                              target="_blank"
                              rel="noreferrer"
                              className="inline-block overflow-hidden rounded border border-rose-400/30"
                              title="Abrir imagen del captcha en nueva pestaña"
                            >
                              <img
                                src={alert.imageUrl}
                                alt={`Captcha ${alert.alias}`}
                                className="max-h-24 max-w-xs object-contain"
                              />
                            </a>
                          </div>
                        )}
                      </div>
                    </div>

                    <div className="flex shrink-0 items-center gap-2">
                      <Button
                        variant="success"
                        size="sm"
                        onClick={async () => {
                          try {
                            await sotanoApi.resumeAccountFromCaptcha(alert.accountId);
                            socket.dismissCaptchaAlert(alert.accountId);
                            toast.success(`Cuenta ${alert.alias} reanudada`);
                          } catch (err) {
                            toast.error(
                              err instanceof Error
                                ? err.message
                                : `Error reanudando ${alert.alias}`,
                            );
                          }
                        }}
                      >
                        <Play className="h-3 w-3" />
                        Reanudar cuenta
                      </Button>
                      <Button
                        variant="destructive"
                        size="sm"
                        onClick={() => setActiveTab('home')}
                      >
                        Ver cuentas
                      </Button>
                      <button
                        type="button"
                        onClick={() => socket.dismissCaptchaAlert(alert.accountId)}
                        className="rounded-md p-1 text-rose-300 hover:bg-rose-900/50"
                        aria-label="Descartar alerta"
                      >
                        <X className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Active Page View */}
          <main className="mx-auto w-full max-w-7xl flex-1 px-4 py-5 sm:px-6 sm:py-6">
            {activeTab === 'home' && (
              <HomePage
                connected={socket.connected}
                reconnecting={socket.reconnecting}
                accounts={socket.accounts}
                engineStatuses={socket.engineStatuses}
                mineCountByAccountId={socket.mineCountByAccountId}
                casinoStats={socket.casinoStats}
                sotanoBalances={socket.sotanoBalances}
                sessionHistory={socket.sessionHistory}
                onOpenAccountCommands={handleOpenAccountCommands}
              />
            )}

            {activeTab === 'commands' && (
              <CommandsPage
                state={socket.state}
                accounts={socket.accounts}
                nextRunTimestamps={socket.nextRunTimestamps}
                selectedAccountId={selectedAccountId}
                onSelectAccountId={setSelectedAccountId}
              />
            )}

            {activeTab === 'console' && (
              <ConsolePage
                logs={socket.logs}
                accounts={socket.accounts}
                incidents={socket.incidents}
                terminal3={socket.terminal3}
              />
            )}

            {activeTab === 'settings' && (
              <SettingsPage settings={socket.state?.settings ?? null} />
            )}
          </main>
        </div>

        {/* Mobile Bottom Navigation (< md) */}
        <nav className="fixed bottom-0 left-0 right-0 z-30 border-t border-white/10 bg-[#09090B]/95 backdrop-blur-md md:hidden">
          <div className="grid grid-cols-4">
            {NAV_ITEMS.map((item) => {
              const Icon = item.icon;
              const isActive = activeTab === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => setActiveTab(item.id)}
                  className={cn(
                    'flex flex-col items-center justify-center gap-1 py-2 text-[10px] font-medium transition-colors',
                    isActive ? 'text-indigo-400' : 'text-zinc-500',
                  )}
                >
                  <Icon className="h-4 w-4" />
                  <span>{item.label}</span>
                </button>
              );
            })}
          </div>
        </nav>

        <Toaster theme="dark" position="bottom-right" richColors />
      </div>
    </TooltipProvider>
  );
}
