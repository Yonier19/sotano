import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Brain,
  Clock,
  Edit3,
  Film,
  Gamepad2,
  Play,
  Plus,
  Search,
  Send,
  Smile,
  Sparkles,
  Trash2,
  Tv,
  X,
} from 'lucide-react';
import { toast } from 'sonner';
import { sotanoApi } from '../api';
import type {
  BotCommand,
  MinigameDictionary,
  MinigameType,
  PendingMinigameQuestion,
  PublicAccount,
  ScheduleSnapshot,
} from '../types';
import { Badge } from './ui/badge';
import { Button } from './ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from './ui/card';
import { Input } from './ui/input';
import { Label } from './ui/label';
import { Switch } from './ui/switch';
import { Tabs, TabsContent, TabsList, TabsTrigger } from './ui/tabs';

const CATEGORY_META: Array<{
  id: MinigameType;
  commandId: string;
  label: string;
  prefix: string;
  placeholderQ: string;
  placeholderA: string;
  icon: typeof Brain;
}> = [
  {
    id: 'trivia',
    commandId: 'sotano-trivia',
    label: 'Trivia',
    prefix: '*trivia',
    placeholderQ: '¿Cuál es la capital de Japón?',
    placeholderA: 'Tokio',
    icon: Brain,
  },
  {
    id: 'emoji',
    commandId: 'sotano-emoji',
    label: 'Emoji',
    prefix: '*emoji',
    placeholderQ: '🦁👑',
    placeholderA: 'El Rey León',
    icon: Smile,
  },
  {
    id: 'pelicula',
    commandId: 'sotano-pelicula',
    label: 'Película',
    prefix: '*pelicula',
    placeholderQ: 'Un programador descubre que la realidad es una simulación',
    placeholderA: 'Matrix',
    icon: Film,
  },
  {
    id: 'anime',
    commandId: 'sotano-anime',
    label: 'Anime',
    prefix: '*anime',
    placeholderQ: 'Un estudiante encuentra un cuaderno que mata personas',
    placeholderA: 'Death Note',
    icon: Tv,
  },
];

function formatDuration(totalSec: number): string {
  const safe = Math.max(0, Math.floor(totalSec));
  const h = Math.floor(safe / 3600);
  const m = Math.floor((safe % 3600) / 60);
  const s = safe % 60;
  const parts: string[] = [];
  if (h > 0) parts.push(`${h}h`);
  if (m > 0 || h > 0) parts.push(`${m}m`);
  parts.push(`${s}s`);
  return parts.join(' ');
}

function formatCountdown(targetMs: number | undefined, nowMs: number): string {
  if (!targetMs) return '--:--';
  const diffSec = Math.max(0, Math.ceil((targetMs - nowMs) / 1000));
  const m = Math.floor(diffSec / 60);
  const s = diffSec % 60;
  return `${m.toString().padStart(2, '0')}:${s.toString().padStart(2, '0')}`;
}

interface MinigamesSectionProps {
  commands: BotCommand[];
  accounts: PublicAccount[];
  activeAccount: PublicAccount | null;
  scope: 'global' | 'account';
  nextRunTimestamps: ScheduleSnapshot;
  nowMs: number;
  pendingQuestions: PendingMinigameQuestion[];
  onDismissPending: (id: string) => void;
  onToggleCommand: (cmd: BotCommand) => Promise<void>;
  onEditCommand: (cmd: BotCommand) => void;
  onRunCommandNow: (cmd: BotCommand, effectiveText: string) => Promise<void>;
  runningCommandId: string | null;
}

