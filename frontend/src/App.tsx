import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  FlaskConical,
  Home,
  LogOut,
  Play,
  Radio,
  Settings,
  Shield,
  ShieldAlert,
  SlidersHorizontal,
  Square,
  Terminal,
  UserCircle2,
  Users,
  X,
} from 'lucide-react';
import { Toaster, toast } from 'sonner';
import {
  clearAllClientSessionStorage,
  getStoredAuthToken,
  hydrateStoredAuthToken,
  setStoredAuthToken,
  sotanoApi,
} from './api';
import { getPersonalAppConfig, hydrateNativeServerUrl } from './config/appConfig';
import { MoneyProgressBar } from './components/MoneyProgressBar';
import { Badge } from './components/ui/badge';
import { Button } from './components/ui/button';
import { TooltipProvider } from './components/ui/tooltip';
import { useSotanoSocket } from './hooks/useSotanoSocket';
import { cn } from './lib/utils';
import { AdminPage } from './pages/AdminPage';
import { CommandsPage } from './pages/CommandsPage';
import { ConsolePage } from './pages/ConsolePage';
import { HomePage } from './pages/HomePage';
import { LoginPage } from './pages/LoginPage';
import { SettingsPage } from './pages/SettingsPage';
import type { AuthUser, NavTab } from './types';

const BASE_NAV_ITEMS: Array<{ id: NavTab; label: string; subtitle: string; icon: typeof Home }> = [
  { id: 'home', label: 'Inicio', subtitle: 'Resumen, gráfica y cuentas', icon: Home },
  {
    id: 'commands',
    label: 'Comandos',
    subtitle: 'Nekotina, Casino, Economía y Minijuegos',
    icon: SlidersHorizontal,
  },
  { id: 'console', label: 'Consola', subtitle: 'Logs en vivo, diagnóstico y Terminal 3', icon: Terminal },
  { id: 'settings', label: 'Ajustes', subtitle: 'Bots, retardos y respaldo JSON', icon: Settings },
];

const ADMIN_NAV_ITEM: { id: NavTab; label: string; subtitle: string; icon: typeof Home } = {
  id: 'admin',
  label: 'Panel Admin',
  subtitle: 'Gestión de usuarios, roles, Gateway y métricas globales',
  icon: Shield,
};

function readTabFromPathname(): NavTab {
  if (typeof window === 'undefined') return 'home';
  const path = window.location.pathname.replace(/\/+$/, '') || '/';
  if (path === '/admin') return 'admin';
  if (path === '/commands') return 'commands';
  if (path === '/console') return 'console';
  if (path === '/settings') return 'settings';
  return 'home';
}

function tabToPathname(tab: NavTab): string {
  return tab === 'home' ? '/' : `/${tab}`;
}

