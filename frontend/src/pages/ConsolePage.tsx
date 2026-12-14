import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  ArrowDownToLine,
  Check,
  Copy,
  FileWarning,
  Terminal,
  Trash2,
} from 'lucide-react';
import { toast } from 'sonner';
import { sotanoApi } from '../api';
import { Badge } from '../components/ui/badge';
import { Button } from '../components/ui/button';
import { Card } from '../components/ui/card';
import { ScrollArea } from '../components/ui/scroll-area';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '../components/ui/select';
import { Switch } from '../components/ui/switch';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../components/ui/tabs';
import { cn } from '../lib/utils';
import type {
  ConsoleLog,
  ConsoleLogLevel,
  DiagnosticIncident,
  PublicAccount,
} from '../types';

interface ConsolePageProps {
  logs: ConsoleLog[];
  accounts: PublicAccount[];
  incidents: DiagnosticIncident[];
  terminal3: string;
}

const LEVEL_COLOR: Record<ConsoleLogLevel, string> = {
  debug: 'text-zinc-500',
  info: 'text-sky-400',
  warn: 'text-amber-400',
  error: 'text-rose-400',
  success: 'text-emerald-400',
};

const INCIDENT_TONE: Record<DiagnosticIncident['kind'], 'danger' | 'warning' | 'accent'> = {
  ERROR: 'danger',
  MISSING_FEATURE: 'warning',
  UNHANDLED: 'accent',
};