export function MinigamesSection({
  commands,
  accounts,
  activeAccount,
  scope,
  nextRunTimestamps,
  nowMs,
  pendingQuestions,
  onDismissPending,
  onToggleCommand,
  onEditCommand,
  onRunCommandNow,
  runningCommandId,
}: MinigamesSectionProps) {
  const [activeCategory, setActiveCategory] = useState<MinigameType>('trivia');
  const [dictionary, setDictionary] = useState<MinigameDictionary>({
    trivia: {},
    emoji: {},
    pelicula: {},
    anime: {},
  });
  const [loadingDict, setLoadingDict] = useState(false);

  // Quick-add / edit form
  const [questionInput, setQuestionInput] = useState('');
  const [answerInput, setAnswerInput] = useState('');
  const [editingOriginalQ, setEditingOriginalQ] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [savingEntry, setSavingEntry] = useState(false);

  // Live pending answers map by pending.id
  const [liveAnswers, setLiveAnswers] = useState<Record<string, string>>({});
  const [sendingPendingId, setSendingPendingId] = useState<string | null>(null);

  const loadAllCategories = useCallback(async () => {
    setLoadingDict(true);
    try {
      const res = await sotanoApi.getMinigameDictionary();
      setDictionary(res.dictionary);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Error cargando base de minijuegos');
    } finally {
      setLoadingDict(false);
    }
  }, []);

  useEffect(() => {
    void loadAllCategories();
  }, [loadAllCategories]);

  const activeMeta = useMemo(
    () => CATEGORY_META.find((m) => m.id === activeCategory) ?? CATEGORY_META[0]!,
    [activeCategory],
  );

  const filteredEntries = useMemo(() => {
    const entries = Object.entries(dictionary[activeCategory] ?? {});
    const q = searchQuery.trim().toLowerCase();
    if (!q) return entries;
    return entries.filter(
      ([question, answer]) =>
        question.toLowerCase().includes(q) || answer.toLowerCase().includes(q),
    );
  }, [dictionary, activeCategory, searchQuery]);

  const handleSaveEntry = async () => {
    const q = questionInput.trim();
    const a = answerInput.trim();
    if (!q || !a) {
      toast.error('Ingresa tanto la pregunta como la respuesta exacta');
      return;
    }
    setSavingEntry(true);
    try {
      const res = await sotanoApi.upsertMinigameCategoryEntry(activeCategory, {
        question: q,
        answer: a,
        previousQuestion: editingOriginalQ ?? undefined,
      });
      setDictionary((prev) => ({
        ...prev,
        [activeCategory]: res.entries,
      }));
      setQuestionInput('');
      setAnswerInput('');
      setEditingOriginalQ(null);
      toast.success(`Guardado en ${activeMeta.label}`, {
        description: `"${q.slice(0, 50)}" → ${a}`,
      });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Error guardando pregunta');
    } finally {
      setSavingEntry(false);
    }
  };

  const handleDeleteEntry = async (question: string) => {
    try {
      const res = await sotanoApi.deleteMinigameCategoryEntry(activeCategory, question);
      setDictionary((prev) => ({
        ...prev,
        [activeCategory]: res.entries,
      }));
      if (editingOriginalQ === question) {
        setEditingOriginalQ(null);
        setQuestionInput('');
        setAnswerInput('');
      }
      toast.warning(`Eliminado de ${activeMeta.label}`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Error eliminando pregunta');
    }
  };

  const handleLearnAndReply = async (pending: PendingMinigameQuestion) => {
    const answer = (liveAnswers[pending.id] ?? '').trim();
    if (!answer) {
      toast.error('Escribe una respuesta antes de enviar y aprender');
      return;
    }
    setSendingPendingId(pending.id);
    try {
      const res = await sotanoApi.learnAndReplyMinigame({
        id: pending.id,
        category: pending.category,
        questionText: pending.questionText,
        answer,
        accountId: pending.accountId,
        channelId: pending.channelId,
        messageId: pending.messageId,
      });
      setDictionary(res.dictionary);
      setLiveAnswers((prev) => {
        const next = { ...prev };
        delete next[pending.id];
        return next;
      });
      onDismissPending(pending.id);
      toast.success(`Respuesta enviada y aprendida (${pending.category})`, {
        description: `"${answer}" enviada al canal y guardada en minigames-db.json`,
      });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Error enviando respuesta');
    } finally {
      setSendingPendingId(null);
    }
  };

  const getAccountAlias = (accountId: string) =>
    accounts.find((a) => a.id === accountId)?.alias ?? accountId;

  const getNearestCountdown = (commandId: string): number | undefined => {
    if (scope === 'account' && activeAccount) {
      return nextRunTimestamps[activeAccount.id]?.[commandId];
    }
    let earliest: number | undefined;
    for (const byCmd of Object.values(nextRunTimestamps)) {
      const ts = byCmd[commandId];
      if (ts !== undefined && (earliest === undefined || ts < earliest)) earliest = ts;
    }
    return earliest;
  };

  return (
    <div className="space-y-4">
      {/* Live Learning Panel: Pending Unknown Questions */}
      <Card
        className={
          pendingQuestions.length > 0
            ? 'border-amber-400/50 bg-amber-400/[0.08]'
            : 'border-white/10 bg-[#1A162B]'
        }
      >
        <CardHeader className="pb-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <CardTitle className="flex items-center gap-2 text-sm">
              <Sparkles className="h-4 w-4 text-amber-400" />
              Preguntas pendientes en vivo (Modo Aprendizaje)
            </CardTitle>
            <Badge tone={pendingQuestions.length > 0 ? 'warning' : 'neutral'}>
              {pendingQuestions.length} pendiente(s)
            </Badge>
          </div>
          <CardDescription>
            Cuando SótanoBotAPP publique una pregunta nueva que no esté en{' '}
            <code className="font-mono text-zinc-300">minigames-db.json</code>, aparecerá aquí al
            instante para responderla al canal y guardarla automáticamente.
          </CardDescription>
        </CardHeader>

        {pendingQuestions.length > 0 && (
          <CardContent className="space-y-2.5">
            {pendingQuestions.map((item) => (
              <div
                key={item.id}
                className="flex flex-col gap-2.5 rounded-xl border border-amber-400/35 bg-[#120E21]/95 p-3.5"
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="space-y-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Badge tone="warning" className="uppercase">
                        {item.category}
                      </Badge>
                      <Badge tone="neutral" className="font-mono text-[10px]">
                        {getAccountAlias(item.accountId)} · #{item.channelId}
                      </Badge>
                    </div>
                    <p className="text-xs font-medium text-zinc-100">{item.questionText}</p>
                    {item.buttons && item.buttons.length > 0 && (
                      <div className="flex flex-wrap gap-1 pt-0.5">
                        {item.buttons.map((b, i) => (
                          <button
                            key={`${item.id}-btn-${i}`}
                            type="button"
                            onClick={() =>
                              setLiveAnswers((prev) => ({
                                ...prev,
                                [item.id]: b.label ?? '',
                              }))
                            }
                            className="rounded border border-white/10 bg-[#1A162B] px-2 py-0.5 text-[11px] text-[#D6CCF2] transition-all hover:border-[#00F5D4]/50 hover:text-[#00F5D4] active:scale-95"
                            title="Usar etiqueta del botón como respuesta"
                          >
                            {b.label ?? b.custom_id}
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                  <button
                    type="button"
                    onClick={() => onDismissPending(item.id)}
                    className="rounded p-1 text-zinc-500 hover:bg-white/10 hover:text-zinc-200"
                    aria-label="Descartar pregunta pendiente"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <Input
                    value={liveAnswers[item.id] ?? ''}
                    onChange={(e) =>
                      setLiveAnswers((prev) => ({ ...prev, [item.id]: e.target.value }))
                    }
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') void handleLearnAndReply(item);
                    }}
                    placeholder="Escribe la respuesta exacta..."
                    className="min-w-[200px] flex-1"
                  />
                  <Button
                    variant="success"
                    size="md"
                    disabled={sendingPendingId === item.id || !(liveAnswers[item.id] ?? '').trim()}
                    onClick={() => void handleLearnAndReply(item)}
                  >
                    <Send className="h-3.5 w-3.5" />
                    {sendingPendingId === item.id ? 'Enviando...' : 'Enviar y Aprender'}
                  </Button>
                </div>
              </div>
            ))}
          </CardContent>
        )}
      </Card>

      {/* 4 Category Tabs: Trivia, Emoji, Película, Anime */}
      <Tabs
        value={activeCategory}
        onValueChange={(v) => {
          setActiveCategory(v as MinigameType);
          setEditingOriginalQ(null);
          setQuestionInput('');
          setAnswerInput('');
          setSearchQuery('');
        }}
        className="space-y-4"
      >
        <TabsList className="grid w-full grid-cols-2 sm:grid-cols-4">
          {CATEGORY_META.map((cat) => {
            const Icon = cat.icon;
            const count = Object.keys(dictionary[cat.id] ?? {}).length;
            return (
              <TabsTrigger key={cat.id} value={cat.id}>
                <Icon className="h-3.5 w-3.5 text-emerald-400" />
                {cat.label} ({count})
              </TabsTrigger>
            );
          })}
        </TabsList>

        {CATEGORY_META.map((cat) => {
          const cmd = commands.find((c) => c.id === cat.commandId);
          const override =
            cmd && scope === 'account' && activeAccount
              ? activeAccount.commandOverrides[cmd.id]
              : undefined;
          const effectiveEnabled = override?.enabled ?? cmd?.enabled ?? false;
          const effectiveText = override?.commandText ?? cmd?.commandText ?? cat.prefix;
          const effectiveInterval = override?.intervalSec ?? cmd?.intervalSec ?? 300;
          const nextTs = cmd ? getNearestCountdown(cmd.id) : undefined;

          return (
            <TabsContent key={cat.id} value={cat.id} className="space-y-4">
              {/* Command Schedule Control for this Minigame */}
              {cmd && (
                <Card className="flex flex-col gap-3 p-4 sm:flex-row sm:items-center sm:justify-between">
                  <div className="flex items-center gap-3">
                    <div className="flex h-9 w-9 items-center justify-center rounded-lg bg-[#00F5D4]/15 text-[#00F5D4] ring-1 ring-[#00F5D4]/35">
                      <Gamepad2 className="h-4 w-4" />
                    </div>
                    <div>
                      <div className="flex items-center gap-2">
                        <h4 className="text-sm font-semibold text-[#F4F0FF]">{cmd.name}</h4>
                        <code className="rounded bg-[#120E21] px-1.5 py-0.5 font-mono text-[11px] text-[#00F5D4]">
                          {effectiveText}
                        </code>
                      </div>
                      <p className="mt-0.5 flex items-center gap-2 font-mono text-[11px] tabular-nums text-zinc-400">
                        <Clock className="h-3 w-3 text-zinc-500" />
                        Cada {formatDuration(effectiveInterval)} · Próximo:{' '}
                        <span className={nextTs ? 'text-emerald-300' : 'text-zinc-500'}>
                          {formatCountdown(nextTs, nowMs)}
                        </span>
                      </p>
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    <Switch
                      checked={effectiveEnabled}
                      onCheckedChange={() => void onToggleCommand(cmd)}
                    />
                    <Button
                      variant="secondary"
                      size="sm"
                      disabled={runningCommandId === cmd.id || !activeAccount}
                      onClick={() => void onRunCommandNow(cmd, effectiveText)}
                    >
                      <Play className="h-3 w-3" />
                      {runningCommandId === cmd.id ? 'Ejecutando...' : 'Ejecutar'}
                    </Button>
                    <Button variant="outline" size="sm" onClick={() => onEditCommand(cmd)}>
                      <Edit3 className="h-3 w-3" />
                      Intervalo
                    </Button>
                  </div>
                </Card>
              )}

              {/* Quick Add / Edit Form */}
              <Card>
                <CardHeader className="pb-3">
                  <CardTitle className="text-xs font-semibold uppercase tracking-wider text-zinc-300">
                    {editingOriginalQ
                      ? `Editando entrada en ${cat.label}`
                      : `Agregar pregunta a ${cat.label}`}
                  </CardTitle>
                </CardHeader>
                <CardContent className="grid gap-3 md:grid-cols-[1.5fr_1fr_auto]">
                  <div className="space-y-1">
                    <Label>Pregunta o pista</Label>
                    <Input
                      value={questionInput}
                      onChange={(e) => setQuestionInput(e.target.value)}
                      placeholder={cat.placeholderQ}
                    />
                  </div>
                  <div className="space-y-1">
                    <Label>Respuesta exacta</Label>
                    <Input
                      value={answerInput}
                      onChange={(e) => setAnswerInput(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') void handleSaveEntry();
                      }}
                      placeholder={cat.placeholderA}
                    />
                  </div>
                  <div className="flex items-end gap-2">
                    <Button
                      variant="primary"
                      size="md"
                      disabled={savingEntry || !questionInput.trim() || !answerInput.trim()}
                      onClick={() => void handleSaveEntry()}
                    >
                      <Plus className="h-3.5 w-3.5" />
                      {editingOriginalQ ? 'Actualizar' : 'Agregar'}
                    </Button>
                    {editingOriginalQ && (
                      <Button
                        variant="outline"
                        size="md"
                        onClick={() => {
                          setEditingOriginalQ(null);
                          setQuestionInput('');
                          setAnswerInput('');
                        }}
                      >
                        Cancelar
                      </Button>
                    )}
                  </div>
                </CardContent>
              </Card>

              {/* Search & Saved Entries Table */}
              <Card>
                <CardHeader className="flex-row flex-wrap items-center justify-between gap-3 pb-3">
                  <div>
                    <CardTitle className="text-sm">
                      Base de conocimiento — {cat.label} ({filteredEntries.length})
                    </CardTitle>
                    <CardDescription>
                      Guardado en <code className="font-mono text-zinc-300">minigames-db.json</code>
                      .
                    </CardDescription>
                  </div>
                  <div className="relative w-full sm:w-64">
                    <Search className="pointer-events-none absolute left-2.5 top-2.5 h-3.5 w-3.5 text-zinc-500" />
                    <Input
                      value={searchQuery}
                      onChange={(e) => setSearchQuery(e.target.value)}
                      placeholder="Buscar pregunta o respuesta..."
                      className="pl-8"
                    />
                  </div>
                </CardHeader>
                <CardContent>
                  {loadingDict ? (
                    <p className="py-6 text-center text-xs text-zinc-500">Cargando diccionario...</p>
                  ) : filteredEntries.length === 0 ? (
                    <p className="rounded-lg border border-dashed border-white/10 py-6 text-center text-xs text-zinc-500">
                      No se encontraron entradas en {cat.label}.
                    </p>
                  ) : (
                    <div className="max-h-[420px] overflow-y-auto">
                      <table className="w-full text-left text-xs">
                        <thead>
                          <tr className="border-b border-white/10 text-[11px] uppercase tracking-wider text-zinc-400">
                            <th className="py-2 pr-3">Pregunta / Pista</th>
                            <th className="py-2 pr-3">Respuesta</th>
                            <th className="py-2 text-right">Acciones</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-white/5">
                          {filteredEntries.map(([q, a]) => (
                            <tr key={q} className="hover:bg-white/[0.02]">
                              <td className="py-2.5 pr-3 text-zinc-200">{q}</td>
                              <td className="py-2.5 pr-3 font-mono font-semibold text-emerald-300">
                                {a}
                              </td>
                              <td className="py-2.5 text-right">
                                <div className="inline-flex items-center gap-1">
                                  <Button
                                    variant="ghost"
                                    size="icon"
                                    className="h-7 w-7 text-zinc-400 hover:text-zinc-100"
                                    title="Editar"
                                    onClick={() => {
                                      setEditingOriginalQ(q);
                                      setQuestionInput(q);
                                      setAnswerInput(a);
                                    }}
                                  >
                                    <Edit3 className="h-3.5 w-3.5" />
                                  </Button>
                                  <Button
                                    variant="ghost"
                                    size="icon"
                                    className="h-7 w-7 text-zinc-500 hover:bg-rose-500/10 hover:text-rose-400"
                                    title="Eliminar"
                                    onClick={() => void handleDeleteEntry(q)}
                                  >
                                    <Trash2 className="h-3.5 w-3.5" />
                                  </Button>
                                </div>
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </CardContent>
              </Card>
            </TabsContent>
          );
        })}
      </Tabs>
    </div>
  );
}
