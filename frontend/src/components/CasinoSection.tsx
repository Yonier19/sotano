import { useEffect, useState } from 'react';
import {
  Bomb,
  Clock,
  Dices,
  Disc3,
  Edit3,
  Gamepad2,
  Hand,
  ListChecks,
  Rocket,
  Save,
  ShieldAlert,
  Spade,
  Sparkles,
  Trophy,
} from 'lucide-react';
import { toast } from 'sonner';
import { sotanoApi } from '../api';
import { Button } from './ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from './ui/card';
import { Input } from './ui/input';
import { Label } from './ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from './ui/select';
import { Switch } from './ui/switch';
import type { BotCommand, CasinoConfig, FootballChoice, RuletaBetType } from '../types';

const CASINO_MIN_BET = 10;
const CASINO_MAX_BET = 75_000;

interface CasinoSectionProps {
  casino: CasinoConfig | null;
  commands: BotCommand[];
  onToggleGameCommand: (cmd: BotCommand) => Promise<void>;
  onEditCommand: (cmd: BotCommand) => void;
}

function parseCsv(raw: string): string[] {
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

export function CasinoSection({
  casino,
  commands,
  onToggleGameCommand,
  onEditCommand,
}: CasinoSectionProps) {
  const [draft, setDraft] = useState<CasinoConfig | null>(casino);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (casino) setDraft(casino);
  }, [casino]);

  if (!draft) return null;

  const findGameCmd = (id: 'spaceman' | 'blackjack' | 'football' | 'ruleta') =>
    commands.find((c) => c.id === id);

  const betInvalid =
    !Number.isInteger(draft.betAmount) ||
    draft.betAmount < CASINO_MIN_BET ||
    draft.betAmount > CASINO_MAX_BET ||
    draft.betAmount > draft.maxBet;

  const handleSave = async () => {
    if (betInvalid) {
      toast.error(
        `La apuesta debe ser un entero entre ${CASINO_MIN_BET} y ${Math.min(CASINO_MAX_BET, draft.maxBet).toLocaleString()} Sotcoins`,
      );
      return;
    }
    setSaving(true);
    try {
      await sotanoApi.updateCasinoConfig(draft);
      toast.success('Configuración de Casino — EL SÓTANO guardada');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Error guardando casino');
    } finally {
      setSaving(false);
    }
  };

  const renderHeaderControls = (id: 'spaceman' | 'blackjack' | 'football' | 'ruleta') => {
    const cmd = findGameCmd(id);
    if (!cmd) return null;
    return (
      <div className="flex items-center gap-2">
        <Button
          variant="ghost"
          size="icon"
          className="h-7 w-7 text-zinc-400 hover:text-zinc-100"
          onClick={() => onEditCommand(cmd)}
          title="Editar intervalo"
        >
          <Edit3 className="h-3.5 w-3.5" />
        </Button>
        <Switch checked={cmd.enabled} onCheckedChange={() => void onToggleGameCommand(cmd)} />
      </div>
    );
  };

  return (
    <div className="space-y-4">
      {/* Global Casino Parameters */}
      <Card>
        <CardHeader className="flex-row flex-wrap items-center justify-between gap-3">
          <div className="space-y-0.5">
            <CardTitle className="flex items-center gap-2">
              <Dices className="h-4 w-4 text-indigo-400" />
              Casino — EL SÓTANO
            </CardTitle>
            <CardDescription>
              SótanoBotAPP (prefijo <code className="font-mono text-indigo-300">*</code> • rango
              estricto <span className="font-mono tabular-nums">10–75,000</span> Sotcoins).
            </CardDescription>
          </div>
          <Button variant="primary" disabled={saving || betInvalid} onClick={handleSave}>
            <Save className="h-3.5 w-3.5" />
            {saving ? 'Guardando...' : 'Guardar Casino'}
          </Button>
        </CardHeader>

        <CardContent className="grid gap-4 md:grid-cols-3">
          <div className="space-y-2 rounded-lg border border-white/5 bg-[#120E21] p-3">
            <div className="flex items-center justify-between">
              <Label>Apuesta (Sotcoins)</Label>
              <span className="font-mono text-xs font-semibold tabular-nums text-indigo-300">
                {draft.betAmount.toLocaleString()}
              </span>
            </div>
            <input
              type="range"
              min={CASINO_MIN_BET}
              max={Math.min(CASINO_MAX_BET, draft.maxBet)}
              step={10}
              value={Math.min(Math.max(draft.betAmount, CASINO_MIN_BET), CASINO_MAX_BET)}
              onChange={(e) => setDraft({ ...draft, betAmount: Number(e.target.value) })}
              className="w-full accent-[#FF477E]"
            />
            <Input
              type="number"
              min={CASINO_MIN_BET}
              max={CASINO_MAX_BET}
              value={draft.betAmount}
              onChange={(e) => setDraft({ ...draft, betAmount: Number(e.target.value) || 0 })}
              className={betInvalid ? 'border-rose-500 font-mono tabular-nums' : 'font-mono tabular-nums'}
            />
            {betInvalid && (
              <p className="flex items-center gap-1 text-[11px] text-rose-400">
                <ShieldAlert className="h-3 w-3" /> Rango permitido: 10 – 75,000
              </p>
            )}
          </div>

          <div className="space-y-1.5 rounded-lg border border-white/5 bg-[#120E21] p-3">
            <Label htmlFor="casino-stoploss">Stop-Loss (0 = desactivado)</Label>
            <Input
              id="casino-stoploss"
              type="number"
              min={0}
              value={draft.stopLossLimit}
              onChange={(e) =>
                setDraft({ ...draft, stopLossLimit: Math.max(0, Number(e.target.value) || 0) })
              }
              className="font-mono tabular-nums"
            />
            <p className="text-[11px] text-zinc-500">
              Detiene apuestas si el balance o saldo <code className="font-mono">*bal</code> cae por
              debajo del límite.
            </p>
          </div>

          <div className="space-y-1.5 rounded-lg border border-white/5 bg-[#120E21] p-3">
            <Label htmlFor="casino-cooldown">Cooldown entre juegos distintos (s)</Label>
            <Input
              id="casino-cooldown"
              type="number"
              min={0}
              value={draft.cooldownBetweenGamesSec}
              onChange={(e) =>
                setDraft({
                  ...draft,
                  cooldownBetweenGamesSec: Math.max(0, Number(e.target.value) || 0),
                })
              }
              className="font-mono tabular-nums"
            />
            <p className="text-[11px] text-zinc-500">
              Mutex activo por cuenta: nunca se superponen dos juegos.
            </p>
          </div>
        </CardContent>
      </Card>

      {/* 4 Casino Game Cards */}
      <div className="grid gap-4 lg:grid-cols-2">
        {/* Spaceman */}
        <Card className="p-4 space-y-3">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Rocket className="h-4 w-4 text-indigo-400" />
              <h4 className="text-sm font-semibold text-zinc-100">Spaceman</h4>
              <code className="rounded bg-[#120E21] px-1.5 py-0.5 font-mono text-[11px] text-indigo-300">
                *spaceman {draft.betAmount}
              </code>
            </div>
            {renderHeaderControls('spaceman')}
          </div>

          <div className="grid gap-2.5 sm:grid-cols-2">
            <div className="space-y-1">
              <Label>Multiplicador objetivo (x)</Label>
              <Input
                type="number"
                step={0.05}
                min={1.01}
                value={draft.spaceman.targetMultiplier}
                onChange={(e) =>
                  setDraft({
                    ...draft,
                    spaceman: {
                      ...draft.spaceman,
                      targetMultiplier: Math.max(1.01, Number(e.target.value) || 1.5),
                    },
                  })
                }
                className="font-mono tabular-nums"
              />
            </div>
            <div className="space-y-1">
              <Label>cashoutCustomId (opcional)</Label>
              <Input
                value={draft.spaceman.cashoutCustomId}
                onChange={(e) =>
                  setDraft({
                    ...draft,
                    spaceman: { ...draft.spaceman, cashoutCustomId: e.target.value },
                  })
                }
                placeholder="ej. spaceman:cashout"
                className="font-mono"
              />
            </div>
          </div>

          <div className="space-y-1">
            <Label>Palabras clave botón retiro (coma)</Label>
            <Input
              value={draft.spaceman.cashoutButtonKeywords.join(', ')}
              onChange={(e) =>
                setDraft({
                  ...draft,
                  spaceman: {
                    ...draft.spaceman,
                    cashoutButtonKeywords: parseCsv(e.target.value),
                  },
                })
              }
            />
          </div>
        </Card>

        {/* Blackjack */}
        <Card className="p-4 space-y-3">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Spade className="h-4 w-4 text-emerald-400" />
              <h4 className="text-sm font-semibold text-zinc-100">Blackjack</h4>
              <code className="rounded bg-[#120E21] px-1.5 py-0.5 font-mono text-[11px] text-indigo-300">
                *blackjack {draft.betAmount}
              </code>
            </div>
            {renderHeaderControls('blackjack')}
          </div>

          <div className="grid gap-2.5 sm:grid-cols-2">
            <div className="space-y-1">
              <Label>Plantarse en (standOn)</Label>
              <Input
                type="number"
                min={12}
                max={21}
                value={draft.blackjack.standOn}
                onChange={(e) =>
                  setDraft({
                    ...draft,
                    blackjack: {
                      ...draft.blackjack,
                      standOn: Math.min(21, Math.max(12, Number(e.target.value) || 17)),
                    },
                  })
                }
                className="font-mono tabular-nums"
              />
            </div>
            <div className="flex items-end">
              <div className="flex h-8 w-full items-center justify-between rounded-lg border border-white/10 bg-[#0F0C1B] px-3">
                <span className="text-xs text-zinc-300">Estrategia básica</span>
                <Switch
                  checked={draft.blackjack.useBasicStrategy}
                  onCheckedChange={(checked) =>
                    setDraft({
                      ...draft,
                      blackjack: { ...draft.blackjack, useBasicStrategy: checked },
                    })
                  }
                />
              </div>
            </div>
          </div>

          <div className="grid gap-2.5 sm:grid-cols-2">
            <div className="space-y-1">
              <Label>hitCustomId (prioritario)</Label>
              <Input
                value={draft.blackjack.hitCustomId}
                onChange={(e) =>
                  setDraft({
                    ...draft,
                    blackjack: { ...draft.blackjack, hitCustomId: e.target.value },
                  })
                }
                placeholder="opcional"
                className="font-mono"
              />
            </div>
            <div className="space-y-1">
              <Label>standCustomId (prioritario)</Label>
              <Input
                value={draft.blackjack.standCustomId}
                onChange={(e) =>
                  setDraft({
                    ...draft,
                    blackjack: { ...draft.blackjack, standCustomId: e.target.value },
                  })
                }
                placeholder="opcional"
                className="font-mono"
              />
            </div>
          </div>

          <div className="grid gap-2.5 sm:grid-cols-2">
            <div className="space-y-1">
              <Label>Keywords Pedir</Label>
              <Input
                value={draft.blackjack.hitKeywords.join(', ')}
                onChange={(e) =>
                  setDraft({
                    ...draft,
                    blackjack: { ...draft.blackjack, hitKeywords: parseCsv(e.target.value) },
                  })
                }
              />
            </div>
            <div className="space-y-1">
              <Label>Keywords Plantarse</Label>
              <Input
                value={draft.blackjack.standKeywords.join(', ')}
                onChange={(e) =>
                  setDraft({
                    ...draft,
                    blackjack: { ...draft.blackjack, standKeywords: parseCsv(e.target.value) },
                  })
                }
              />
            </div>
          </div>
        </Card>

        {/* Football Studio */}
        <Card className="p-4 space-y-3">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Trophy className="h-4 w-4 text-amber-400" />
              <h4 className="text-sm font-semibold text-zinc-100">Football Studio</h4>
              <code className="rounded bg-[#120E21] px-1.5 py-0.5 font-mono text-[11px] text-indigo-300">
                *football {draft.betAmount}
              </code>
            </div>
            {renderHeaderControls('football')}
          </div>

          <div className="grid gap-2.5 sm:grid-cols-2">
            <div className="space-y-1">
              <Label>Elección</Label>
              <Select
                value={draft.football.choice}
                onValueChange={(val) =>
                  setDraft({
                    ...draft,
                    football: { ...draft.football, choice: val as FootballChoice },
                  })
                }
              >
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="local">Local</SelectItem>
                  <SelectItem value="visitante">Visitante</SelectItem>
                  <SelectItem value="empate">Empate</SelectItem>
                  <SelectItem value="random">Aleatorio</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <div className="flex items-end">
              <div className="flex h-8 w-full items-center justify-between rounded-lg border border-white/10 bg-[#0F0C1B] px-3">
                <span className="text-xs text-zinc-300">Como argumento</span>
                <Switch
                  checked={draft.football.useCommandArg}
                  onCheckedChange={(checked) =>
                    setDraft({
                      ...draft,
                      football: { ...draft.football, useCommandArg: checked },
                    })
                  }
                />
              </div>
            </div>
          </div>

          <div className="grid gap-2 sm:grid-cols-3">
            <div className="space-y-1">
              <Label>Local</Label>
              <Input
                value={draft.football.buttonKeywords.local.join(', ')}
                onChange={(e) =>
                  setDraft({
                    ...draft,
                    football: {
                      ...draft.football,
                      buttonKeywords: {
                        ...draft.football.buttonKeywords,
                        local: parseCsv(e.target.value),
                      },
                    },
                  })
                }
              />
            </div>
            <div className="space-y-1">
              <Label>Visitante</Label>
              <Input
                value={draft.football.buttonKeywords.visitante.join(', ')}
                onChange={(e) =>
                  setDraft({
                    ...draft,
                    football: {
                      ...draft.football,
                      buttonKeywords: {
                        ...draft.football.buttonKeywords,
                        visitante: parseCsv(e.target.value),
                      },
                    },
                  })
                }
              />
            </div>
            <div className="space-y-1">
              <Label>Empate</Label>
              <Input
                value={draft.football.buttonKeywords.empate.join(', ')}
                onChange={(e) =>
                  setDraft({
                    ...draft,
                    football: {
                      ...draft.football,
                      buttonKeywords: {
                        ...draft.football.buttonKeywords,
                        empate: parseCsv(e.target.value),
                      },
                    },
                  })
                }
              />
            </div>
          </div>
        </Card>

        {/* Ruleta */}
        <Card className="p-4 space-y-3">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Disc3 className="h-4 w-4 text-rose-400" />
              <h4 className="text-sm font-semibold text-zinc-100">Ruleta</h4>
              <code className="rounded bg-[#120E21] px-1.5 py-0.5 font-mono text-[11px] text-indigo-300">
                *ruleta {draft.betAmount}
              </code>
            </div>
            {renderHeaderControls('ruleta')}
          </div>

          <div className="grid gap-2.5 sm:grid-cols-2">
            <div className="space-y-1">
              <Label>Tipo de apuesta</Label>
              <Select
                value={draft.ruleta.betType}
                onValueChange={(val) =>
                  setDraft({
                    ...draft,
                    ruleta: { ...draft.ruleta, betType: val as RuletaBetType },
                  })
                }
              >
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="rojo">Rojo</SelectItem>
                  <SelectItem value="negro">Negro</SelectItem>
                  <SelectItem value="verde">Verde</SelectItem>
                  <SelectItem value="par">Par</SelectItem>
                  <SelectItem value="impar">Impar</SelectItem>
                  <SelectItem value="custom">Personalizado</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <div className="flex items-end">
              <div className="flex h-8 w-full items-center justify-between rounded-lg border border-white/10 bg-[#0F0C1B] px-3">
                <span className="text-xs text-zinc-300">Usar botones</span>
                <Switch
                  checked={draft.ruleta.useButtons}
                  onCheckedChange={(checked) =>
                    setDraft({
                      ...draft,
                      ruleta: { ...draft.ruleta, useButtons: checked },
                    })
                  }
                />
              </div>
            </div>
          </div>

          {draft.ruleta.betType === 'custom' && (
            <div className="space-y-1">
              <Label>Argumento personalizado (customArg)</Label>
              <Input
                value={draft.ruleta.customArg}
                onChange={(e) =>
                  setDraft({
                    ...draft,
                    ruleta: { ...draft.ruleta, customArg: e.target.value },
                  })
                }
                placeholder="ej. 17, 1-12"
                className="font-mono"
              />
            </div>
          )}

          <div className="grid gap-2 sm:grid-cols-2">
            <div className="grid grid-cols-2 gap-1.5">
              <Input
                value={draft.ruleta.buttonKeywords.rojo.join(', ')}
                onChange={(e) =>
                  setDraft({
                    ...draft,
                    ruleta: {
                      ...draft.ruleta,
                      buttonKeywords: {
                        ...draft.ruleta.buttonKeywords,
                        rojo: parseCsv(e.target.value),
                      },
                    },
                  })
                }
                placeholder="rojo"
              />
              <Input
                value={draft.ruleta.buttonKeywords.negro.join(', ')}
                onChange={(e) =>
                  setDraft({
                    ...draft,
                    ruleta: {
                      ...draft.ruleta,
                      buttonKeywords: {
                        ...draft.ruleta.buttonKeywords,
                        negro: parseCsv(e.target.value),
                      },
                    },
                  })
                }
                placeholder="negro"
              />
            </div>
            <div className="grid grid-cols-2 gap-1.5">
              <Input
                value={draft.ruleta.buttonKeywords.par.join(', ')}
                onChange={(e) =>
                  setDraft({
                    ...draft,
                    ruleta: {
                      ...draft.ruleta,
                      buttonKeywords: {
                        ...draft.ruleta.buttonKeywords,
                        par: parseCsv(e.target.value),
                      },
                    },
                  })
                }
                placeholder="par"
              />
              <Input
                value={draft.ruleta.buttonKeywords.impar.join(', ')}
                onChange={(e) =>
                  setDraft({
                    ...draft,
                    ruleta: {
                      ...draft.ruleta,
                      buttonKeywords: {
                        ...draft.ruleta.buttonKeywords,
                        impar: parseCsv(e.target.value),
                      },
                    },
                  })
                }
                placeholder="impar"
              />
            </div>
          </div>
        </Card>
      </div>

      {/* Additional SótanoBot Casino & Games (*juegos, *buscaminas, *slots, *dados, *ppt) */}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Gamepad2 className="h-4 w-4 text-[#00F5D4]" />
            Juegos Adicionales — SótanoBot
          </CardTitle>
          <CardDescription>
            Desactivados por defecto para no apostar monedas automáticamente. Edita cada comando para
            ajustar apuesta, opción (<code className="font-mono text-[#00F5D4]">piedra/papel/tijera</code>)
            o intervalo.
          </CardDescription>
        </CardHeader>
        <CardContent className="grid gap-3 md:grid-cols-2 lg:grid-cols-3">
          {(
            [
              {
                id: 'sotano-juegos',
                title: 'Consultar Juegos',
                subtitle: 'Consulta los juegos de casino activos hoy',
                badge: 'Info',
                icon: ListChecks,
                color: 'text-[#00F5D4]',
              },
              {
                id: 'sotano-buscaminas',
                title: 'Buscaminas',
                subtitle: 'Encuentra diamantes y evita minas (máx. 50,000)',
                badge: '1h · 3605s',
                icon: Bomb,
                color: 'text-rose-400',
              },
              {
                id: 'sotano-slots',
                title: 'Slots',
                subtitle: 'Máquina tragamonedas con apuesta configurable',
                badge: '5m · 305s',
                icon: Sparkles,
                color: 'text-amber-300',
              },
              {
                id: 'sotano-dados',
                title: 'Dados',
                subtitle: 'Duelo de dados con apuesta configurable',
                badge: '5m · 305s',
                icon: Dices,
                color: 'text-indigo-300',
              },
              {
                id: 'sotano-ppt',
                title: 'Piedra, Papel o Tijera',
                subtitle: 'Duelo *ppt <piedra/papel/tijera> <apuesta>',
                badge: '5m · 305s',
                icon: Hand,
                color: 'text-[#FF85AA]',
              },
            ] as const
          ).map((meta) => {
            const cmd = commands.find((c) => c.id === meta.id);
            if (!cmd) return null;
            const Icon = meta.icon;
            return (
              <div
                key={meta.id}
                className="flex flex-col justify-between gap-2.5 rounded-xl border border-white/10 bg-[#120E21] p-3.5"
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5">
                      <Icon className={`h-3.5 w-3.5 shrink-0 ${meta.color}`} />
                      <h4 className="truncate text-xs font-semibold text-[#F4F0FF]">{meta.title}</h4>
                    </div>
                    <p className="mt-1 text-[11px] text-[#A699C9]">{meta.subtitle}</p>
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    <Button
                      variant="ghost"
                      size="icon"
                      className="h-7 w-7 text-zinc-400 hover:text-zinc-100"
                      onClick={() => onEditCommand(cmd)}
                      title="Editar comando, apuesta o intervalo"
                    >
                      <Edit3 className="h-3.5 w-3.5" />
                    </Button>
                    <Switch
                      checked={cmd.enabled}
                      onCheckedChange={() => void onToggleGameCommand(cmd)}
                    />
                  </div>
                </div>

                <div className="flex items-center justify-between gap-2 pt-1 text-[10px]">
                  <code className="truncate rounded bg-[#0F0C1B] px-1.5 py-0.5 font-mono text-[#00F5D4]">
                    {cmd.commandText}
                  </code>
                  <span className="inline-flex shrink-0 items-center gap-1 rounded-full border border-white/10 bg-[#1A162B] px-2 py-0.5 font-mono text-[#C8BCE6]">
                    <Clock className="h-2.5 w-2.5 text-[#FF477E]" />
                    {cmd.intervalSec}s · {meta.badge}
                  </span>
                </div>
              </div>
            );
          })}
        </CardContent>
      </Card>
    </div>
  );
}