export default function App() {
  const [authChecking, setAuthChecking] = useState(true);
  const [authToken, setAuthToken] = useState<string | null>(() => getStoredAuthToken());
  const [authUser, setAuthUser] = useState<AuthUser | null>(null);
  const [hasUsers, setHasUsers] = useState(true);

  const socket = useSotanoSocket(authUser ? authToken : null);
  const [activeTab, setActiveTab] = useState<NavTab>(() => readTabFromPathname());
  const [selectedAccountId, setSelectedAccountId] = useState<string | null>(null);
  const [busyService, setBusyService] = useState(false);
  const [busyDryRun, setBusyDryRun] = useState(false);

  const navigateTab = useCallback(
    (nextTab: NavTab, options?: { replace?: boolean }) => {
      const safeTab: NavTab = nextTab === 'admin' && authUser?.role !== 'admin' ? 'home' : nextTab;
      setActiveTab(safeTab);
      if (typeof window !== 'undefined') {
        const targetPath = tabToPathname(safeTab);
        if (window.location.pathname !== targetPath) {
          if (options?.replace) {
            window.history.replaceState(null, '', targetPath);
          } else {
            window.history.pushState(null, '', targetPath);
          }
        }
      }
    },
    [authUser?.role],
  );

  useEffect(() => {
    const onPopState = () => {
      const requested = readTabFromPathname();
      if (requested === 'admin' && authUser?.role !== 'admin') {
        navigateTab('home', { replace: true });
      } else {
        setActiveTab(requested);
      }
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, [authUser?.role, navigateTab]);

  useEffect(() => {
    let active = true;
    void (async () => {
      try {
        await hydrateNativeServerUrl();
        await hydrateStoredAuthToken();

        const res = await sotanoApi.getAuthMe();
        if (!active) return;
        setHasUsers(res.hasUsers);

        if (res.authenticated && res.user) {
          setAuthUser(res.user);
          setAuthToken(getStoredAuthToken());
          return;
        }

        // Personal APK auto-login when credentials are configured locally in `personalAppConfig.ts`
        const autoLogin = getPersonalAppConfig().AUTO_LOGIN;
        if (autoLogin?.enabled && autoLogin.username?.trim() && autoLogin.password) {
          try {
            const logged = await sotanoApi.login({
              username: autoLogin.username.trim(),
              password: autoLogin.password,
            });
            if (!active) return;
            setStoredAuthToken(logged.token);
            setAuthToken(logged.token);
            setAuthUser(logged.user);
            setHasUsers(true);
            return;
          } catch {
            // Fall through cleanly to manual login screen if credentials/network fail
          }
        }

        setStoredAuthToken(null);
        setAuthToken(null);
        setAuthUser(null);
      } catch {
        if (!active) return;
        setStoredAuthToken(null);
        setAuthToken(null);
        setAuthUser(null);
      } finally {
        if (active) setAuthChecking(false);
      }
    })();
    return () => {
      active = false;
    };
  }, []);

  const navItems = useMemo(
    () => (authUser?.role === 'admin' ? [...BASE_NAV_ITEMS, ADMIN_NAV_ITEM] : BASE_NAV_ITEMS),
    [authUser?.role],
  );

  // Strict RBAC route guard: non-admin users accessing /admin are redirected immediately to /
  useEffect(() => {
    if (authChecking) return;
    if (activeTab === 'admin' && authUser?.role !== 'admin') {
      setActiveTab('home');
      if (typeof window !== 'undefined' && window.location.pathname === '/admin') {
        window.history.replaceState(null, '', '/');
      }
      if (authUser) {
        toast.warning('Acceso restringido: el Panel Admin es exclusivo para administradores.');
      }
    }
  }, [activeTab, authChecking, authUser]);

  const handleLogout = async () => {
    try {
      await sotanoApi.logout();
    } catch {
      // Ignore network error on logout
    }
    toast.dismiss();
    clearAllClientSessionStorage();
    socket.resetSessionData();
    setSelectedAccountId(null);
    setAuthToken(null);
    setAuthUser(null);
    setActiveTab('home');
    if (typeof window !== 'undefined' && window.location.pathname !== '/') {
      window.history.replaceState(null, '', '/');
    }
    toast.info('Sesión cerrada y caché local limpiada');
  };

  const dryRun = socket.state?.dryRun ?? false;

  const activeAccountsCount = useMemo(
    () => socket.accounts.filter((acc) => acc.enabled && !acc.pausedByCaptcha).length,
    [socket.accounts],
  );

  const activeNavMeta = useMemo(
    () => navItems.find((n) => n.id === activeTab) ?? navItems[0]!,
    [activeTab, navItems],
  );

  const handleOpenAccountCommands = useCallback(
    (accountId: string) => {
      setSelectedAccountId(accountId);
      navigateTab('commands');
    },
    [navigateTab],
  );

  const handleToggleService = async () => {
    setBusyService(true);
    try {
      if (socket.serviceRunning) {
        await sotanoApi.stopService();
        toast.warning('Motor Farmea detenido');
      } else {
        await sotanoApi.startService();
        toast.success('Motor Farmea iniciado');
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

  // Mandatory Auth Guard: hide sidebar, dashboard, and block /ws until authenticated
  if (authChecking) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-[#0F0C1B] text-xs text-[#A699C9]">
        Verificando sesión JWT en Farmea...
        <Toaster theme="dark" position="bottom-right" richColors />
      </div>
    );
  }

  if (!authUser || !authToken) {
    return (
      <>
        <LoginPage
          hasUsers={hasUsers}
          onAuthenticated={(token, user) => {
            // Wipe any stale in-memory state from a prior user before entering the new session
            socket.resetSessionData();
            setSelectedAccountId(null);
            setStoredAuthToken(token);
            setAuthToken(token);
            setAuthUser(user);
            setHasUsers(true);
            const initialTab = readTabFromPathname();
            if (initialTab === 'admin' && user.role !== 'admin') {
              setActiveTab('home');
              if (typeof window !== 'undefined') {
                window.history.replaceState(null, '', '/');
              }
            }
          }}
        />
        <Toaster theme="dark" position="bottom-right" richColors />
      </>
    );
  }

  return (
    <TooltipProvider delayDuration={200}>
      <div className="flex min-h-screen bg-[#0F0C1B] text-[#F4F0FF]">
        {/* Desktop Fixed Sidebar (>= md) */}
        <aside className="fixed inset-y-0 left-0 z-30 hidden w-56 flex-col border-r border-white/10 bg-[#130F23] md:flex">
          <div className="flex h-14 items-center gap-2.5 border-b border-white/10 px-4">
            <div className="flex h-8 w-8 items-center justify-center rounded-xl bg-gradient-to-br from-[#FF477E] to-[#9B5DE5] font-mono text-xs font-bold text-white shadow-[0_0_16px_rgba(255,71,126,0.35)]">
              F
            </div>
            <div className="min-w-0">
              <p className="truncate text-sm font-bold tracking-tight text-[#F4F0FF]">Farmea</p>
              <p className="truncate text-[10px] text-[#00F5D4]">Automatización 24/7</p>
            </div>
          </div>

          <nav className="flex-1 space-y-1 p-2.5">
            {BASE_NAV_ITEMS.map((item) => {
              const Icon = item.icon;
              const isActive = activeTab === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => navigateTab(item.id)}
                  className={cn(
                    'flex w-full items-center justify-between rounded-xl px-3 py-2 text-xs font-medium transition-all active:scale-95',
                    isActive
                      ? 'bg-[#231D3A] text-[#F4F0FF] ring-1 ring-inset ring-[#FF477E]/45 shadow-[0_0_14px_rgba(255,71,126,0.14)]'
                      : 'text-[#A699C9] hover:bg-white/[0.05] hover:text-[#F4F0FF]',
                  )}
                >
                  <span className="flex items-center gap-2.5">
                    <Icon
                      className={cn('h-4 w-4', isActive ? 'text-[#FF477E]' : 'text-[#8778B0]')}
                    />
                    {item.label}
                  </span>

                  {item.id === 'commands' && socket.pendingMinigameQuestions.length > 0 && (
                    <span className="rounded-full bg-amber-400/20 px-1.5 py-0.5 font-mono text-[10px] tabular-nums text-amber-300">
                      {socket.pendingMinigameQuestions.length}
                    </span>
                  )}

                  {item.id === 'console' && socket.incidents.length > 0 && (
                    <span className="rounded-full bg-[#FF477E]/25 px-1.5 py-0.5 font-mono text-[10px] tabular-nums text-[#FF85AA]">
                      {socket.incidents.length}
                    </span>
                  )}
                </button>
              );
            })}

            {authUser.role === 'admin' && (
              <div className="pt-3">
                <div className="mb-1.5 flex items-center gap-2 px-3">
                  <span className="text-[10px] font-semibold uppercase tracking-wider text-[#FF477E]/85">
                    Administración
                  </span>
                  <span className="h-px flex-1 bg-white/10" />
                </div>
                <button
                  type="button"
                  onClick={() => navigateTab('admin')}
                  className={cn(
                    'flex w-full items-center justify-between rounded-xl px-3 py-2 text-xs font-medium transition-all active:scale-95',
                    activeTab === 'admin'
                      ? 'bg-[#231D3A] text-[#F4F0FF] ring-1 ring-inset ring-[#FF477E]/60 shadow-[0_0_16px_rgba(255,71,126,0.2)]'
                      : 'border border-[#FF477E]/20 bg-[#1A162B]/70 text-[#F4F0FF]/85 hover:border-[#FF477E]/45 hover:bg-[#231D3A]/80',
                  )}
                >
                  <span className="flex items-center gap-2.5">
                    <Shield
                      className={cn(
                        'h-4 w-4',
                        activeTab === 'admin' ? 'text-[#FF477E]' : 'text-[#00F5D4]',
                      )}
                    />
                    {ADMIN_NAV_ITEM.label}
                  </span>
                  <span className="rounded-full bg-[#FF477E]/20 px-1.5 py-0.5 font-mono text-[9px] uppercase text-[#FF85AA]">
                    ADMIN
                  </span>
                </button>
              </div>
            )}
          </nav>

          {/* Sidebar Account & Live WS Status Footer */}
          <div className="space-y-2 border-t border-white/10 p-3">
            <div className="flex items-center justify-between gap-2 rounded-xl border border-[#FF477E]/25 bg-[#1A162B] px-2.5 py-2">
              <div className="flex min-w-0 items-center gap-2">
                <UserCircle2 className="h-4 w-4 shrink-0 text-[#FF477E]" />
                <div className="min-w-0">
                  <p className="truncate text-[11px] font-semibold text-[#F4F0FF]">
                    {authUser.username}
                  </p>
                  <p className="truncate text-[10px] text-[#00F5D4]/85">
                    {authUser.role === 'admin' ? 'Administrador' : 'Usuario'} · JWT
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => void handleLogout()}
                className="rounded-lg p-1 text-[#A699C9] transition-all active:scale-95 hover:bg-white/10 hover:text-[#F4F0FF]"
                title="Cerrar sesión"
              >
                <LogOut className="h-3.5 w-3.5" />
              </button>
            </div>

            <div className="flex items-center justify-between rounded-xl border border-white/10 bg-[#1A162B] px-2.5 py-2">
              <div className="flex items-center gap-2">
                <span
                  className={cn(
                    'h-2 w-2 rounded-full',
                    socket.connected
                      ? 'bg-[#00F5D4] shadow-[0_0_8px_#00F5D4]'
                      : socket.reconnecting
                        ? 'animate-pulse bg-amber-400'
                        : 'bg-rose-500',
                  )}
                />
                <span className="text-[11px] font-medium text-[#D6CCF2]">
                  {socket.connected
                    ? 'WS en vivo'
                    : socket.reconnecting
                      ? 'Reconectando...'
                      : 'Desconectado'}
                </span>
              </div>
              <Radio className="h-3.5 w-3.5 text-[#00F5D4]" />
            </div>
          </div>
        </aside>

        {/* Main Shell (offset by sidebar on desktop) */}
        <div className="flex min-h-screen flex-1 flex-col pb-16 md:pl-56 md:pb-0">
          {/* Global Sticky Topbar */}
          <header className="sticky top-0 z-20 border-b border-white/10 bg-[#0F0C1B]/90 backdrop-blur-md">
            <div className="mx-auto flex h-14 max-w-7xl items-center justify-between gap-3 px-4 sm:px-6">
              <div className="flex min-w-0 items-center gap-3">
                {/* Mobile Brand Mark */}
                <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-gradient-to-br from-[#FF477E] to-[#9B5DE5] font-mono text-xs font-bold text-white shadow-[0_0_12px_rgba(255,71,126,0.35)] md:hidden">
                  F
                </div>
                <div className="min-w-0">
                  <h1 className="truncate text-sm font-semibold tracking-tight text-[#F4F0FF]">
                    {activeNavMeta.label}
                  </h1>
                  <p className="hidden truncate text-[11px] text-[#A699C9] sm:block">
                    {activeNavMeta.subtitle}
                  </p>
                </div>
              </div>

              <div className="flex shrink-0 items-center gap-2">
                {/* Mobile Auth Logout Button */}
                <button
                  type="button"
                  onClick={() => void handleLogout()}
                  className="inline-flex h-8 items-center gap-1.5 rounded-full border border-[#FF477E]/35 bg-[#FF477E]/15 px-2.5 text-[11px] font-medium text-[#FF85AA] transition-all active:scale-95 hover:bg-[#FF477E]/25 md:hidden"
                  title={`Sesión: ${authUser.username} (clic para cerrar)`}
                >
                  <UserCircle2 className="h-3.5 w-3.5" />
                  <span className="max-w-[80px] truncate">{authUser.username}</span>
                </button>

                {/* Active Accounts Counter */}
                <Badge tone="cyan" className="hidden font-mono tabular-nums sm:inline-flex">
                  <Users className="h-3 w-3" />
                  {activeAccountsCount}/{socket.accounts.length} activas
                </Badge>

                {/* Service Status Indicator */}
                <Badge tone={socket.serviceRunning ? 'success' : 'neutral'} className="hidden lg:inline-flex">
                  <span
                    className={cn(
                      'h-1.5 w-1.5 rounded-full',
                      socket.serviceRunning ? 'animate-pulse bg-emerald-400' : 'bg-[#8778B0]',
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
                    'inline-flex h-8 items-center gap-1.5 rounded-full border px-2.5 text-[11px] font-medium transition-all active:scale-95 disabled:opacity-50',
                    dryRun
                      ? 'border-amber-400/45 bg-amber-400/15 text-amber-300 hover:bg-amber-400/20'
                      : 'border-white/10 bg-[#1A162B] text-[#A699C9] hover:border-[#00F5D4]/35 hover:text-[#F4F0FF]',
                  )}
                  title="Alternar modo simulación sin llamadas a Discord"
                >
                  <FlaskConical className="h-3.5 w-3.5" />
                  <span className="hidden sm:inline">Dry-run</span>
                  <span
                    className={cn(
                      'h-1.5 w-1.5 rounded-full',
                      dryRun ? 'bg-amber-400' : 'bg-[#5E5285]',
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

            {/* Global Animated Top Money Progress Bar */}
            <MoneyProgressBar
              userId={authUser.id}
              accounts={socket.accounts}
              sotanoBalances={socket.sotanoBalances}
              casinoStats={socket.casinoStats}
            />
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
                pendingMinigameQuestions={socket.pendingMinigameQuestions}
                onDismissPendingMinigameQuestion={socket.dismissPendingMinigameQuestion}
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

            {activeTab === 'admin' && authUser.role === 'admin' && (
              <AdminPage currentUserId={authUser.id} />
            )}
          </main>
        </div>

        {/* Mobile Bottom Navigation (< md) */}
        <nav className="fixed bottom-0 left-0 right-0 z-30 border-t border-white/10 bg-[#130F23]/95 backdrop-blur-md md:hidden">
          <div className={cn('grid', navItems.length === 5 ? 'grid-cols-5' : 'grid-cols-4')}>
            {navItems.map((item) => {
              const Icon = item.icon;
              const isActive = activeTab === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => navigateTab(item.id)}
                  className={cn(
                    'flex flex-col items-center justify-center gap-1 py-2 text-[10px] font-medium transition-all active:scale-95',
                    isActive ? 'text-[#FF477E]' : 'text-[#8778B0]',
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
