import { useEffect, useMemo, useState } from 'react';
import {
  Bot,
  Clock,
  Coins,
  Cpu,
  Dices,
  Edit3,
  HeartPulse,
  Link2,
  Play,
  Plus,
  RotateCcw,
  Save,
  ShoppingBag,
  Sparkles,
  Trash2,
  Trees,
  Users,
  Wrench,
} from 'lucide-react';
import { toast } from 'sonner';
import { sotanoApi } from '../api';
import { CasinoSection } from '../components/CasinoSection';
import { SotanoEconomySection } from '../components/SotanoEconomySection';
import { SotanoExtraSection } from '../components/SotanoExtraSection';
import { Badge } from '../components/ui/badge';
import { Button } from '../components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '../components/ui/card';
import { Input } from '../components/ui/input';
import { Label } from '../components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '../components/ui/select';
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
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../components/ui/tabs';
import type {
  AppState,
  AutoRepairConfig,
  BotCommand,
  ExtraLifeConfig,
  GolemConfig,
  PublicAccount,
  ScheduleSnapshot,
} from '../types';

const CASINO_IDS = new Set(['spaceman', 'blackjack', 'football', 'ruleta']);
const ECONOMY_IDS = new Set([
  'sotano-work',
  'sotano-daily',
  'sotano-cofre',
  'sotano-dep',
  'sotano-bal',
]);
const SOTANO_EXTRA_IDS = new Set([
  'sotano-shop',
  'sotano-buy',
  'sotano-juego-solo',
  'sotano-juego-toggle',
  'sotano-carrera',
  'sotano-carrera-premio',
  'sotano-puertas',
  'sotano-supervivencia',
]);

const NEKOTINA_COMMAND_BADGES: Record<string, string> = {
  'neko-buff-check': 'Potenciadores',
  'neko-use-scroll': 'Haste · 30m',
  'neko-use-gusanito': 'Bait · 1h',
  'neko-use-linterna': 'Light · 1h',
  'neko-use-vida': 'Vida Extra',
  'neko-chop': 'Tala',
};

function parseChopSelectValue(commandText: string): string {
  const m = commandText.trim().match(/^!chop\s+([123])\b/i);
  if (m?.[1]) return m[1];
  if (commandText.trim().toLowerCase() === '!chop') return 'menu';
  return '1';
}

function chopValueToCommandText(value: string): string {
  if (value === 'menu') return '!chop';
  return `!chop ${value}`;
}

interface CommandsPageProps {
  state: AppState | null;
  accounts: PublicAccount[];
  nextRunTimestamps: ScheduleSnapshot;
  selectedAccountId: string | null;
  onSelectAccountId: (id: string | null) => void;
}

type EditorMode = 'global' | 'override' | 'custom';

interface CommandEditorDraft {
  mode: EditorMode;
  isNew: boolean;
  accountId?: string;
  id: string;
  name: string;
  commandText: string;
  enabled: boolean;
  hours: number;
  minutes: number;
  seconds: number;
  channelId: string;
  autoConfirmButton: boolean;
  buttonKeywordsText: string;
  buttonCustomIdsText: string;
  chainAfterId: string;
  chainDelayMinSec: number;
  chainDelayMaxSec: number;
}

function splitSeconds(totalSec: number): { hours: number; minutes: number; seconds: number } {
  const safe = Math.max(0, Math.floor(totalSec));
  return {
    hours: Math.floor(safe / 3600),
    minutes: Math.floor((safe % 3600) / 60),
    seconds: safe % 60,
  };
}

function formatDuration(totalSec: number): string {
  const { hours, minutes, seconds } = splitSeconds(totalSec);
  const parts: string[] = [];
  if (hours > 0) parts.push(`${hours}h`);
  if (minutes > 0 || hours > 0) parts.push(`${minutes}m`);
  parts.push(`${seconds}s`);
  return parts.join(' ');
}

function formatCountdown(targetMs: number | undefined, nowMs: number): string {
  if (!targetMs) return '--:--';
  const diffSec = Math.max(0, Math.ceil((targetMs - nowMs) / 1000));
  const h = Math.floor(diffSec / 3600);
  const m = Math.floor((diffSec % 3600) / 60);
  const s = diffSec % 60;
  if (h > 0) {
    return `${h.toString().padStart(2, '0')}:${m.toString().padStart(2, '0')}:${s
      .toString()
      .padStart(2, '0')}`;
  }
  return `${m.toString().padStart(2, '0')}:${s.toString().padStart(2, '0')}`;
}

