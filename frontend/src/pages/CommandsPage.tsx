import { useEffect, useMemo, useState } from 'react';
import {
  BookOpen,
  Bot,
  Check,
  Clock,
  Coins,
  Copy,
  Cpu,
  Dices,
  Download,
  Edit3,
  Gamepad2,
  HeartPulse,
  Link2,
  Play,
  Plus,
  Power,
  RotateCcw,
  Save,
  Share2,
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
import { MinigamesSection } from '../components/MinigamesSection';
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
  MinigameDictionary,
  MinigameType,
  PendingMinigameQuestion,
  PublicAccount,
  ScheduleSnapshot,
} from '../types';

const CASINO_IDS = new Set([
  'spaceman',
  'blackjack',
  'football',
  'ruleta',
  'sotano-juegos',
  'sotano-buscaminas',
  'sotano-slots',
  'sotano-dados',
  'sotano-ppt',
]);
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
const MINIGAME_IDS = new Set([
  'sotano-trivia',
  'sotano-emoji',
  'sotano-pelicula',
  'sotano-anime',
]);

function resolveBotTarget(cmd: BotCommand): 'Nekotina' | 'Sotano' {
  if (cmd.botTarget) {
    const lower = cmd.botTarget.trim().toLowerCase();
    if (lower === 'sotano' || lower === 'sótano') return 'Sotano';
    if (lower === 'nekotina') return 'Nekotina';
  }
  if (
    cmd.commandText.trim().startsWith('*') ||
    cmd.id.toLowerCase().startsWith('sotano-') ||
    CASINO_IDS.has(cmd.id) ||
    ECONOMY_IDS.has(cmd.id) ||
    SOTANO_EXTRA_IDS.has(cmd.id) ||
    MINIGAME_IDS.has(cmd.id)
  ) {
    return 'Sotano';
  }
  return 'Nekotina';
}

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
  pendingMinigameQuestions: PendingMinigameQuestion[];
  onDismissPendingMinigameQuestion: (id: string) => void;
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
  pendingMinigameQuestions,
  onDismissPendingMinigameQuestion,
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
  const [togglingMasterBot, setTogglingMasterBot] = useState<string | null>(null);

  // Short-code Presets state
  const [sharingPreset, setSharingPreset] = useState(false);
  const [lastSharedCode, setLastSharedCode] = useState<string | null>(null);
  const [importCodeInput, setImportCodeInput] = useState('');
  const [importingPreset, setImportingPreset] = useState(false);

  // Editable Trivia / Minigames Dictionary Sheet state
  const [dictSheetOpen, setDictSheetOpen] = useState(false);
  const [dictionary, setDictionary] = useState<MinigameDictionary | null>(null);
  const [dictCategory, setDictCategory] = useState<MinigameType>('trivia');
  const [dictQuestion, setDictQuestion] = useState('');
  const [dictAnswer, setDictAnswer] = useState('');
  const [dictSearch, setDictSearch] = useState('');
  const [savingDictEntry, setSavingDictEntry] = useState(false);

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

  const loadMinigameDictionary = async () => {
    try {
      const res = await sotanoApi.getMinigameDictionary();
      setDictionary(res.dictionary);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Error cargando diccionario de Trivia');
    }
  };

  useEffect(() => {
    if (dictSheetOpen && !dictionary) {
      void loadMinigameDictionary();
    }
  }, [dictSheetOpen, dictionary]);

  const handleSharePreset = async () => {
    setSharingPreset(true);
    try {
      const res = await sotanoApi.sharePreset();
      setLastSharedCode(res.code);
      let copied = false;
      try {
        await navigator.clipboard.writeText(res.code);
        copied = true;
      } catch {
        copied = false;
      }
      toast.success(
        copied
          ? `Código ${res.code} generado y copiado al portapapeles`
          : `Código de preset generado: ${res.code}`,
        {
          description: 'Configuración compartida sin incluir tokens ni credenciales de Discord.',
        },
      );
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Error generando código de preset');
    } finally {
      setSharingPreset(false);
    }
  };

  const handleImportPreset = async () => {
    const code = importCodeInput.trim();
    if (!code) {
      toast.error('Ingresa un código corto de preset (ej. SOT-9X2P)');
      return;
    }
    setImportingPreset(true);
    try {
      const res = await sotanoApi.importPreset(code);
      setImportCodeInput('');
      toast.success(`Preset ${res.code} importado correctamente`, {
        description: 'Configuración aplicada y temporizadores recalculados al instante.',
      });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Error importando preset');
    } finally {
      setImportingPreset(false);
    }
  };

  const handleSaveDictionaryEntry = async () => {
    const q = dictQuestion.trim();
    const a = dictAnswer.trim();
    if (!q || !a) {
      toast.error('Ingresa tanto la pregunta/pista como la respuesta exacta');
      return;
    }
    setSavingDictEntry(true);
    try {
      const res = await sotanoApi.upsertMinigameDictionaryEntry({
        type: dictCategory,
        question: q,
        answer: a,
      });
      setDictionary(res.dictionary);
      setDictQuestion('');
      setDictAnswer('');
      toast.success(`Guardado en minigame-answers.json (${dictCategory})`, {
        description: `"${q.slice(0, 48)}" → ${a}`,
      });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Error guardando en el diccionario');
    } finally {
      setSavingDictEntry(false);
    }
  };

  const handleDeleteDictionaryEntry = async (questionKey: string) => {
    try {
      const res = await sotanoApi.deleteMinigameDictionaryEntry({
        type: dictCategory,
        question: questionKey,
      });
      setDictionary(res.dictionary);
      toast.warning('Entrada eliminada del diccionario');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Error eliminando entrada');
    }
  };

  const filteredDictionaryEntries = useMemo(() => {
    if (!dictionary) return [];
    const entries = Object.entries(dictionary[dictCategory] ?? {});
    const q = dictSearch.trim().toLowerCase();
    if (!q) return entries;
    return entries.filter(
      ([question, answer]) =>
        question.toLowerCase().includes(q) || answer.toLowerCase().includes(q),
    );
  }, [dictionary, dictCategory, dictSearch]);

  const activeAccount = useMemo(() => {
    if (accounts.length === 0) return null;
    return accounts.find((a) => a.id === selectedAccountId) ?? accounts[0] ?? null;
  }, [accounts, selectedAccountId]);

  const allCommands = state?.commands ?? [];
  const nekotinaCommands = useMemo(
    () =>
      allCommands.filter(
        (c) =>
          !CASINO_IDS.has(c.id) &&
          !ECONOMY_IDS.has(c.id) &&
          !SOTANO_EXTRA_IDS.has(c.id) &&
          !MINIGAME_IDS.has(c.id),
      ),
    [allCommands],
  );
  const minigameCommands = useMemo(
    () => allCommands.filter((c) => MINIGAME_IDS.has(c.id)),
    [allCommands],
  );

  const botMasterStats = useMemo(() => {
    const nekoList = allCommands.filter((c) => resolveBotTarget(c) === 'Nekotina');
    const sotanoList = allCommands.filter((c) => resolveBotTarget(c) === 'Sotano');
    const nekoEnabled = nekoList.filter((c) => c.enabled).length;
    const sotanoEnabled = sotanoList.filter((c) => c.enabled).length;
    return {
      nekotina: {
        total: nekoList.length,
        enabled: nekoEnabled,
        isOn: nekoEnabled > 0,
      },
      sotano: {
        total: sotanoList.length,
        enabled: sotanoEnabled,
        isOn: sotanoEnabled > 0,
      },
    };
  }, [allCommands]);

  const handleToggleMasterBot = async (botTarget: 'Nekotina' | 'Sotano', nextEnabled: boolean) => {
    setTogglingMasterBot(botTarget);
    const displayLabel = botTarget === 'Nekotina' ? 'NEKOTINA' : 'SÓTANO';
    try {
      const res = await sotanoApi.toggleBotMaster(botTarget, nextEnabled);
      if (nextEnabled) {
        toast.success(`Interruptor Maestro ${displayLabel}: ON`, {
          description: `${res.updatedCount} comandos reactivados y reprogramados al instante.`,
        });
      } else {
        toast.warning(`Interruptor Maestro ${displayLabel}: OFF`, {
          description: `${res.updatedCount} comandos pausados inmediatamente.`,
        });
      }
    } catch (err) {
      toast.error(
        err instanceof Error
          ? err.message
          : `Error cambiando Interruptor Maestro ${displayLabel}`,
      );
    } finally {
      setTogglingMasterBot(null);
    }
  };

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
          botTarget: editor.commandText.trim().startsWith('*') ? 'Sotano' : 'Nekotina',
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
      {/* Master Kill Switches per Bot */}
      <div className="grid gap-3.5 md:grid-cols-2">
        {/* Master Switch: NEKOTINA */}
        <Card
          className={`flex items-center justify-between gap-4 p-4 transition-all ${
            botMasterStats.nekotina.isOn
              ? 'border-[#FF477E]/45 bg-[#FF477E]/[0.08] shadow-[0_0_20px_rgba(255,71,126,0.12)]'
              : 'border-white/10 bg-[#1A162B]'
          }`}
        >
          <div className="flex min-w-0 items-center gap-3">
            <div
              className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-xl ring-1 ring-inset ${
                botMasterStats.nekotina.isOn
                  ? 'bg-[#FF477E]/20 text-[#FF85AA] ring-[#FF477E]/45'
                  : 'bg-[#120E21] text-[#7E70A6] ring-white/10'
              }`}
            >
              <Power className="h-5 w-5" />
            </div>
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <h3 className="text-xs font-bold tracking-wide text-[#F4F0FF] uppercase">
                  Interruptor Maestro NEKOTINA
                </h3>
                <Badge tone={botMasterStats.nekotina.isOn ? 'accent' : 'neutral'}>
                  {botMasterStats.nekotina.isOn ? 'ON' : 'OFF'}
                </Badge>
              </div>
              <p className="mt-0.5 font-mono text-[11px] tabular-nums text-[#A699C9]">
                {botMasterStats.nekotina.enabled} / {botMasterStats.nekotina.total} comandos activos
                {' · '}prefijo <span className="text-[#FF85AA]">!</span>
              </p>
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-2.5">
            <Switch
              aria-label="Interruptor Maestro NEKOTINA"
              checked={botMasterStats.nekotina.isOn}
              disabled={togglingMasterBot === 'Nekotina' || botMasterStats.nekotina.total === 0}
              onCheckedChange={(checked) => void handleToggleMasterBot('Nekotina', checked)}
            />
          </div>
        </Card>

        {/* Master Switch: SÓTANO */}
        <Card
          className={`flex items-center justify-between gap-4 p-4 transition-all ${
            botMasterStats.sotano.isOn
              ? 'border-[#00F5D4]/45 bg-[#00F5D4]/[0.07] shadow-[0_0_20px_rgba(0,245,212,0.10)]'
              : 'border-white/10 bg-[#1A162B]'
          }`}
        >
          <div className="flex min-w-0 items-center gap-3">
            <div
              className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-xl ring-1 ring-inset ${
                botMasterStats.sotano.isOn
                  ? 'bg-[#00F5D4]/20 text-[#00F5D4] ring-[#00F5D4]/45'
                  : 'bg-[#120E21] text-[#7E70A6] ring-white/10'
              }`}
            >
              <Power className="h-5 w-5" />
            </div>
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <h3 className="text-xs font-bold tracking-wide text-[#F4F0FF] uppercase">
                  Interruptor Maestro SÓTANO
                </h3>
                <Badge tone={botMasterStats.sotano.isOn ? 'cyan' : 'neutral'}>
                  {botMasterStats.sotano.isOn ? 'ON' : 'OFF'}
                </Badge>
              </div>
              <p className="mt-0.5 font-mono text-[11px] tabular-nums text-[#A699C9]">
                {botMasterStats.sotano.enabled} / {botMasterStats.sotano.total} comandos activos
                {' · '}prefijo <span className="text-[#00F5D4]">*</span>
              </p>
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-2.5">
            <Switch
              aria-label="Interruptor Maestro SÓTANO"
              checked={botMasterStats.sotano.isOn}
              disabled={togglingMasterBot === 'Sotano' || botMasterStats.sotano.total === 0}
              onCheckedChange={(checked) => void handleToggleMasterBot('Sotano', checked)}
            />
          </div>
        </Card>
      </div>

      {/* Presets by Short Code & Trivia Dictionary Bar */}
      <Card className="flex flex-col gap-3 p-3.5 lg:flex-row lg:items-center lg:justify-between">
        <div className="flex flex-wrap items-center gap-2">
          <Button
            variant="primary"
            size="md"
            disabled={sharingPreset}
            onClick={() => void handleSharePreset()}
          >
            <Share2 className="h-3.5 w-3.5" />
            {sharingPreset ? 'Generando...' : 'Compartir Configuración'}
          </Button>

          {lastSharedCode && (
            <button
              type="button"
              onClick={async () => {
                try {
                  await navigator.clipboard.writeText(lastSharedCode);
                  toast.success(`Código ${lastSharedCode} copiado`);
                } catch {
                  toast.info(`Código: ${lastSharedCode}`);
                }
              }}
              className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-emerald-500/35 bg-emerald-500/10 px-2.5 font-mono text-xs font-semibold text-emerald-300 hover:bg-emerald-500/20"
              title="Copiar código al portapapeles"
            >
              <Check className="h-3.5 w-3.5" />
              {lastSharedCode}
              <Copy className="h-3 w-3 opacity-80" />
            </button>
          )}

          <Button
            variant="outline"
            size="md"
            onClick={() => {
              setDictCategory('trivia');
              setDictSheetOpen(true);
              void loadMinigameDictionary();
            }}
          >
            <BookOpen className="h-3.5 w-3.5 text-emerald-400" />
            Diccionario de Trivia
          </Button>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Input
            value={importCodeInput}
            onChange={(e) => setImportCodeInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') void handleImportPreset();
            }}
            placeholder="Código ej. SOT-9X2P"
            className="w-44 font-mono text-xs"
          />
          <Button
            variant="secondary"
            size="md"
            disabled={importingPreset || !importCodeInput.trim()}
            onClick={() => void handleImportPreset()}
          >
            <Download className="h-3.5 w-3.5" />
            {importingPreset ? 'Importando...' : 'Importar con Código'}
          </Button>
        </div>
      </Card>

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
          <TabsTrigger value="minigames">
            <Gamepad2 className="h-3.5 w-3.5 text-emerald-400" />
            Minijuegos ({minigameCommands.length})
            {pendingMinigameQuestions.length > 0 && (
              <span className="ml-1 rounded-full bg-amber-500/25 px-1.5 py-0.5 font-mono text-[10px] text-amber-300">
                {pendingMinigameQuestions.length}
              </span>
            )}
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
                            <code className="mt-1 inline-block rounded bg-[#120E21] px-1.5 py-0.5 font-mono text-[11px] text-[#00F5D4]">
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

                        <div className="mt-3.5 flex items-center justify-between rounded-lg border border-white/10 bg-[#120E21] px-3 py-2 font-mono text-xs tabular-nums">
                          <span className="flex items-center gap-1.5 text-[#D6CCF2]">
                            <Clock className="h-3.5 w-3.5 text-[#FF477E]" />
                            {formatDuration(effectiveInterval)}
                          </span>
                          <span className={nextTs ? 'font-semibold text-[#00F5D4]' : 'text-[#7E70A6]'}>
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
                            className="flex items-center justify-between rounded-lg border border-white/10 bg-[#120E21] p-3 transition-colors hover:border-[#FF477E]/30"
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

        {/* Tab 3c: Minijuegos con Aprendizaje en Vivo — Trivia, Emoji, Película, Anime */}
        <TabsContent value="minigames">
          <MinigamesSection
            commands={allCommands}
            accounts={accounts}
            activeAccount={activeAccount}
            scope={scope}
            nextRunTimestamps={nextRunTimestamps}
            nowMs={nowMs}
            pendingQuestions={pendingMinigameQuestions}
            onDismissPending={onDismissPendingMinigameQuestion}
            onToggleCommand={(cmd) =>
              scope === 'account' && activeAccount
                ? handleQuickToggleOverride(activeAccount, cmd)
                : handleQuickToggleGlobal(cmd)
            }
            onEditCommand={(cmd) =>
              scope === 'account' && activeAccount
                ? openOverrideEditor(activeAccount, cmd)
                : openGlobalEditor(cmd)
            }
            onRunCommandNow={handleRunNekotinaCommandNow}
            runningCommandId={runningCommandId}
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
                <div className="flex items-center justify-between rounded-lg border border-white/10 bg-[#120E21] px-3 py-2">
                  <span className="text-xs text-[#D6CCF2]">Auto-reactivar</span>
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
                <div className="flex items-center justify-between rounded-lg border border-white/10 bg-[#120E21] px-3 py-2">
                  <span className="text-xs text-[#D6CCF2]">Auto-comprar si falta</span>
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

      {/* Editable Trivia / Minigames Dictionary Sheet */}
      <Sheet open={dictSheetOpen} onOpenChange={setDictSheetOpen}>
        <SheetContent className="max-w-xl">
          <SheetHeader>
            <SheetTitle className="flex items-center gap-2">
              <BookOpen className="h-4 w-4 text-emerald-400" />
              Diccionario de Trivia y Minijuegos
            </SheetTitle>
            <SheetDescription>
              Edita <code className="font-mono text-zinc-300">minigame-answers.json</code> en vivo.
              El bot responde automáticamente por chat o haciendo clic en el botón coincidente.
            </SheetDescription>
          </SheetHeader>

          <SheetBody className="space-y-4">
            <div className="flex flex-wrap items-center gap-2">
              <div className="w-40">
                <Select
                  value={dictCategory}
                  onValueChange={(v) => setDictCategory(v as MinigameType)}
                >
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="trivia">Trivia (*trivia)</SelectItem>
                    <SelectItem value="emoji">Emoji (*emoji)</SelectItem>
                    <SelectItem value="pelicula">Película (*pelicula)</SelectItem>
                    <SelectItem value="anime">Anime (*anime)</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <Input
                value={dictSearch}
                onChange={(e) => setDictSearch(e.target.value)}
                placeholder="Buscar pregunta o respuesta..."
                className="flex-1"
              />
            </div>

            <div className="space-y-2.5 rounded-xl border border-white/10 bg-[#120E21] p-3.5">
              <p className="text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
                Añadir o actualizar par ({dictCategory})
              </p>
              <div className="space-y-1">
                <Label>Pregunta o pista exacta</Label>
                <Input
                  value={dictQuestion}
                  onChange={(e) => setDictQuestion(e.target.value)}
                  placeholder="ej. ¿Cuál es la capital de Japón?"
                />
              </div>
              <div className="flex gap-2">
                <div className="flex-1 space-y-1">
                  <Label>Respuesta exacta</Label>
                  <Input
                    value={dictAnswer}
                    onChange={(e) => setDictAnswer(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') void handleSaveDictionaryEntry();
                    }}
                    placeholder="ej. Tokio"
                  />
                </div>
                <div className="flex items-end">
                  <Button
                    variant="primary"
                    size="md"
                    disabled={savingDictEntry || !dictQuestion.trim() || !dictAnswer.trim()}
                    onClick={() => void handleSaveDictionaryEntry()}
                  >
                    <Plus className="h-3.5 w-3.5" />
                    Guardar
                  </Button>
                </div>
              </div>
            </div>

            <div className="space-y-2">
              <div className="flex items-center justify-between text-[11px] text-zinc-400">
                <span>Entradas en {dictCategory}</span>
                <span className="font-mono tabular-nums">{filteredDictionaryEntries.length}</span>
              </div>

              <div className="max-h-[42vh] space-y-2 overflow-y-auto pr-1">
                {filteredDictionaryEntries.length === 0 ? (
                  <p className="rounded-lg border border-dashed border-white/10 p-4 text-center text-xs text-zinc-500">
                    No hay entradas coincidentes en esta categoría.
                  </p>
                ) : (
                  filteredDictionaryEntries.map(([q, a]) => (
                    <div
                      key={q}
                      className="flex items-start justify-between gap-2 rounded-lg border border-white/10 bg-[#1A162B] p-2.5"
                    >
                      <div className="min-w-0 flex-1">
                        <p className="text-xs text-zinc-200">{q}</p>
                        <p className="mt-1 font-mono text-[11px] font-semibold text-emerald-300">
                          → {a}
                        </p>
                      </div>
                      <div className="flex shrink-0 items-center gap-1">
                        <Button
                          variant="ghost"
                          size="icon"
                          className="h-7 w-7 text-zinc-400 hover:text-zinc-100"
                          title="Editar"
                          onClick={() => {
                            setDictQuestion(q);
                            setDictAnswer(a);
                          }}
                        >
                          <Edit3 className="h-3.5 w-3.5" />
                        </Button>
                        <Button
                          variant="ghost"
                          size="icon"
                          className="h-7 w-7 text-zinc-500 hover:bg-rose-500/10 hover:text-rose-400"
                          title="Eliminar"
                          onClick={() => void handleDeleteDictionaryEntry(q)}
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </Button>
                      </div>
                    </div>
                  ))
                )}
              </div>
            </div>
          </SheetBody>

          <SheetFooter>
            <Button variant="outline" size="sm" onClick={() => setDictSheetOpen(false)}>
              Cerrar
            </Button>
          </SheetFooter>
        </SheetContent>
      </Sheet>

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

                <div className="flex items-center justify-between rounded-lg border border-white/10 bg-[#120E21] px-3.5 py-2.5">
                  <span className="text-xs font-medium text-[#F4F0FF]">Comando activo</span>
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
                <div className="space-y-3 rounded-xl border border-white/10 bg-[#120E21] p-4">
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

                      <div className="flex items-center justify-between rounded-lg border border-white/10 bg-[#120E21] px-3 py-2">
                        <span className="text-xs text-[#F4F0FF]">Confirmar botón automáticamente</span>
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
