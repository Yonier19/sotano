import { useCallback, useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';
import { sotanoApi } from '../api';
import type {
  AccountEngineStatus,
  AppState,
  CaptchaAlert,
  CasinoSessionSummary,
  ConsoleLog,
  DiagnosticIncident,
  MinigameType,
  PendingMinigameQuestion,
  PublicAccount,
  ScheduleSnapshot,
  SotanoBalancesMap,
  StateEnvelope,
} from '../types';

export interface SessionChartPoint {
  time: string;
  timestamp: number;
  casinoNet: number;
  totalBalance: number;
}

type WsMessage =
  | ({
      type: 'init';
      logs: ConsoleLog[];
      schedule?: ScheduleSnapshot;
      nextRunTimestamps?: ScheduleSnapshot;
      diagnostics?: { incidents: DiagnosticIncident[]; terminal3: string };
      pendingMinigameQuestions?: PendingMinigameQuestion[];
    } & StateEnvelope)
  | ({ type: 'state:update' } & StateEnvelope)
  | { type: 'log'; entry: ConsoleLog }
  | { type: 'logs:clear' }
  | {
      type: 'schedule:update';
      schedule?: ScheduleSnapshot;
      nextRunTimestamps?: ScheduleSnapshot;
    }
  | { type: 'captcha:alert'; alert: CaptchaAlert }
  | { type: 'diagnostic:update'; incidents: DiagnosticIncident[]; terminal3: string }
  | { type: 'casino:stats'; casinoStats: CasinoSessionSummary }
  | { type: 'sotano:balance'; sotanoBalances: SotanoBalancesMap }
  | { type: 'minigame:unknown_question'; question: PendingMinigameQuestion }
  | {
      type: 'minigame:question_learned';
      id: string | null;
      category: MinigameType;
      questionText: string;
      answer: string;
      messageId: string | null;
    };

function playCaptchaAlertBeep(): void {
  try {
    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'triangle';
    osc.frequency.setValueAtTime(740, ctx.currentTime);
    osc.frequency.setValueAtTime(520, ctx.currentTime + 0.14);
    gain.gain.setValueAtTime(0.14, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.36);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + 0.38);
  } catch {
    // Ignore autoplay restriction
  }
}

function showCaptchaBrowserNotification(alert: CaptchaAlert): void {
  try {
    if (typeof Notification !== 'undefined' && Notification.permission === 'granted') {
      new Notification(`Farmea — Captcha detectado (${alert.alias})`, {
        body: alert.excerpt || 'La cuenta ha sido pausada automáticamente.',
      });
    }
  } catch {
    // Ignore unsupported notification environments
  }
}

function sumTotalBalances(balances: SotanoBalancesMap): number {
  let total = 0;
  for (const item of Object.values(balances)) {
    if (item.lastUpdatedAt) {
      total += item.total;
    }
  }
  return total;
}