function parseCsvList(raw: string): string[] {
  return raw
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

export function CommandsPage({
  state,
  accounts,
  nextRunTimestamps,
  selectedAccountId,
  onSelectAccountId,
}: CommandsPageProps) {
  const [scope, setScope] = useState<'global' | 'account'>(selectedAccountId ? 'account' : 'global');
  const [categoryTab, setCategoryTab] = useState<string>('nekotina');
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [editor, setEditor] = useState<CommandEditorDraft | null>(null);
  const [savingEditor, setSavingEditor] = useState(false);
  const [defaultCommands, setDefaultCommands] = useState<BotCommand[]>([]);

  const [golemDraft, setGolemDraft] = useState<GolemConfig | null>(null);
  const [repairDraft, setRepairDraft] = useState<AutoRepairConfig | null>(null);
  const [extraLifeDraft, setExtraLifeDraft] = useState<ExtraLifeConfig | null>(null);
  const [savingFeature, setSavingFeature] = useState(false);
  const [runningCommandId, setRunningCommandId] = useState<string | null>(null);

  useEffect(() => {
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    if (selectedAccountId) setScope('account');
  }, [selectedAccountId]);

  useEffect(() => {
    if (state) {
      setGolemDraft(state.golem);
      setRepairDraft(state.autoRepair);
      setExtraLifeDraft(state.extraLife);
    }
  }, [state]);

  useEffect(() => {
    void sotanoApi
      .getDefaultCommands()
      .then((res) => setDefaultCommands(res.commands))
      .catch(() => undefined);
  }, []);

  const activeAccount = useMemo(() => {
    if (accounts.length === 0) return null;
    return accounts.find((a) => a.id === selectedAccountId) ?? accounts[0] ?? null;
  }, [accounts, selectedAccountId]);

  const allCommands = state?.commands ?? [];
  const nekotinaCommands = useMemo(
    () =>
      allCommands.filter(
        (c) => !CASINO_IDS.has(c.id) && !ECONOMY_IDS.has(c.id) && !SOTANO_EXTRA_IDS.has(c.id),
      ),
    [allCommands],
  );

  const getNearestCountdown = (commandId: string, accountId?: string): number | undefined => {
    if (accountId) return nextRunTimestamps[accountId]?.[commandId];
    let earliest: number | undefined;
    for (const byCmd of Object.values(nextRunTimestamps)) {
      const ts = byCmd[commandId];
      if (ts !== undefined && (earliest === undefined || ts < earliest)) earliest = ts;
    }
    return earliest;
  };

  const openGlobalEditor = (cmd: BotCommand, isNew = false) => {
    const hms = splitSeconds(cmd.intervalSec);
    setEditor({
      mode: 'global',
      isNew,
      id: cmd.id,
      name: cmd.name,
      commandText: cmd.commandText,
      enabled: cmd.enabled,
      ...hms,
      channelId: '',
      autoConfirmButton: cmd.autoConfirmButton,
      buttonKeywordsText: cmd.buttonKeywords.join(', '),
      buttonCustomIdsText: cmd.buttonCustomIds.join(', '),
      chainAfterId: cmd.chainAfterId ?? '',
      chainDelayMinSec: cmd.chainDelayMinSec,
      chainDelayMaxSec: cmd.chainDelayMaxSec,
    });
  };

  const openOverrideEditor = (account: PublicAccount, baseCmd: BotCommand) => {
    const ov = account.commandOverrides[baseCmd.id];
    const hms = splitSeconds(ov?.intervalSec ?? baseCmd.intervalSec);
    setEditor({
      mode: 'override',
      isNew: false,
      accountId: account.id,
      id: baseCmd.id,
      name: baseCmd.name,
      commandText: ov?.commandText ?? baseCmd.commandText,
      enabled: ov?.enabled ?? baseCmd.enabled,
      ...hms,
      channelId: ov?.channelId ?? '',
      autoConfirmButton: baseCmd.autoConfirmButton,
      buttonKeywordsText: baseCmd.buttonKeywords.join(', '),
      buttonCustomIdsText: baseCmd.buttonCustomIds.join(', '),
      chainAfterId: baseCmd.chainAfterId ?? '',
      chainDelayMinSec: baseCmd.chainDelayMinSec,
      chainDelayMaxSec: baseCmd.chainDelayMaxSec,
    });
  };

  const openCustomAccountCmdEditor = (account: PublicAccount, cmd?: BotCommand) => {
    const base: BotCommand = cmd ?? {
      id: `custom-${Date.now().toString(36)}`,
      name: 'Comando exclusivo',
      commandText: '!custom',
      intervalSec: 120,
      enabled: true,
      autoConfirmButton: false,
      buttonKeywords: [],
      buttonCustomIds: [],
      chainAfterId: null,
      chainDelayMinSec: 0,
      chainDelayMaxSec: 0,
    };
    const hms = splitSeconds(base.intervalSec);
    setEditor({
      mode: 'custom',
      isNew: !cmd,
      accountId: account.id,
      id: base.id,
      name: base.name,
      commandText: base.commandText,
      enabled: base.enabled,
      ...hms,
      channelId: '',
      autoConfirmButton: base.autoConfirmButton,
      buttonKeywordsText: base.buttonKeywords.join(', '),
      buttonCustomIdsText: base.buttonCustomIds.join(', '),
      chainAfterId: base.chainAfterId ?? '',
      chainDelayMinSec: base.chainDelayMinSec,
      chainDelayMaxSec: base.chainDelayMaxSec,
    });
  };

  const editorTotalSec = editor
    ? Math.max(0, editor.hours * 3600 + editor.minutes * 60 + editor.seconds)
    : 0;

  const editorValidationErrors = useMemo(() => {
    if (!editor) return [];
    const errors: string[] = [];
    if (!editor.name.trim()) errors.push('El nombre es obligatorio.');
    if (!editor.commandText.trim()) errors.push('El texto del comando es obligatorio.');
    if (editorTotalSec <= 0) errors.push('El intervalo debe ser mayor a 0 segundos.');
    if (editor.mode !== 'override' && editor.chainDelayMaxSec < editor.chainDelayMinSec) {
      errors.push('El retardo máximo de encadenado debe ser >= al mínimo.');
    }
    return errors;
  }, [editor, editorTotalSec]);

  const adjustEditorSeconds = (delta: number) => {
    if (!editor) return;
    const hms = splitSeconds(Math.max(1, editorTotalSec + delta));
    setEditor({ ...editor, ...hms });
  };

  const handleRestoreDefaults = async () => {
    if (!editor) return;
    if (editor.mode === 'override' && editor.accountId) {
      try {
        await sotanoApi.deleteAccountOverride(editor.accountId, editor.id);
        toast.info(`Override de "${editor.name}" restaurado a global`);
        setEditor(null);
      } catch (err) {
        toast.error(err instanceof Error ? err.message : 'Error restaurando override');
      }
      return;
    }

    const found = defaultCommands.find((c) => c.id === editor.id);
    if (found) {
      const hms = splitSeconds(found.intervalSec);
      setEditor({
        ...editor,
        name: found.name,
        commandText: found.commandText,
        enabled: found.enabled,
        ...hms,
        autoConfirmButton: found.autoConfirmButton,
        buttonKeywordsText: found.buttonKeywords.join(', '),
        buttonCustomIdsText: found.buttonCustomIds.join(', '),
        chainAfterId: found.chainAfterId ?? '',
        chainDelayMinSec: found.chainDelayMinSec,
        chainDelayMaxSec: found.chainDelayMaxSec,
      });
      toast.info(`Valores por defecto restaurados para "${found.name}"`);
    } else {
      setEditor({
        ...editor,
        hours: 0,
        minutes: 1,
        seconds: 0,
        autoConfirmButton: false,
        buttonKeywordsText: '',
        buttonCustomIdsText: '',
        chainAfterId: '',
        chainDelayMinSec: 0,
        chainDelayMaxSec: 0,
      });
      toast.info('Valores genéricos por defecto aplicados');
    }
  };

  const handleSaveEditor = async () => {
    if (!editor || editorValidationErrors.length > 0) return;
    setSavingEditor(true);
    try {
      if (editor.mode === 'override' && editor.accountId) {
        await sotanoApi.setAccountOverride(editor.accountId, editor.id, {
          enabled: editor.enabled,
          commandText: editor.commandText.trim(),
          intervalSec: editorTotalSec,
          channelId: editor.channelId.trim() || undefined,
        });
        toast.success(`Override guardado para "${editor.name}" (${editorTotalSec}s)`);
      } else {
        const payload: BotCommand = {
          id: editor.id.trim(),
          name: editor.name.trim(),
          commandText: editor.commandText.trim(),
          intervalSec: editorTotalSec,
          enabled: editor.enabled,
          autoConfirmButton: editor.autoConfirmButton,
          buttonKeywords: parseCsvList(editor.buttonKeywordsText),
          buttonCustomIds: parseCsvList(editor.buttonCustomIdsText),
          chainAfterId: editor.chainAfterId.trim() || null,
          chainDelayMinSec: Math.max(0, Number(editor.chainDelayMinSec) || 0),
          chainDelayMaxSec: Math.max(0, Number(editor.chainDelayMaxSec) || 0),
        };
        if (editor.mode === 'custom' && editor.accountId) {
          await sotanoApi.upsertAccountCustomCommand(editor.accountId, payload);
          toast.success(`Comando exclusivo "${payload.name}" guardado`);
        } else if (editor.isNew) {
          await sotanoApi.createGlobalCommand(payload);
          toast.success(`Comando "${payload.name}" creado`);
        } else {
          await sotanoApi.updateGlobalCommand(payload.id, payload);
          toast.success(`Comando "${payload.name}" actualizado (${editorTotalSec}s)`);
        }
      }
      setEditor(null);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Error guardando comando');
    } finally {
      setSavingEditor(false);
    }
  };

  const handleQuickToggleGlobal = async (cmd: BotCommand) => {
    try {
      await sotanoApi.updateGlobalCommand(cmd.id, { ...cmd, enabled: !cmd.enabled });
      toast.info(`${cmd.name} ${!cmd.enabled ? 'activado' : 'desactivado'}`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Error actualizando comando');
    }
  };

  const handleQuickToggleOverride = async (account: PublicAccount, baseCmd: BotCommand) => {
    const existing = account.commandOverrides[baseCmd.id];
    const currentEnabled = existing?.enabled ?? baseCmd.enabled;
    try {
      await sotanoApi.setAccountOverride(account.id, baseCmd.id, {
        ...existing,
        enabled: !currentEnabled,
      });
      toast.info(`Override de ${baseCmd.name} ${!currentEnabled ? 'activado' : 'desactivado'}`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Error actualizando override');
    }
  };

  const handleChangeChopForest = async (cmd: BotCommand, forestChoice: string) => {
    const nextCommandText = chopValueToCommandText(forestChoice);
    try {
      if (scope === 'account' && activeAccount) {
        const existing = activeAccount.commandOverrides[cmd.id];
        await sotanoApi.setAccountOverride(activeAccount.id, cmd.id, {
          ...existing,
          commandText: nextCommandText,
        });
        toast.success(`Bosque de ${cmd.name} actualizado (${nextCommandText})`);
      } else {
        await sotanoApi.updateGlobalCommand(cmd.id, {
          ...cmd,
          commandText: nextCommandText,
        });
        toast.success(`Bosque de ${cmd.name} actualizado (${nextCommandText})`);
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Error cambiando bosque de !chop');
    }
  };

  const handleRunNekotinaCommandNow = async (cmd: BotCommand, effectiveText: string) => {
    const targetAccount = activeAccount;
    if (!targetAccount) {
      toast.error('Crea al menos una cuenta en Inicio para ejecutar comandos manualmente');
      return;
    }
    setRunningCommandId(cmd.id);
    try {
      const res = await sotanoApi.runAccountCommandNow(targetAccount.id, cmd.id, effectiveText);
      toast.success(
        res.result.message || `${cmd.name} ejecutado en ${targetAccount.alias} (${effectiveText})`,
      );
    } catch (err) {
      toast.error(err instanceof Error ? err.message : `Error ejecutando ${cmd.name}`);
    } finally {
      setRunningCommandId(null);
    }
  };

  const handleSaveFeature = async (kind: 'golem' | 'repair' | 'extralife') => {
    setSavingFeature(true);
    try {
      if (kind === 'golem' && golemDraft) {
        await sotanoApi.updateGolemConfig(golemDraft);
        toast.success('Configuración de Gólems guardada');
      } else if (kind === 'repair' && repairDraft) {
        await sotanoApi.updateAutoRepairConfig(repairDraft);
        toast.success('Configuración de Auto-Reparación guardada');
      } else if (kind === 'extralife' && extraLifeDraft) {
        await sotanoApi.updateExtraLifeConfig(extraLifeDraft);
        toast.success('Configuración de Auto-Vida Extra guardada');
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Error guardando configuración');
    } finally {
      setSavingFeature(false);
    }
  };

  return (
    <div className="space-y-5">
      {/* Scope Bar: Global vs Per-Account Customization */}
      <Card className="flex flex-col gap-3 p-3.5 sm:flex-row sm:items-center sm:justify-between">
        <Tabs value={scope} onValueChange={(v) => setScope(v as 'global' | 'account')}>
          <TabsList>
            <TabsTrigger value="global">
              <Cpu className="h-3.5 w-3.5" />
              Comandos Globales
            </TabsTrigger>
            <TabsTrigger value="account">
              <Users className="h-3.5 w-3.5" />
              Personalización por Cuenta
            </TabsTrigger>
          </TabsList>
        </Tabs>

        <div className="flex flex-wrap items-center gap-2">
          {scope === 'account' && (
            <div className="w-52">
              <Select
                value={activeAccount?.id ?? ''}
                onValueChange={(v) => onSelectAccountId(v || null)}
                disabled={accounts.length === 0}
              >
                <SelectTrigger>
                  <SelectValue placeholder="Selecciona cuenta" />
                </SelectTrigger>
                <SelectContent>
                  {accounts.map((acc) => (
                    <SelectItem key={acc.id} value={acc.id}>
                      {acc.alias} ({acc.id})
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          )}

          {scope === 'global' ? (
            <Button
              variant="primary"
              size="md"
              onClick={() =>
                openGlobalEditor(
                  {
                    id: `cmd-${Date.now().toString(36)}`,
                    name: 'Nuevo comando',
                    commandText: '!comando',
                    intervalSec: 60,
                    enabled: true,
                    autoConfirmButton: false,
                    buttonKeywords: [],
                    buttonCustomIds: [],
                    chainAfterId: null,
                    chainDelayMinSec: 0,
                    chainDelayMaxSec: 0,
                  },
                  true,
                )
              }
            >
              <Plus className="h-3.5 w-3.5" />
              Nuevo comando
            </Button>
          ) : (
            activeAccount && (
              <Button
                variant="primary"
                size="md"
                onClick={() => openCustomAccountCmdEditor(activeAccount)}
              >
                <Plus className="h-3.5 w-3.5" />
                Comando exclusivo
              </Button>
            )
          )}
        </div>
      </Card>

      {/* Main Category Tabs */}
      <Tabs value={categoryTab} onValueChange={setCategoryTab} className="space-y-4">
        <TabsList className="flex flex-wrap">
          <TabsTrigger value="nekotina">
            <Sparkles className="h-3.5 w-3.5 text-indigo-400" />
            Nekotina ({nekotinaCommands.length})
          </TabsTrigger>
          <TabsTrigger value="casino">
            <Dices className="h-3.5 w-3.5 text-indigo-400" />
            Casino — EL SÓTANO
          </TabsTrigger>
          <TabsTrigger value="economy">
            <Coins className="h-3.5 w-3.5 text-emerald-400" />
            Economía — EL SÓTANO
          </TabsTrigger>
          <TabsTrigger value="sotano-extra">
            <ShoppingBag className="h-3.5 w-3.5 text-indigo-400" />
            Tienda / Admin / Eventos
          </TabsTrigger>
          <TabsTrigger value="automation">
            <Wrench className="h-3.5 w-3.5 text-amber-400" />
            Gólems / Reparación / Vida Extra
          </TabsTrigger>
        </TabsList>

        {/* Tab 1: Nekotina & Custom Commands */}
        <TabsContent value="nekotina" className="space-y-5">
          {scope === 'account' && !activeAccount ? (
            <Card className="border-dashed p-8 text-center text-xs text-zinc-500">
              Crea una cuenta en la vista de Inicio para configurar overrides y comandos exclusivos.
            </Card>
          ) : (
            <>
              <div className="grid gap-3.5 sm:grid-cols-2 lg:grid-cols-3">
                {nekotinaCommands.map((cmd) => {
                  const override =
                    scope === 'account' && activeAccount
                      ? activeAccount.commandOverrides[cmd.id]
                      : undefined;
                  const effectiveEnabled = override?.enabled ?? cmd.enabled;
                  const effectiveText = override?.commandText ?? cmd.commandText;
                  const effectiveInterval = override?.intervalSec ?? cmd.intervalSec;
                  const nextTs = getNearestCountdown(
                    cmd.id,
                    scope === 'account' ? activeAccount?.id : undefined,
                  );

                  return (
                    <Card
                      key={cmd.id}
                      className={`flex flex-col justify-between p-4 transition-colors ${
                        effectiveEnabled ? 'hover:border-white/20' : 'opacity-70'
                      }`}
                    >
                      <div>
                        <div className="flex items-start justify-between gap-2">
                          <div className="min-w-0">
                            <div className="flex items-center gap-1.5">
                              <h4 className="truncate text-sm font-semibold text-zinc-100">
                                {cmd.name}
                              </h4>
                              {override && <Badge tone="accent">Override</Badge>}
                            </div>
                            <code className="mt-1 inline-block rounded bg-[#18181B] px-1.5 py-0.5 font-mono text-[11px] text-indigo-300">
                              {effectiveText}
                            </code>
                          </div>

                          <Switch
                            checked={effectiveEnabled}
                            onCheckedChange={() =>
                              scope === 'account' && activeAccount
                                ? void handleQuickToggleOverride(activeAccount, cmd)
                                : void handleQuickToggleGlobal(cmd)
                            }
                          />
                        </div>

                        <div className="mt-3.5 flex items-center justify-between rounded-lg border border-white/5 bg-[#18181B] px-3 py-2 font-mono text-xs tabular-nums">
                          <span className="flex items-center gap-1.5 text-zinc-300">
                            <Clock className="h-3.5 w-3.5 text-zinc-500" />
                            {formatDuration(effectiveInterval)}
                          </span>
                          <span className={nextTs ? 'font-semibold text-emerald-300' : 'text-zinc-500'}>
                            {formatCountdown(nextTs, nowMs)}
                          </span>
                        </div>

                        <div className="mt-2.5 flex flex-wrap gap-1.5">
                          {NEKOTINA_COMMAND_BADGES[cmd.id] && (
                            <Badge tone="neutral" className="font-mono text-[10px]">
                              {NEKOTINA_COMMAND_BADGES[cmd.id]}
                            </Badge>
                          )}
                          {cmd.chainAfterId && (
                            <Badge tone="neutral" className="font-mono text-[10px]">
                              <Link2 className="h-2.5 w-2.5 text-indigo-400" />
                              Tras {cmd.chainAfterId} ({cmd.chainDelayMinSec}–{cmd.chainDelayMaxSec}s)
                            </Badge>
                          )}
                          {override?.channelId && (
                            <Badge tone="warning" className="font-mono text-[10px]">
                              #{override.channelId}
                            </Badge>
                          )}
                        </div>

                        {cmd.id === 'neko-chop' && (
                          <div className="mt-3 space-y-1">
                            <Label className="flex items-center gap-1.5 text-[11px] text-zinc-400">
                              <Trees className="h-3 w-3 text-emerald-400" />
                              Selector de bosque
                            </Label>
                            <Select
                              value={parseChopSelectValue(effectiveText)}
                              onValueChange={(value) => void handleChangeChopForest(cmd, value)}
                            >
                              <SelectTrigger className="h-8 text-xs">
                                <SelectValue />
                              </SelectTrigger>
                              <SelectContent>
                                <SelectItem value="1">Bosque 1 (!chop 1)</SelectItem>
                                <SelectItem value="2">Bosque 2 (!chop 2)</SelectItem>
                                <SelectItem value="3">Bosque 3 (!chop 3)</SelectItem>
                                <SelectItem value="menu">Modo menú (!chop)</SelectItem>
                              </SelectContent>
                            </Select>
                          </div>
                        )}
                      </div>

                      <div className="mt-3.5 flex items-center justify-between gap-1.5 border-t border-white/10 pt-2.5">
                        <Button
                          variant="secondary"
                          size="sm"
                          disabled={runningCommandId === cmd.id || !activeAccount}
                          title={
                            activeAccount
                              ? `Ejecutar "${effectiveText}" en ${activeAccount.alias}`
                              : 'Crea una cuenta en Inicio para ejecutar'
                          }
                          onClick={() => void handleRunNekotinaCommandNow(cmd, effectiveText)}
                        >
                          <Play className="h-3 w-3" />
                          {runningCommandId === cmd.id ? 'Ejecutando...' : 'Ejecutar'}
                        </Button>

                        <div className="flex items-center gap-1.5">
                          <Button
                            variant="outline"
                            size="sm"
                            onClick={() =>
                              scope === 'account' && activeAccount
                                ? openOverrideEditor(activeAccount, cmd)
                                : openGlobalEditor(cmd)
                            }
                          >
                            <Edit3 className="h-3 w-3" />
                            Editar
                          </Button>
                          {scope === 'global' && (
                            <Button
                              variant="ghost"
                              size="icon"
                              className="h-7 w-7 text-zinc-500 hover:bg-rose-500/10 hover:text-rose-400"
                              onClick={async () => {
                                await sotanoApi.deleteGlobalCommand(cmd.id);
                                toast.warning(`Comando "${cmd.name}" eliminado`);
                              }}
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </Button>
                          )}
                        </div>
                      </div>
                    </Card>
                  );
                })}
              </div>

              {/* Per-account exclusive custom commands */}
              {scope === 'account' && activeAccount && (
                <Card>
                  <CardHeader>
                    <CardTitle>Comandos exclusivos de {activeAccount.alias}</CardTitle>
                    <CardDescription>
                      Comandos personalizados que solo se ejecutan en esta cuenta.
                    </CardDescription>
                  </CardHeader>
                  <CardContent>
                    {activeAccount.customCommands.length === 0 ? (
                      <p className="text-xs text-zinc-500">
                        No hay comandos exclusivos configurados para esta cuenta.
                      </p>
                    ) : (
                      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
                        {activeAccount.customCommands.map((cc) => (
                          <div
                            key={cc.id}
                            className="flex items-center justify-between rounded-lg border border-white/10 bg-[#18181B] p-3"
                          >
                            <div className="min-w-0">
                              <p className="truncate text-xs font-semibold text-zinc-100">
                                {cc.name}
                              </p>
                              <p className="font-mono text-[11px] tabular-nums text-indigo-300">
                                {cc.commandText} • {formatDuration(cc.intervalSec)}
                              </p>
                            </div>
                            <div className="flex items-center gap-1">
                              <Button
                                variant="ghost"
                                size="icon"
                                className="h-7 w-7"
                                onClick={() => openCustomAccountCmdEditor(activeAccount, cc)}
                              >
                                <Edit3 className="h-3.5 w-3.5" />
                              </Button>
                              <Button
                                variant="ghost"
                                size="icon"
                                className="h-7 w-7 text-zinc-500 hover:text-rose-400"
                                onClick={async () => {
                                  await sotanoApi.deleteAccountCustomCommand(
                                    activeAccount.id,
                                    cc.id,
                                  );
                                  toast.warning(`Comando exclusivo "${cc.name}" eliminado`);
                                }}
                              >
                                <Trash2 className="h-3.5 w-3.5" />
                              </Button>
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                  </CardContent>
                </Card>
              )}
            </>
          )}
        </TabsContent>

        {/* Tab 2: Casino — EL SÓTANO */}
        <TabsContent value="casino">
          <CasinoSection
            casino={state?.casino ?? null}
            commands={allCommands}
            onToggleGameCommand={handleQuickToggleGlobal}
            onEditCommand={(cmd) =>
              scope === 'account' && activeAccount
                ? openOverrideEditor(activeAccount, cmd)
                : openGlobalEditor(cmd)
            }
          />
        </TabsContent>

        {/* Tab 3: Economía — EL SÓTANO */}
        <TabsContent value="economy">
          <SotanoEconomySection
            economy={state?.sotanoEconomy ?? null}
            commands={allCommands}
            nextRunTimestamps={nextRunTimestamps}
            nowMs={nowMs}
            selectedAccountId={scope === 'account' ? activeAccount?.id : undefined}
            onToggleCommand={handleQuickToggleGlobal}
            onEditCommand={(cmd) =>
              scope === 'account' && activeAccount
                ? openOverrideEditor(activeAccount, cmd)
                : openGlobalEditor(cmd)
            }
          />
        </TabsContent>

        {/* Tab 3b: Tienda / Admin Casino / Eventos */}
        <TabsContent value="sotano-extra">
          <SotanoExtraSection
            commands={allCommands}
            accounts={accounts}
            defaultAccountId={activeAccount?.id ?? null}
            onToggleCommand={handleQuickToggleGlobal}
            onEditCommand={(cmd) =>
              scope === 'account' && activeAccount
                ? openOverrideEditor(activeAccount, cmd)
                : openGlobalEditor(cmd)
            }
          />
        </TabsContent>

        {/* Tab 4: Specialized Automation (Gólems, Auto-Repair, Extra Life) */}
        <TabsContent value="automation" className="grid gap-4 lg:grid-cols-3">
          {/* Gólems */}
          {golemDraft && (
            <Card className="flex flex-col justify-between">
              <CardHeader>
                <div className="flex items-center justify-between">
                  <CardTitle className="flex items-center gap-2">
                    <Bot className="h-4 w-4 text-indigo-400" />
                    Gólems
                  </CardTitle>
                  <Switch
                    checked={golemDraft.enabled}
                    onCheckedChange={(checked) => setGolemDraft({ ...golemDraft, enabled: checked })}
                  />
                </div>
                <CardDescription>Consulta minero/pescador, umbral y reactivación.</CardDescription>
              </CardHeader>
              <CardContent className="space-y-3">
                <div className="grid grid-cols-2 gap-2">
                  <div className="space-y-1">
                    <Label>Minero</Label>
                    <Input
                      value={golemDraft.mineGolemCommand}
                      onChange={(e) =>
                        setGolemDraft({ ...golemDraft, mineGolemCommand: e.target.value })
                      }
                      className="font-mono"
                    />
                  </div>
                  <div className="space-y-1">
                    <Label>Pescador</Label>
                    <Input
                      value={golemDraft.fishGolemCommand}
                      onChange={(e) =>
                        setGolemDraft({ ...golemDraft, fishGolemCommand: e.target.value })
                      }
                      className="font-mono"
                    />
                  </div>
                </div>
                <div className="grid grid-cols-3 gap-2">
                  <div className="space-y-1">
                    <Label>Minutos</Label>
                    <Input
                      type="number"
                      min={1}
                      value={golemDraft.checkIntervalMin}
                      onChange={(e) =>
                        setGolemDraft({
                          ...golemDraft,
                          checkIntervalMin: Math.max(1, Number(e.target.value) || 30),
                        })
                      }
                      className="font-mono tabular-nums"
                    />
                  </div>
                  <div className="space-y-1">
                    <Label>Items ≥</Label>
                    <Input
                      type="number"
                      min={1}
                      value={golemDraft.collectThresholdCount}
                      onChange={(e) =>
                        setGolemDraft({
                          ...golemDraft,
                          collectThresholdCount: Math.max(1, Number(e.target.value) || 20),
                        })
                      }
                      className="font-mono tabular-nums"
                    />
                  </div>
                  <div className="space-y-1">
                    <Label>% ≥</Label>
                    <Input
                      type="number"
                      min={1}
                      max={100}
                      value={golemDraft.collectThresholdPercent}
                      onChange={(e) =>
                        setGolemDraft({
                          ...golemDraft,
                          collectThresholdPercent: Math.min(100, Math.max(1, Number(e.target.value) || 80)),
                        })
                      }
                      className="font-mono tabular-nums"
                    />
                  </div>
                </div>
                <div className="flex items-center justify-between rounded-lg border border-white/5 bg-[#18181B] px-3 py-2">
                  <span className="text-xs text-zinc-300">Auto-reactivar</span>
                  <Switch
                    checked={golemDraft.autoReactivate}
                    onCheckedChange={(checked) =>
                      setGolemDraft({ ...golemDraft, autoReactivate: checked })
                    }
                  />
                </div>
                <Button
                  variant="primary"
                  className="w-full"
                  disabled={savingFeature}
                  onClick={() => void handleSaveFeature('golem')}
                >
                  <Save className="h-3.5 w-3.5" />
                  Guardar Gólems
                </Button>
              </CardContent>
            </Card>
          )}

          {/* Auto-Reparación */}
          {repairDraft && (
            <Card className="flex flex-col justify-between">
              <CardHeader>
                <div className="flex items-center justify-between">
                  <CardTitle className="flex items-center gap-2">
                    <Wrench className="h-4 w-4 text-amber-400" />
                    Auto-Reparación
                  </CardTitle>
                  <Switch
                    checked={repairDraft.enabled}
                    onCheckedChange={(checked) =>
                      setRepairDraft({ ...repairDraft, enabled: checked })
                    }
                  />
                </div>
                <CardDescription>Híbrida por contador de minadas y desgaste reactivo.</CardDescription>
              </CardHeader>
              <CardContent className="space-y-3">
                <div className="space-y-1">
                  <Label>Comando</Label>
                  <Input
                    value={repairDraft.commandText}
                    onChange={(e) =>
                      setRepairDraft({ ...repairDraft, commandText: e.target.value })
                    }
                    className="font-mono"
                  />
                </div>
                <div className="grid grid-cols-2 gap-2">
                  <div className="space-y-1">
                    <Label>Cada N minadas</Label>
                    <Input
                      type="number"
                      min={0}
                      value={repairDraft.mineThreshold}
                      onChange={(e) =>
                        setRepairDraft({
                          ...repairDraft,
                          mineThreshold: Math.max(0, Number(e.target.value) || 0),
                        })
                      }
                      className="font-mono tabular-nums"
                    />
                  </div>
                  <div className="space-y-1">
                    <Label>Guarda (s)</Label>
                    <Input
                      type="number"
                      min={0}
                      value={repairDraft.cooldownSec}
                      onChange={(e) =>
                        setRepairDraft({
                          ...repairDraft,
                          cooldownSec: Math.max(0, Number(e.target.value) || 0),
                        })
                      }
                      className="font-mono tabular-nums"
                    />
                  </div>
                </div>
                <div className="space-y-1">
                  <Label>Keywords desgaste (coma)</Label>
                  <Input
                    value={repairDraft.triggerKeywords.join(', ')}
                    onChange={(e) =>
                      setRepairDraft({
                        ...repairDraft,
                        triggerKeywords: parseCsvList(e.target.value),
                      })
                    }
                  />
                </div>
                <Button
                  variant="primary"
                  className="w-full"
                  disabled={savingFeature}
                  onClick={() => void handleSaveFeature('repair')}
                >
                  <Save className="h-3.5 w-3.5" />
                  Guardar Reparación
                </Button>
              </CardContent>
            </Card>
          )}

          {/* Auto-Vida Extra */}
          {extraLifeDraft && (
            <Card className="flex flex-col justify-between">
              <CardHeader>
                <div className="flex items-center justify-between">
                  <CardTitle className="flex items-center gap-2">
                    <HeartPulse className="h-4 w-4 text-rose-400" />
                    Auto-Vida Extra
                  </CardTitle>
                  <Switch
                    checked={extraLifeDraft.enabled}
                    onCheckedChange={(checked) =>
                      setExtraLifeDraft({ ...extraLifeDraft, enabled: checked })
                    }
                  />
                </div>
                <CardDescription>Reacciona a MESSAGE_UPDATE / MESSAGE_CREATE.</CardDescription>
              </CardHeader>
              <CardContent className="space-y-3">
                <div className="grid grid-cols-2 gap-2">
                  <div className="space-y-1">
                    <Label>Principal</Label>
                    <Input
                      value={extraLifeDraft.commandText}
                      onChange={(e) =>
                        setExtraLifeDraft({ ...extraLifeDraft, commandText: e.target.value })
                      }
                      className="font-mono"
                    />
                  </div>
                  <div className="space-y-1">
                    <Label>Respaldo</Label>
                    <Input
                      value={extraLifeDraft.fallbackCommandText}
                      onChange={(e) =>
                        setExtraLifeDraft({
                          ...extraLifeDraft,
                          fallbackCommandText: e.target.value,
                        })
                      }
                      className="font-mono"
                    />
                  </div>
                </div>
                <div className="space-y-1">
                  <Label>Comando compra (!buy 602)</Label>
                  <Input
                    value={extraLifeDraft.buyCommandText}
                    onChange={(e) =>
                      setExtraLifeDraft({ ...extraLifeDraft, buyCommandText: e.target.value })
                    }
                    className="font-mono"
                  />
                </div>
                <div className="flex items-center justify-between rounded-lg border border-white/5 bg-[#18181B] px-3 py-2">
                  <span className="text-xs text-zinc-300">Auto-comprar si falta</span>
                  <Switch
                    checked={extraLifeDraft.autoBuy}
                    onCheckedChange={(checked) =>
                      setExtraLifeDraft({ ...extraLifeDraft, autoBuy: checked })
                    }
                  />
                </div>
                <Button
                  variant="primary"
                  className="w-full"
                  disabled={savingFeature}
                  onClick={() => void handleSaveFeature('extralife')}
                >
                  <Save className="h-3.5 w-3.5" />
                  Guardar Vida Extra
                </Button>
              </CardContent>
            </Card>
          )}
        </TabsContent>
      </Tabs>

      {/* Manual Command Editor Lateral Sheet */}
      <Sheet open={editor !== null} onOpenChange={(open) => !open && setEditor(null)}>
        <SheetContent className="max-w-lg">
          {editor && (
            <>
              <SheetHeader>
                <SheetTitle>
                  {editor.mode === 'override'
                    ? `Override — ${editor.name}`
                    : editor.isNew
                      ? 'Nuevo comando'
                      : `Editar comando — ${editor.name}`}
                </SheetTitle>
                <SheetDescription>
                  Los cambios de intervalo recalculan el temporizador al instante al guardar.
                </SheetDescription>
              </SheetHeader>

              <SheetBody>
                <div className="grid gap-3 sm:grid-cols-2">
                  <div className="space-y-1.5">
                    <Label>Nombre</Label>
                    <Input
                      disabled={editor.mode === 'override'}
                      value={editor.name}
                      onChange={(e) => setEditor({ ...editor, name: e.target.value })}
                    />
                  </div>
                  <div className="space-y-1.5">
                    <Label>Texto del comando</Label>
                    <Input
                      value={editor.commandText}
                      onChange={(e) => setEditor({ ...editor, commandText: e.target.value })}
                      className="font-mono text-indigo-300"
                    />
                  </div>
                </div>

                <div className="flex items-center justify-between rounded-lg border border-white/10 bg-[#18181B] px-3.5 py-2.5">
                  <span className="text-xs font-medium text-zinc-100">Comando activo</span>
                  <Switch
                    checked={editor.enabled}
                    onCheckedChange={(checked) => setEditor({ ...editor, enabled: checked })}
                  />
                </div>

                {editor.mode === 'override' && (
                  <div className="space-y-1.5">
                    <Label>Canal opcional (channelId override)</Label>
                    <Input
                      value={editor.channelId}
                      onChange={(e) => setEditor({ ...editor, channelId: e.target.value })}
                      placeholder="Vacío = canal principal de la cuenta"
                      className="font-mono"
                    />
                  </div>
                )}

                {/* H / M / S Time Control */}
                <div className="space-y-3 rounded-xl border border-white/10 bg-[#18181B] p-4">
                  <div className="flex items-center justify-between">
                    <span className="text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
                      Intervalo H / M / S
                    </span>
                    <span className="font-mono text-xs font-semibold tabular-nums text-indigo-300">
                      {editorTotalSec}s ({formatDuration(editorTotalSec)})
                    </span>
                  </div>

                  <div className="grid grid-cols-3 gap-2.5">
                    <div className="space-y-1">
                      <Label>Horas</Label>
                      <Input
                        type="number"
                        min={0}
                        value={editor.hours}
                        onChange={(e) =>
                          setEditor({ ...editor, hours: Math.max(0, Number(e.target.value) || 0) })
                        }
                        className="font-mono tabular-nums"
                      />
                    </div>
                    <div className="space-y-1">
                      <Label>Minutos</Label>
                      <Input
                        type="number"
                        min={0}
                        max={59}
                        value={editor.minutes}
                        onChange={(e) =>
                          setEditor({
                            ...editor,
                            minutes: Math.max(0, Number(e.target.value) || 0),
                          })
                        }
                        className="font-mono tabular-nums"
                      />
                    </div>
                    <div className="space-y-1">
                      <Label>Segundos</Label>
                      <Input
                        type="number"
                        min={0}
                        max={59}
                        value={editor.seconds}
                        onChange={(e) =>
                          setEditor({
                            ...editor,
                            seconds: Math.max(0, Number(e.target.value) || 0),
                          })
                        }
                        className="font-mono tabular-nums"
                      />
                    </div>
                  </div>

                  <div className="flex flex-wrap gap-2">
                    <Button
                      variant="outline"
                      size="sm"
                      className="font-mono"
                      onClick={() => adjustEditorSeconds(-10)}
                    >
                      -10s
                    </Button>
                    <Button
                      variant="outline"
                      size="sm"
                      className="font-mono"
                      onClick={() => adjustEditorSeconds(10)}
                    >
                      +10s
                    </Button>
                    <Button
                      variant="outline"
                      size="sm"
                      className="font-mono"
                      onClick={() => adjustEditorSeconds(60)}
                    >
                      +1m
                    </Button>
                  </div>
                </div>

                {/* Advanced options */}
                {editor.mode !== 'override' && (
                  <>
                    <Separator />
                    <div className="space-y-3">
                      <p className="text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
                        Opciones avanzadas
                      </p>

                      <div className="flex items-center justify-between rounded-lg border border-white/5 bg-[#18181B] px-3 py-2">
                        <span className="text-xs text-zinc-200">Confirmar botón automáticamente</span>
                        <Switch
                          checked={editor.autoConfirmButton}
                          onCheckedChange={(checked) =>
                            setEditor({ ...editor, autoConfirmButton: checked })
                          }
                        />
                      </div>

                      <div className="space-y-1">
                        <Label>Palabras clave de botón (coma)</Label>
                        <Input
                          value={editor.buttonKeywordsText}
                          onChange={(e) =>
                            setEditor({ ...editor, buttonKeywordsText: e.target.value })
                          }
                        />
                      </div>

                      <div className="space-y-1">
                        <Label>custom_id permitidos / zona (coma)</Label>
                        <Input
                          value={editor.buttonCustomIdsText}
                          onChange={(e) =>
                            setEditor({ ...editor, buttonCustomIdsText: e.target.value })
                          }
                          className="font-mono"
                        />
                      </div>

                      <div className="grid gap-2.5 sm:grid-cols-3">
                        <div className="space-y-1">
                          <Label>Encadenar tras</Label>
                          <Input
                            value={editor.chainAfterId}
                            onChange={(e) => setEditor({ ...editor, chainAfterId: e.target.value })}
                            placeholder="mine"
                            className="font-mono"
                          />
                        </div>
                        <div className="space-y-1">
                          <Label>Min (s)</Label>
                          <Input
                            type="number"
                            min={0}
                            value={editor.chainDelayMinSec}
                            onChange={(e) =>
                              setEditor({
                                ...editor,
                                chainDelayMinSec: Math.max(0, Number(e.target.value) || 0),
                              })
                            }
                            className="font-mono tabular-nums"
                          />
                        </div>
                        <div className="space-y-1">
                          <Label>Max (s)</Label>
                          <Input
                            type="number"
                            min={0}
                            value={editor.chainDelayMaxSec}
                            onChange={(e) =>
                              setEditor({
                                ...editor,
                                chainDelayMaxSec: Math.max(0, Number(e.target.value) || 0),
                              })
                            }
                            className="font-mono tabular-nums"
                          />
                        </div>
                      </div>
                    </div>
                  </>
                )}

                {editorValidationErrors.length > 0 && (
                  <div className="rounded-lg border border-rose-500/40 bg-rose-950/40 p-3 text-xs text-rose-200">
                    <ul className="list-disc space-y-1 pl-4">
                      {editorValidationErrors.map((err) => (
                        <li key={err}>{err}</li>
                      ))}
                    </ul>
                  </div>
                )}
              </SheetBody>

              <SheetFooter>
                <Button variant="warning" size="sm" onClick={handleRestoreDefaults}>
                  <RotateCcw className="h-3.5 w-3.5" />
                  Restaurar por defecto
                </Button>
                <div className="flex items-center gap-2">
                  <Button variant="outline" size="sm" onClick={() => setEditor(null)}>
                    Cancelar
                  </Button>
                  <Button
                    variant="primary"
                    size="sm"
                    disabled={savingEditor || editorValidationErrors.length > 0}
                    onClick={handleSaveEditor}
                  >
                    {savingEditor ? 'Guardando...' : 'Guardar'}
                  </Button>
                </div>
              </SheetFooter>
            </>
          )}
        </SheetContent>
      </Sheet>
    </div>
  );
}