export function ConsolePage({ logs, accounts, incidents, terminal3 }: ConsolePageProps) {
  const [accountFilter, setAccountFilter] = useState<string>('all');
  const [levelFilter, setLevelFilter] = useState<string>('all');
  const [autoScroll, setAutoScroll] = useState<boolean>(true);
  const [copiedKey, setCopiedKey] = useState<'md' | 't3' | null>(null);
  const viewportRef = useRef<HTMLDivElement | null>(null);

  const accountAliasById = useMemo(() => {
    const map = new Map<string, string>();
    for (const acc of accounts) {
      map.set(acc.id, acc.alias);
    }
    return map;
  }, [accounts]);

  const filteredLogs = useMemo(() => {
    return logs.filter((entry) => {
      if (accountFilter !== 'all' && entry.accountId !== accountFilter) return false;
      if (levelFilter !== 'all' && entry.level !== levelFilter) return false;
      return true;
    });
  }, [logs, accountFilter, levelFilter]);

  useEffect(() => {
    if (autoScroll && viewportRef.current) {
      viewportRef.current.scrollTop = viewportRef.current.scrollHeight;
    }
  }, [filteredLogs.length, autoScroll]);

  const handleClearLogs = async () => {
    try {
      await sotanoApi.clearLogs();
      toast.info('Consola en vivo limpiada');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Error limpiando consola');
    }
  };

  const handleCopyMarkdown = async () => {
    try {
      const diag = await sotanoApi.getDiagnostics();
      await navigator.clipboard.writeText(diag.markdown);
      setCopiedKey('md');
      toast.success('Reporte Markdown sanitizado copiado al portapapeles');
      window.setTimeout(() => setCopiedKey(null), 1800);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'No se pudo copiar el Markdown');
    }
  };

  const handleCopyTerminal3 = async () => {
    try {
      await navigator.clipboard.writeText(terminal3);
      setCopiedKey('t3');
      toast.success('Reporte Terminal 3 copiado al portapapeles');
      window.setTimeout(() => setCopiedKey(null), 1800);
    } catch {
      toast.error('No se pudo copiar al portapapeles');
    }
  };

  const handleClearDiagnostics = async () => {
    try {
      await sotanoApi.clearDiagnostics();
      toast.info('Incidentes de diagnóstico reiniciados');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Error limpiando diagnóstico');
    }
  };

  return (
    <Tabs defaultValue="logs" className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <TabsList>
          <TabsTrigger value="logs">
            <Activity className="h-3.5 w-3.5" />
            Logs en Vivo
            <span className="ml-1 rounded bg-white/10 px-1.5 py-0.5 font-mono text-[10px] tabular-nums">
              {logs.length}/400
            </span>
          </TabsTrigger>
          <TabsTrigger value="diagnostics">
            <FileWarning className="h-3.5 w-3.5" />
            Diagnóstico
            {incidents.length > 0 && (
              <span className="ml-1 rounded bg-rose-500/20 px-1.5 py-0.5 font-mono text-[10px] tabular-nums text-rose-300">
                {incidents.length}
              </span>
            )}
          </TabsTrigger>
          <TabsTrigger value="terminal3">
            <Terminal className="h-3.5 w-3.5" />
            Terminal 3
          </TabsTrigger>
        </TabsList>
      </div>

      {/* Tab 1: Live Logs */}
      <TabsContent value="logs" className="space-y-3">
        <Card className="flex flex-wrap items-center justify-between gap-3 p-3">
          <div className="flex flex-wrap items-center gap-2">
            <div className="w-44">
              <Select value={accountFilter} onValueChange={setAccountFilter}>
                <SelectTrigger>
                  <SelectValue placeholder="Cuenta" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">Todas las cuentas</SelectItem>
                  {accounts.map((acc) => (
                    <SelectItem key={acc.id} value={acc.id}>
                      {acc.alias}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            <div className="w-36">
              <Select value={levelFilter} onValueChange={setLevelFilter}>
                <SelectTrigger>
                  <SelectValue placeholder="Nivel" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">Todos los niveles</SelectItem>
                  <SelectItem value="info">INFO</SelectItem>
                  <SelectItem value="success">SUCCESS</SelectItem>
                  <SelectItem value="warn">WARN</SelectItem>
                  <SelectItem value="error">ERROR</SelectItem>
                  <SelectItem value="debug">DEBUG</SelectItem>
                </SelectContent>
              </Select>
            </div>
          </div>

          <div className="flex items-center gap-3">
            <label className="flex cursor-pointer items-center gap-2 text-xs text-zinc-400">
              <ArrowDownToLine className="h-3.5 w-3.5" />
              <span>Auto-scroll</span>
              <Switch checked={autoScroll} onCheckedChange={setAutoScroll} />
            </label>

            <Button variant="outline" size="sm" onClick={handleClearLogs}>
              <Trash2 className="h-3.5 w-3.5" />
              Limpiar
            </Button>
          </div>
        </Card>

        <Card className="overflow-hidden bg-[#0B0815]">
          <ScrollArea viewportRef={viewportRef} className="h-[520px] p-3.5">
            {filteredLogs.length === 0 ? (
              <div className="flex h-[480px] items-center justify-center font-mono text-xs text-zinc-500">
                Sin eventos que coincidan con el filtro actual.
              </div>
            ) : (
              <div className="space-y-1 font-mono text-xs tabular-nums">
                {filteredLogs.map((entry) => {
                  const accountLabel = entry.accountId
                    ? accountAliasById.get(entry.accountId) ?? entry.accountId
                    : null;
                  return (
                    <div
                      key={entry.id}
                      className="flex flex-wrap items-baseline gap-x-2 rounded px-2 py-0.5 leading-relaxed hover:bg-white/[0.03]"
                    >
                      <span className="shrink-0 text-zinc-500">
                        {new Date(entry.timestamp).toLocaleTimeString()}
                      </span>
                      <span className={cn('shrink-0 font-semibold uppercase', LEVEL_COLOR[entry.level])}>
                        [{entry.level}]
                      </span>
                      <span className="shrink-0 text-zinc-500">({entry.source})</span>
                      {accountLabel && (
                        <span className="shrink-0 rounded bg-[#231D3A] px-1.5 py-0.2 text-[10px] text-[#00F5D4] ring-1 ring-inset ring-[#00F5D4]/25">
                          {accountLabel}
                        </span>
                      )}
                      <span className="min-w-0 flex-1 break-words text-zinc-200">
                        {entry.message}
                      </span>
                    </div>
                  );
                })}
              </div>
            )}
          </ScrollArea>
        </Card>
      </TabsContent>

      {/* Tab 2: Diagnostics */}
      <TabsContent value="diagnostics" className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-xs text-zinc-400">
            Incidentes deduplicados y sanitizados automáticamente (sin tokens ni cabeceras).
          </p>
          <div className="flex items-center gap-2">
            <Button variant="primary" size="sm" onClick={handleCopyMarkdown}>
              {copiedKey === 'md' ? (
                <Check className="h-3.5 w-3.5" />
              ) : (
                <Copy className="h-3.5 w-3.5" />
              )}
              Copiar Markdown
            </Button>
            <Button variant="outline" size="sm" onClick={handleClearDiagnostics}>
              <Trash2 className="h-3.5 w-3.5" />
              Limpiar
            </Button>
          </div>
        </div>

        {incidents.length === 0 ? (
          <Card className="p-10 text-center text-xs text-zinc-500">
            Sin incidentes registrados. Todos los módulos operan sin anomalías.
          </Card>
        ) : (
          <div className="space-y-2.5">
            {incidents.map((inc) => (
              <Card key={inc.fingerprint} className="p-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge tone={INCIDENT_TONE[inc.kind]}>{inc.kind}</Badge>
                    <span className="font-mono text-xs text-zinc-400">{inc.source}</span>
                    <h4 className="text-xs font-semibold text-zinc-100">{inc.title}</h4>
                  </div>
                  <div className="flex items-center gap-2 font-mono text-[11px] tabular-nums text-zinc-400">
                    <Badge tone="neutral">x{inc.count}</Badge>
                    <span>{new Date(inc.lastSeenAt).toLocaleTimeString()}</span>
                  </div>
                </div>
                <p className="mt-2 break-words font-mono text-xs text-zinc-300">{inc.detail}</p>
              </Card>
            ))}
          </div>
        )}
      </TabsContent>

      {/* Tab 3: Terminal 3 */}
      <TabsContent value="terminal3" className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-xs text-zinc-400">
            Compilador compacto <strong>Terminal 3</strong> listo para copiar y depurar.
          </p>
          <Button variant="primary" size="sm" onClick={handleCopyTerminal3}>
            {copiedKey === 't3' ? (
              <Check className="h-3.5 w-3.5" />
            ) : (
              <Copy className="h-3.5 w-3.5" />
            )}
            Copiar Terminal 3
          </Button>
        </div>

        <Card className="overflow-hidden bg-[#0B0815]">
          <ScrollArea className="h-[480px] p-4">
            <pre className="whitespace-pre-wrap break-words font-mono text-xs leading-relaxed tabular-nums text-[#00F5D4]">
              {terminal3}
            </pre>
          </ScrollArea>
        </Card>
      </TabsContent>
    </Tabs>
  );
}