function formatChartTime(ts: number): string {
  return new Date(ts).toLocaleTimeString([], {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

export interface SotanoSocketState {
  connected: boolean;
  reconnecting: boolean;
  state: AppState | null;
  accounts: PublicAccount[];
  tokenStatusByAccountId: Record<string, boolean>;
  mineCountByAccountId: Record<string, number>;
  serviceRunning: boolean;
  engineStatuses: AccountEngineStatus[];
  logs: ConsoleLog[];
  nextRunTimestamps: ScheduleSnapshot;
  incidents: DiagnosticIncident[];
  terminal3: string;
  casinoStats: CasinoSessionSummary | null;
  sotanoBalances: SotanoBalancesMap;
  sessionHistory: SessionChartPoint[];
  captchaAlerts: CaptchaAlert[];
  pendingMinigameQuestions: PendingMinigameQuestion[];
  dismissCaptchaAlert: (accountId: string) => void;
  dismissPendingMinigameQuestion: (id: string) => void;
  refreshState: () => Promise<void>;
  resetSessionData: () => void;
}

export function useSotanoSocket(authToken: string | null): SotanoSocketState {
  const [connected, setConnected] = useState(false);
  const [reconnecting, setReconnecting] = useState(false);
  const [state, setState] = useState<AppState | null>(null);
  const [accounts, setAccounts] = useState<PublicAccount[]>([]);
  const [tokenStatusByAccountId, setTokenStatusByAccountId] = useState<Record<string, boolean>>({});
  const [mineCountByAccountId, setMineCountByAccountId] = useState<Record<string, number>>({});
  const [serviceRunning, setServiceRunning] = useState(false);
  const [engineStatuses, setEngineStatuses] = useState<AccountEngineStatus[]>([]);
  const [logs, setLogs] = useState<ConsoleLog[]>([]);
  const [nextRunTimestamps, setNextRunTimestamps] = useState<ScheduleSnapshot>({});
  const [incidents, setIncidents] = useState<DiagnosticIncident[]>([]);
  const [terminal3, setTerminal3] = useState(
    '[TERMINAL 3 | SOTANO] unique=0 ERR=0 FEAT=0 UNH=0\nSTATUS: CLEAN',
  );
  const [casinoStats, setCasinoStats] = useState<CasinoSessionSummary | null>(null);
  const [sotanoBalances, setSotanoBalances] = useState<SotanoBalancesMap>({});
  const [sessionHistory, setSessionHistory] = useState<SessionChartPoint[]>([]);
  const [captchaAlerts, setCaptchaAlerts] = useState<CaptchaAlert[]>([]);
  const [pendingMinigameQuestions, setPendingMinigameQuestions] = useState<
    PendingMinigameQuestion[]
  >([]);

  const stateRef = useRef<AppState | null>(null);
  stateRef.current = state;

  const latestCasinoNetRef = useRef(0);
  const latestTotalBalanceRef = useRef(0);
  const hadConnectedOnceRef = useRef(false);
  const pausedCaptchaIdsRef = useRef<Set<string>>(new Set());

  const pushHistoryPoint = useCallback((casinoNet: number, totalBalance: number) => {
    const now = Date.now();
    setSessionHistory((prev) => [
      ...prev.slice(-59),
      {
        time: formatChartTime(now),
        timestamp: now,
        casinoNet,
        totalBalance,
      },
    ]);
  }, []);

  const applyEnvelope = useCallback((env: StateEnvelope) => {
    setState(env.state);
    setAccounts(env.accounts ?? []);
    setTokenStatusByAccountId(env.tokenStatusByAccountId ?? {});
    setMineCountByAccountId(env.mineCountByAccountId ?? {});
    setServiceRunning(Boolean(env.serviceRunning));
    setEngineStatuses(env.engineStatuses ?? []);

    if (env.casinoStats) {
      setCasinoStats(env.casinoStats);
      latestCasinoNetRef.current = env.casinoStats.netBalance;
    }
    if (env.sotanoBalances) {
      setSotanoBalances(env.sotanoBalances);
      latestTotalBalanceRef.current = sumTotalBalances(env.sotanoBalances);
    }

    // Track newly paused accounts for persistent captcha Sonner alerts
    const nextPaused = new Set<string>();
    for (const acc of env.accounts ?? []) {
      if (acc.pausedByCaptcha) {
        nextPaused.add(acc.id);
        if (!pausedCaptchaIdsRef.current.has(acc.id)) {
          toast.error(`Captcha activo en ${acc.alias}`, {
            id: `captcha-${acc.id}`,
            description: 'La cuenta quedó pausada automáticamente. Resuélvelo manualmente y reanuda.',
            duration: Infinity,
            action: {
              label: 'Reanudar cuenta',
              onClick: () => {
                void sotanoApi
                  .resumeAccountFromCaptcha(acc.id)
                  .then(() => {
                    toast.dismiss(`captcha-${acc.id}`);
                    setCaptchaAlerts((prev) => prev.filter((item) => item.accountId !== acc.id));
                    toast.success(`Cuenta ${acc.alias} reanudada`);
                  })
                  .catch((err) => {
                    toast.error(
                      err instanceof Error ? err.message : `Error reanudando ${acc.alias}`,
                    );
                  });
              },
            },
          });
        }
      } else if (pausedCaptchaIdsRef.current.has(acc.id)) {
        toast.dismiss(`captcha-${acc.id}`);
        setCaptchaAlerts((prev) => prev.filter((item) => item.accountId !== acc.id));
      }
    }
    pausedCaptchaIdsRef.current = nextPaused;
  }, []);

  const refreshState = useCallback(async () => {
    if (!authToken) return;
    const env = await sotanoApi.getState();
    applyEnvelope(env);
  }, [applyEnvelope, authToken]);

  const dismissCaptchaAlert = useCallback((accountId: string) => {
    setCaptchaAlerts((prev) => prev.filter((item) => item.accountId !== accountId));
    toast.dismiss(`captcha-${accountId}`);
  }, []);

  const dismissPendingMinigameQuestion = useCallback((id: string) => {
    setPendingMinigameQuestions((prev) => prev.filter((item) => item.id !== id));
  }, []);

  const resetSessionData = useCallback(() => {
    for (const accId of pausedCaptchaIdsRef.current) {
      toast.dismiss(`captcha-${accId}`);
    }
    toast.dismiss('ws-disconnected');
    pausedCaptchaIdsRef.current = new Set();
    latestCasinoNetRef.current = 0;
    latestTotalBalanceRef.current = 0;
    hadConnectedOnceRef.current = false;
    stateRef.current = null;
    setConnected(false);
    setReconnecting(false);
    setState(null);
    setAccounts([]);
    setTokenStatusByAccountId({});
    setMineCountByAccountId({});
    setServiceRunning(false);
    setEngineStatuses([]);
    setLogs([]);
    setNextRunTimestamps({});
    setIncidents([]);
    setTerminal3('[TERMINAL 3 | SOTANO] unique=0 ERR=0 FEAT=0 UNH=0\nSTATUS: CLEAN');
    setCasinoStats(null);
    setSotanoBalances({});
    setSessionHistory([]);
    setCaptchaAlerts([]);
    setPendingMinigameQuestions([]);
  }, []);

  useEffect(() => {
    // Always wipe previous session state in memory whenever the JWT token changes or clears
    resetSessionData();
    if (!authToken) {
      return;
    }
    let active = true;
    void sotanoApi
      .getState()
      .then((env) => {
        if (active) applyEnvelope(env);
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [applyEnvelope, authToken, resetSessionData]);

  useEffect(() => {
    // Strictly block WebSocket connection until authenticated with a valid JWT
    if (!authToken) {
      setConnected(false);
      setReconnecting(false);
      return;
    }

    let disposed = false;
    let ws: WebSocket | null = null;
    let reconnectTimer: number | null = null;
    let attempt = 0;

    const connect = () => {
      if (disposed) return;
      const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const url = `${protocol}//${window.location.host}/ws?token=${encodeURIComponent(authToken)}`;

      try {
        ws = new WebSocket(url);
      } catch {
        scheduleReconnect();
        return;
      }

      ws.onopen = () => {
        const wasReconnecting = hadConnectedOnceRef.current && attempt > 0;
        hadConnectedOnceRef.current = true;
        attempt = 0;
        setConnected(true);
        setReconnecting(false);
        toast.dismiss('ws-disconnected');
        if (wasReconnecting) {
          toast.success('Conexión WebSocket restablecida', { duration: 3000 });
        }
      };

      ws.onmessage = (event) => {
        try {
          const payload = JSON.parse(String(event.data)) as WsMessage;
          if (payload.type === 'init') {
            applyEnvelope(payload);
            setLogs(payload.logs ?? []);
            setNextRunTimestamps(payload.nextRunTimestamps ?? payload.schedule ?? {});
            if (payload.diagnostics) {
              setIncidents(payload.diagnostics.incidents);
              setTerminal3(payload.diagnostics.terminal3);
            }
            if (Array.isArray(payload.pendingMinigameQuestions)) {
              setPendingMinigameQuestions(payload.pendingMinigameQuestions);
            }
            const hasInitialData =
              (payload.casinoStats?.gamesPlayed ?? 0) > 0 ||
              sumTotalBalances(payload.sotanoBalances ?? {}) > 0;
            if (hasInitialData) {
              pushHistoryPoint(
                payload.casinoStats?.netBalance ?? 0,
                sumTotalBalances(payload.sotanoBalances ?? {}),
              );
            }
          } else if (payload.type === 'state:update') {
            applyEnvelope(payload);
          } else if (payload.type === 'log') {
            setLogs((prev) => [...prev.slice(-399), payload.entry]);
            if (payload.entry.metadata?.notification === true) {
              toast.warning(payload.entry.message, {
                duration: 10_000,
              });
            }
          } else if (payload.type === 'logs:clear') {
            setLogs([]);
          } else if (payload.type === 'schedule:update') {
            setNextRunTimestamps(payload.nextRunTimestamps ?? payload.schedule ?? {});
          } else if (payload.type === 'diagnostic:update') {
            setIncidents(payload.incidents);
            setTerminal3(payload.terminal3);
          } else if (payload.type === 'casino:stats') {
            setCasinoStats(payload.casinoStats);
            latestCasinoNetRef.current = payload.casinoStats.netBalance;
            pushHistoryPoint(payload.casinoStats.netBalance, latestTotalBalanceRef.current);
          } else if (payload.type === 'sotano:balance') {
            setSotanoBalances(payload.sotanoBalances);
            const nextTotal = sumTotalBalances(payload.sotanoBalances);
            latestTotalBalanceRef.current = nextTotal;
            pushHistoryPoint(latestCasinoNetRef.current, nextTotal);
          } else if (payload.type === 'minigame:unknown_question') {
            const q = payload.question;
            setPendingMinigameQuestions((prev) => [
              q,
              ...prev.filter((item) => item.id !== q.id && item.messageId !== q.messageId),
            ]);
            toast.info(`Pregunta nueva (${q.category.toUpperCase()})`, {
              description: `${q.questionText.slice(0, 120)} — Respóndela en Comandos → Minijuegos para enviarla y aprenderla.`,
              duration: 12_000,
            });
          } else if (payload.type === 'minigame:question_learned') {
            setPendingMinigameQuestions((prev) =>
              prev.filter(
                (item) =>
                  item.id !== payload.id &&
                  item.messageId !== payload.messageId &&
                  item.questionText.toLowerCase() !== payload.questionText.toLowerCase(),
              ),
            );
          } else if (payload.type === 'captcha:alert') {
            const alert = payload.alert;
            setCaptchaAlerts((prev) => [
              alert,
              ...prev.filter((a) => a.accountId !== alert.accountId),
            ]);
            pausedCaptchaIdsRef.current.add(alert.accountId);

            const detailsParts: string[] = [];
            if (alert.excerpt) detailsParts.push(alert.excerpt);
            if (alert.buttons && alert.buttons.length > 0) {
              detailsParts.push(
                `Botones: ${alert.buttons.map((b) => b.label).join(' | ')}`,
              );
            }
            if (alert.imageUrl) {
              detailsParts.push('Imagen de captcha capturada en el aviso superior.');
            }

            toast.error(`Captcha detectado en ${alert.alias}`, {
              id: `captcha-${alert.accountId}`,
              description:
                detailsParts.join(' • ') ||
                'Cuenta pausada automáticamente. Resuélvelo manualmente y reanuda.',
              duration: Infinity,
              action: {
                label: 'Reanudar cuenta',
                onClick: () => {
                  void sotanoApi
                    .resumeAccountFromCaptcha(alert.accountId)
                    .then(() => {
                      toast.dismiss(`captcha-${alert.accountId}`);
                      setCaptchaAlerts((prev) =>
                        prev.filter((item) => item.accountId !== alert.accountId),
                      );
                      toast.success(`Cuenta ${alert.alias} reanudada`);
                    })
                    .catch((err) => {
                      toast.error(
                        err instanceof Error ? err.message : `Error reanudando ${alert.alias}`,
                      );
                    });
                },
              },
            });

            const settings = stateRef.current?.settings;
            if (settings?.captchaSoundEnabled !== false) {
              playCaptchaAlertBeep();
            }
            if (settings?.browserNotificationsEnabled) {
              showCaptchaBrowserNotification(alert);
            }
          }
        } catch {
          // Ignore malformed WS message
        }
      };

      ws.onclose = () => {
        setConnected(false);
        if (!disposed) {
          scheduleReconnect();
        }
      };

      ws.onerror = () => {
        ws?.close();
      };
    };

    const scheduleReconnect = () => {
      if (disposed || reconnectTimer !== null) return;
      attempt += 1;
      setReconnecting(true);
      if (hadConnectedOnceRef.current && attempt === 1) {
        toast.warning('Conexión WebSocket perdida', {
          id: 'ws-disconnected',
          description: 'Intentando reconectar automáticamente con el servidor...',
          duration: 6000,
        });
      }
      const delayMs = Math.min(15_000, 1000 * 2 ** Math.min(attempt - 1, 4));
      reconnectTimer = window.setTimeout(() => {
        reconnectTimer = null;
        connect();
      }, delayMs);
    };

    connect();

    return () => {
      disposed = true;
      if (reconnectTimer !== null) {
        window.clearTimeout(reconnectTimer);
      }
      ws?.close();
    };
  }, [applyEnvelope, pushHistoryPoint, authToken]);

  return {
    connected,
    reconnecting,
    state,
    accounts,
    tokenStatusByAccountId,
    mineCountByAccountId,
    serviceRunning,
    engineStatuses,
    logs,
    nextRunTimestamps,
    incidents,
    terminal3,
    casinoStats,
    sotanoBalances,
    sessionHistory,
    captchaAlerts,
    pendingMinigameQuestions,
    dismissCaptchaAlert,
    dismissPendingMinigameQuestion,
    refreshState,
    resetSessionData,
  };
}
