import { useCallback, useEffect, useState } from 'react';
import {
  Activity,
  CheckCircle2,
  ClipboardCopy,
  Download,
  FileJson,
  FileText,
  RefreshCw,
  Shield,
  ShieldCheck,
  Terminal,
  UserCog,
  Users,
  XCircle,
} from 'lucide-react';
import { toast } from 'sonner';
import { sotanoApi } from '../api';
import { Badge } from '../components/ui/badge';
import { Button } from '../components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '../components/ui/card';
import type { AdminOverviewResponse, UserRole } from '../types';

function formatTs(ts: number | string | null | undefined): string {
  if (!ts) return '—';
  const date = typeof ts === 'number' ? new Date(ts) : new Date(ts);
  if (Number.isNaN(date.getTime())) return '—';
  return date.toLocaleString([], {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

function downloadBlob(content: string, filename: string, mime: string): void {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

export function AdminPage({ currentUserId }: { currentUserId?: string }) {
  const [overview, setOverview] = useState<AdminOverviewResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [exporting, setExporting] = useState(false);
  const [updatingRoleUserId, setUpdatingRoleUserId] = useState<string | null>(null);

  const loadOverview = useCallback(async () => {
    setLoading(true);
    try {
      const data = await sotanoApi.getAdminOverview();
      setOverview(data);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Error cargando panel de administrador');
    } finally {
      setLoading(false);
    }
  }, []);

  const handleToggleUserRole = async (userId: string, username: string, currentRole: UserRole) => {
    const nextRole: UserRole = currentRole === 'admin' ? 'user' : 'admin';
    setUpdatingRoleUserId(userId);
    try {
      await sotanoApi.updateAdminUserRole(userId, nextRole);
      toast.success(`Rol de "${username}" actualizado a ${nextRole.toUpperCase()}`);
      await loadOverview();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Error actualizando rol del usuario');
    } finally {
      setUpdatingRoleUserId(null);
    }
  };

  useEffect(() => {
    void loadOverview();
    const interval = window.setInterval(() => {
      void loadOverview();
    }, 10_000);
    return () => window.clearInterval(interval);
  }, [loadOverview]);

  const handleExportReport = async (format: 'json' | 'markdown' | 'copy-md') => {
    setExporting(true);
    try {
      const report = await sotanoApi.getAdminReport();
      const stamp = report.generatedAt.replace(/[:.]/g, '-').slice(0, 19);
      if (format === 'json') {
        downloadBlob(
          `${JSON.stringify(report.json, null, 2)}\n`,
          `farmea-admin-report-${stamp}.json`,
          'application/json',
        );
        toast.success('Reporte JSON de Farmea descargado');
      } else if (format === 'markdown') {
        downloadBlob(report.markdown, `farmea-admin-report-${stamp}.md`, 'text/markdown');
        toast.success('Reporte Markdown de Farmea descargado');
      } else {
        await navigator.clipboard.writeText(report.markdown);
        toast.success('Reporte Markdown de Farmea copiado al portapapeles');
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Error exportando reporte');
    } finally {
      setExporting(false);
    }
  };

  return (
    <div className="space-y-5">
      {/* Header & Export Toolbar */}
      <Card className="flex flex-col gap-3 p-4 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h2 className="flex items-center gap-2 text-sm font-semibold text-[#F4F0FF]">
            <Shield className="h-4 w-4 text-[#FF477E]" />
            Panel de Administrador — Farmea
          </h2>
          <p className="mt-0.5 text-xs text-[#A699C9]">
            Supervisión global de usuarios, estados del Gateway, intervalos exactos y métricas de
            ejecución (sin exponer tokens).
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Button
            variant="outline"
            size="sm"
            disabled={loading}
            onClick={() => void loadOverview()}
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
            Actualizar
          </Button>
          <Button
            variant="secondary"
            size="sm"
            disabled={exporting}
            onClick={() => void handleExportReport('copy-md')}
          >
            <ClipboardCopy className="h-3.5 w-3.5" />
            Copiar Markdown
          </Button>
          <Button
            variant="outline"
            size="sm"
            disabled={exporting}
            onClick={() => void handleExportReport('markdown')}
          >
            <FileText className="h-3.5 w-3.5" />
            Descargar .md
          </Button>
          <Button
            variant="primary"
            size="sm"
            disabled={exporting}
            onClick={() => void handleExportReport('json')}
          >
            <FileJson className="h-3.5 w-3.5" />
            <Download className="h-3 w-3" />
            Descargar JSON
          </Button>
        </div>
      </Card>

      {/* KPI Metrics */}
      {overview && (
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <Card className="p-4">
            <p className="text-[11px] font-medium uppercase tracking-wider text-zinc-400">
              Usuarios / Cuentas Discord
            </p>
            <p className="mt-1.5 font-mono text-2xl font-bold tabular-nums text-zinc-100">
              {overview.metrics.totalUsers}{' '}
              <span className="text-sm font-normal text-zinc-400">
                ({overview.metrics.activeDiscordAccounts}/{overview.metrics.totalDiscordAccounts}{' '}
                activas)
              </span>
            </p>
          </Card>

          <Card className="p-4">
            <p className="text-[11px] font-medium uppercase tracking-wider text-zinc-400">
              Ejecuciones Exitosas
            </p>
            <p className="mt-1.5 flex items-center gap-2 font-mono text-2xl font-bold tabular-nums text-emerald-300">
              <CheckCircle2 className="h-5 w-5 text-emerald-400" />
              {overview.metrics.totalSuccess}
            </p>
          </Card>

          <Card className="p-4">
            <p className="text-[11px] font-medium uppercase tracking-wider text-zinc-400">
              Fallos / Incidentes T3
            </p>
            <p className="mt-1.5 flex items-center gap-2 font-mono text-2xl font-bold tabular-nums text-rose-300">
              <XCircle className="h-5 w-5 text-rose-400" />
              {overview.metrics.totalFailures}{' '}
              <span className="text-sm font-normal text-zinc-400">
                / {overview.metrics.diagnosticIncidents} T3
              </span>
            </p>
          </Card>

          <Card className="p-4">
            <p className="text-[11px] font-medium uppercase tracking-wider text-zinc-400">
              Botones Confirmados (HTTP 204)
            </p>
            <p className="mt-1.5 flex items-center gap-2 font-mono text-2xl font-bold tabular-nums text-[#00F5D4]">
              <Activity className="h-5 w-5 text-[#00F5D4]" />
              {overview.metrics.totalButtonsConfirmed}
            </p>
          </Card>
        </div>
      )}

      {/* Users & Gateway Summary */}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-sm">
            <Users className="h-4 w-4 text-indigo-400" />
            Resumen de usuarios y cuentas
          </CardTitle>
          <CardDescription>
            Usuarios registrados, cuentas de Discord activas, estado del Gateway y última actividad.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead>
                <tr className="border-b border-white/10 text-[11px] uppercase tracking-wider text-zinc-400">
                  <th className="py-2 pr-4">Usuario</th>
                  <th className="py-2 pr-4">Rol</th>
                  <th className="py-2 pr-4">Cuentas Discord</th>
                  <th className="py-2 pr-4">Estado del Gateway</th>
                  <th className="py-2 pr-4">Última actividad</th>
                  <th className="py-2 text-right">Permisos</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-white/5">
                {(overview?.users ?? []).map((u) => {
                  const isSelf = Boolean(currentUserId && u.id === currentUserId);
                  return (
                    <tr key={u.id} className="hover:bg-white/[0.02]">
                      <td className="py-2.5 pr-4 font-medium text-[#F4F0FF]">
                        <span className="inline-flex items-center gap-1.5">
                          {u.username}
                          {isSelf && (
                            <span className="rounded bg-[#00F5D4]/15 px-1.5 py-0.5 font-mono text-[9px] text-[#00F5D4]">
                              TÚ
                            </span>
                          )}
                        </span>
                        {u.email && (
                          <span className="block text-[10px] text-[#A699C9]/75">{u.email}</span>
                        )}
                      </td>
                      <td className="py-2.5 pr-4">
                        <Badge tone={u.role === 'admin' ? 'accent' : 'neutral'}>{u.role}</Badge>
                      </td>
                      <td className="py-2.5 pr-4 font-mono tabular-nums text-[#D6CCF2]">
                        {u.activeDiscordAccounts} / {u.totalDiscordAccounts}
                      </td>
                      <td className="py-2.5 pr-4">
                        {u.gatewayStates.length === 0 ? (
                          <span className="text-[#8778B0]">Sin cuentas</span>
                        ) : (
                          <div className="flex flex-wrap gap-1">
                            {u.gatewayStates.map((gw) => (
                              <Badge
                                key={gw.accountId}
                                tone={
                                  gw.pausedByCaptcha
                                    ? 'danger'
                                    : gw.connectionState === 'CONNECTED'
                                      ? 'success'
                                      : gw.connectionState === 'CONNECTING'
                                        ? 'warning'
                                        : 'neutral'
                                }
                                className="font-mono text-[10px]"
                              >
                                {gw.alias}: {gw.pausedByCaptcha ? 'CAPTCHA' : gw.connectionState}
                              </Badge>
                            ))}
                          </div>
                        )}
                      </td>
                      <td className="py-2.5 pr-4 font-mono text-[11px] tabular-nums text-[#A699C9]">
                        {formatTs(u.lastActivityAt)}
                      </td>
                      <td className="py-2.5 text-right">
                        <Button
                          variant={u.role === 'admin' ? 'outline' : 'secondary'}
                          size="sm"
                          disabled={
                            updatingRoleUserId === u.id || (isSelf && u.role === 'admin')
                          }
                          title={
                            isSelf && u.role === 'admin'
                              ? 'No puedes quitarte tus propios permisos de administrador'
                              : u.role === 'admin'
                                ? 'Cambiar rol a usuario normal'
                                : 'Promover a administrador'
                          }
                          onClick={() => void handleToggleUserRole(u.id, u.username, u.role)}
                        >
                          {u.role === 'admin' ? (
                            <ShieldCheck className="h-3.5 w-3.5 text-[#FF477E]" />
                          ) : (
                            <UserCog className="h-3.5 w-3.5 text-[#00F5D4]" />
                          )}
                          <span>{u.role === 'admin' ? 'Pasar a User' : 'Hacer Admin'}</span>
                        </Button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </CardContent>
      </Card>

      {/* Command Audit Table */}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-sm">
            <Activity className="h-4 w-4 text-emerald-400" />
            Estado y auditoría de comandos
          </CardTitle>
          <CardDescription>
            Intervalos configurados, última ejecución (`lastExecutedAt`), próxima ejecución
            (`nextRunAt`), éxitos/fallos y botones confirmados.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead>
                <tr className="border-b border-white/10 text-[11px] uppercase tracking-wider text-zinc-400">
                  <th className="py-2 pr-3">Cuenta</th>
                  <th className="py-2 pr-3">Comando</th>
                  <th className="py-2 pr-3">Bot</th>
                  <th className="py-2 pr-3">Intervalo</th>
                  <th className="py-2 pr-3">Última ejecución</th>
                  <th className="py-2 pr-3">Próxima ejecución</th>
                  <th className="py-2 pr-3">Éxitos / Fallos</th>
                  <th className="py-2">Botones OK</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-white/5">
                {(overview?.commandAudit ?? []).length === 0 ? (
                  <tr>
                    <td colSpan={8} className="py-6 text-center text-zinc-500">
                      No hay comandos activos ni ejecuciones registradas todavía.
                    </td>
                  </tr>
                ) : (
                  (overview?.commandAudit ?? []).map((row) => (
                    <tr
                      key={`${row.accountId}:${row.commandId}`}
                      className="hover:bg-white/[0.02]"
                    >
                      <td className="py-2.5 pr-3 font-medium text-zinc-200">{row.accountAlias}</td>
                      <td className="py-2.5 pr-3">
                        <code className="rounded bg-[#120E21] px-1.5 py-0.5 font-mono text-[11px] text-[#00F5D4]">
                          {row.commandText}
                        </code>
                        <span className="ml-1.5 text-[11px] text-zinc-400">{row.commandName}</span>
                      </td>
                      <td className="py-2.5 pr-3">
                        <Badge tone={row.botTarget === 'Sotano' ? 'success' : 'accent'}>
                          {row.botTarget}
                        </Badge>
                      </td>
                      <td className="py-2.5 pr-3 font-mono tabular-nums text-zinc-300">
                        {row.intervalSec}s
                      </td>
                      <td className="py-2.5 pr-3 font-mono text-[11px] tabular-nums text-zinc-400">
                        {formatTs(row.lastExecutedAt)}
                      </td>
                      <td className="py-2.5 pr-3 font-mono text-[11px] tabular-nums text-emerald-300">
                        {formatTs(row.nextRunAt)}
                      </td>
                      <td className="py-2.5 pr-3 font-mono tabular-nums">
                        <span className="text-emerald-300">{row.successCount}</span>
                        <span className="text-zinc-500"> / </span>
                        <span className={row.failureCount > 0 ? 'text-rose-400' : 'text-zinc-400'}>
                          {row.failureCount}
                        </span>
                      </td>
                      <td className="py-2.5 font-mono tabular-nums text-indigo-300">
                        {row.buttonsConfirmedCount}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </CardContent>
      </Card>
      {/* Recent Global Activity */}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-sm text-[#F4F0FF]">
            <Terminal className="h-4 w-4 text-[#00F5D4]" />
            Actividad reciente global
          </CardTitle>
          <CardDescription>
            Últimos eventos del motor, sesiones y acciones administrativas (sin exponer credenciales).
          </CardDescription>
        </CardHeader>
        <CardContent>
          {(overview?.recentActivity ?? []).length === 0 ? (
            <p className="py-4 text-center text-xs text-[#8778B0]">
              Sin actividad reciente registrada en el servidor.
            </p>
          ) : (
            <div className="max-h-56 space-y-1.5 overflow-y-auto pr-1 font-mono text-[11px]">
              {(overview?.recentActivity ?? []).slice().reverse().map((item) => (
                <div
                  key={item.id}
                  className="flex items-start justify-between gap-3 rounded-lg border border-white/5 bg-[#0F0C1B]/80 px-2.5 py-1.5"
                >
                  <div className="min-w-0 flex-1">
                    <span className="mr-2 rounded bg-[#1A162B] px-1.5 py-0.5 text-[10px] text-[#00F5D4]">
                      {item.source}
                    </span>
                    <span className="text-[#F4F0FF]/90">{item.message}</span>
                  </div>
                  <span className="shrink-0 text-[10px] tabular-nums text-[#8778B0]">
                    {formatTs(item.timestamp)}
                  </span>
                </div>
              ))}
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
