import { useState } from 'react';
import {
  DoorOpen,
  Edit3,
  Flag,
  Play,
  Shield,
  ShoppingBag,
  Sparkles,
  Swords,
  Trophy,
} from 'lucide-react';
import { toast } from 'sonner';
import { sotanoApi } from '../api';
import { Badge } from './ui/badge';
import { Button } from './ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from './ui/card';
import { Input } from './ui/input';
import { Label } from './ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from './ui/select';
import { Switch } from './ui/switch';
import type { BotCommand, PublicAccount } from '../types';

interface SotanoExtraSectionProps {
  commands: BotCommand[];
  accounts: PublicAccount[];
  defaultAccountId?: string | null;
  onToggleCommand: (cmd: BotCommand) => Promise<void>;
  onEditCommand: (cmd: BotCommand) => void;
}

export function SotanoExtraSection({
  commands,
  accounts,
  defaultAccountId,
  onToggleCommand,
  onEditCommand,
}: SotanoExtraSectionProps) {
  const [targetAccountId, setTargetAccountId] = useState<string>(
    defaultAccountId ?? accounts[0]?.id ?? '',
  );
  const [busyKey, setBusyKey] = useState<string | null>(null);

  // Shop quick input
  const [buyProductName, setBuyProductName] = useState('');

  // Admin casino quick inputs
  const [soloGame, setSoloGame] = useState('spaceman');
  const [toggleGame, setToggleGame] = useState('todos');
  const [toggleState, setToggleState] = useState<'on' | 'off'>('on');

  // Events quick inputs
  const [carreraMin, setCarreraMin] = useState('');
  const [carreraMax, setCarreraMax] = useState('');
  const [carreraPremio, setCarreraPremio] = useState('25000');
  const [supervivenciaPremio, setSupervivenciaPremio] = useState('50000');

  const resolvedAccountId =
    (targetAccountId && accounts.some((a) => a.id === targetAccountId)
      ? targetAccountId
      : defaultAccountId && accounts.some((a) => a.id === defaultAccountId)
        ? defaultAccountId
        : accounts[0]?.id) ?? '';

  const findCmd = (id: string) => commands.find((c) => c.id === id);

  const runNow = async (commandId: string, commandTextOverride?: string, label?: string) => {
    if (!resolvedAccountId) {
      toast.error('Crea al menos una cuenta en Inicio para ejecutar comandos');
      return;
    }
    setBusyKey(commandId);
    try {
      const res = await sotanoApi.runAccountCommandNow(
        resolvedAccountId,
        commandId,
        commandTextOverride,
      );
      toast.success(res.result.message || `${label ?? commandId} ejecutado correctamente`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : `Error ejecutando ${label ?? commandId}`);
    } finally {
      setBusyKey(null);
    }
  };

  const renderScheduleHeader = (id: string) => {
    const cmd = findCmd(id);
    if (!cmd) return null;
    return (
      <div className="flex items-center gap-1.5">
        <Button
          variant="ghost"
          size="icon"
          className="h-7 w-7 text-zinc-400 hover:text-zinc-100"
          onClick={() => onEditCommand(cmd)}
          title="Editar intervalo y programación"
        >
          <Edit3 className="h-3.5 w-3.5" />
        </Button>
        <Switch checked={cmd.enabled} onCheckedChange={() => void onToggleCommand(cmd)} />
      </div>
    );
  };

  const buildCarreraOverride = (): string => {
    const minTrim = carreraMin.trim();
    const maxTrim = carreraMax.trim();
    if (!minTrim && !maxTrim) return '*carrera';
    return `*carrera ${minTrim} ${maxTrim}`.trim();
  };

  return (
    <div className="space-y-5">
      {/* Execution Account Bar */}
      <Card className="flex flex-wrap items-center justify-between gap-3 p-3.5">
        <div>
          <p className="text-xs font-semibold text-zinc-100">
            Ejecución directa en SótanoBotAPP
          </p>
          <p className="text-[11px] text-zinc-400">
            Respeta el Mutex de la cuenta seleccionada y el modo simulación (dry-run).
          </p>
        </div>

        <div className="w-56">
          <Select
            value={resolvedAccountId}
            onValueChange={setTargetAccountId}
            disabled={accounts.length === 0}
          >
            <SelectTrigger>
              <SelectValue placeholder="Sin cuentas disponibles" />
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
      </Card>

      {/* Section 1: Tienda (*shop, *buy) */}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <ShoppingBag className="h-4 w-4 text-emerald-400" />
            Tienda — EL SÓTANO
          </CardTitle>
          <CardDescription>
            Consulta el catálogo o compra productos específicos en{' '}
            <code className="font-mono text-zinc-300">SótanoBotAPP</code>.
          </CardDescription>
        </CardHeader>
        <CardContent className="grid gap-4 md:grid-cols-2">
          {/* *shop */}
          <div className="flex flex-col justify-between gap-3 rounded-xl border border-white/10 bg-[#120E21] p-4">
            <div className="flex items-start justify-between gap-2">
              <div>
                <h4 className="text-xs font-semibold text-zinc-100">Tienda: Ver artículos</h4>
                <code className="mt-1 inline-block rounded bg-[#0F0C1B] px-1.5 py-0.5 font-mono text-[11px] text-emerald-300">
                  *shop
                </code>
              </div>
              {renderScheduleHeader('sotano-shop')}
            </div>

            <Button
              variant="secondary"
              size="sm"
              disabled={busyKey === 'sotano-shop' || !resolvedAccountId}
              onClick={() => void runNow('sotano-shop', '*shop', '*shop')}
            >
              <Play className="h-3.5 w-3.5" />
              {busyKey === 'sotano-shop' ? 'Ejecutando...' : 'Ejecutar ahora'}
            </Button>
          </div>

          {/* *buy <nombre> */}
          <div className="flex flex-col justify-between gap-3 rounded-xl border border-white/10 bg-[#120E21] p-4">
            <div className="flex items-start justify-between gap-2">
              <div>
                <h4 className="text-xs font-semibold text-zinc-100">Tienda: Comprar producto</h4>
                <code className="mt-1 inline-block rounded bg-[#0F0C1B] px-1.5 py-0.5 font-mono text-[11px] text-emerald-300">
                  *buy {buyProductName.trim() || '<nombre>'}
                </code>
              </div>
              {renderScheduleHeader('sotano-buy')}
            </div>

            <div className="flex gap-2">
              <Input
                value={buyProductName}
                onChange={(e) => setBuyProductName(e.target.value)}
                placeholder="Nombre del producto (ej. vip)"
              />
              <Button
                variant="primary"
                size="md"
                disabled={busyKey === 'sotano-buy' || !resolvedAccountId}
                onClick={() =>
                  void runNow(
                    'sotano-buy',
                    buyProductName.trim() ? `*buy ${buyProductName.trim()}` : '*buy',
                    '*buy',
                  )
                }
              >
                <Play className="h-3.5 w-3.5" />
                Ejecutar ahora
              </Button>
            </div>
          </div>
        </CardContent>
      </Card>

      {/* Section 2: Admin Casino (*juego solo, *juego on/off) */}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Shield className="h-4 w-4 text-amber-400" />
            Admin Casino
          </CardTitle>
          <CardDescription>
            Habilita un único juego o activa/desactiva mesas del casino al instante.
          </CardDescription>
        </CardHeader>
        <CardContent className="grid gap-4 md:grid-cols-2">
          {/* *juego solo <nombre> */}
          <div className="flex flex-col justify-between gap-3 rounded-xl border border-white/10 bg-[#120E21] p-4">
            <div className="flex items-start justify-between gap-2">
              <div>
                <h4 className="text-xs font-semibold text-zinc-100">Activar solo 1 juego</h4>
                <code className="mt-1 inline-block rounded bg-[#0F0C1B] px-1.5 py-0.5 font-mono text-[11px] text-amber-300">
                  *juego solo {soloGame}
                </code>
              </div>
              {renderScheduleHeader('sotano-juego-solo')}
            </div>

            <div className="flex gap-2">
              <div className="flex-1">
                <Select value={soloGame} onValueChange={setSoloGame}>
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="spaceman">spaceman</SelectItem>
                    <SelectItem value="blackjack">blackjack</SelectItem>
                    <SelectItem value="football">football</SelectItem>
                    <SelectItem value="ruleta">ruleta</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <Button
                variant="primary"
                size="md"
                disabled={busyKey === 'sotano-juego-solo' || !resolvedAccountId}
                onClick={() =>
                  void runNow('sotano-juego-solo', `*juego solo ${soloGame}`, '*juego solo')
                }
              >
                Aplicar ahora
              </Button>
            </div>
          </div>

          {/* *juego <nombre|todos> <on|off> */}
          <div className="flex flex-col justify-between gap-3 rounded-xl border border-white/10 bg-[#120E21] p-4">
            <div className="flex items-start justify-between gap-2">
              <div>
                <h4 className="text-xs font-semibold text-zinc-100">Activar / Desactivar juegos</h4>
                <code className="mt-1 inline-block rounded bg-[#0F0C1B] px-1.5 py-0.5 font-mono text-[11px] text-amber-300">
                  *juego {toggleGame} {toggleState}
                </code>
              </div>
              {renderScheduleHeader('sotano-juego-toggle')}
            </div>

            <div className="flex flex-wrap gap-2">
              <div className="min-w-[120px] flex-1">
                <Select value={toggleGame} onValueChange={setToggleGame}>
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="todos">todos</SelectItem>
                    <SelectItem value="spaceman">spaceman</SelectItem>
                    <SelectItem value="blackjack">blackjack</SelectItem>
                    <SelectItem value="football">football</SelectItem>
                    <SelectItem value="ruleta">ruleta</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <div className="w-24">
                <Select value={toggleState} onValueChange={(v) => setToggleState(v as 'on' | 'off')}>
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="on">on</SelectItem>
                    <SelectItem value="off">off</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <Button
                variant="primary"
                size="md"
                disabled={busyKey === 'sotano-juego-toggle' || !resolvedAccountId}
                onClick={() =>
                  void runNow(
                    'sotano-juego-toggle',
                    `*juego ${toggleGame} ${toggleState}`,
                    '*juego',
                  )
                }
              >
                Aplicar ahora
              </Button>
            </div>
          </div>
        </CardContent>
      </Card>

      {/* Section 3: Eventos y Torneos */}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Trophy className="h-4 w-4 text-indigo-400" />
            Eventos y Torneos
          </CardTitle>
          <CardDescription>
            Lanza carreras, puertas misteriosas o torneos eliminatorios manualmente o por horario.
            Cualquier botón no reconocido se captura automáticamente en Terminal 3.
          </CardDescription>
        </CardHeader>
        <CardContent className="grid gap-4 md:grid-cols-2">
          {/* *carrera [min] [max] */}
          <div className="flex flex-col justify-between gap-3 rounded-xl border border-white/10 bg-[#120E21] p-4">
            <div className="flex items-start justify-between gap-2">
              <div>
                <div className="flex items-center gap-1.5">
                  <Flag className="h-3.5 w-3.5 text-indigo-400" />
                  <h4 className="text-xs font-semibold text-zinc-100">
                    Carrera con apuestas (x5)
                  </h4>
                </div>
                <code className="mt-1 inline-block rounded bg-[#0F0C1B] px-1.5 py-0.5 font-mono text-[11px] text-indigo-300">
                  {buildCarreraOverride()}
                </code>
              </div>
              {renderScheduleHeader('sotano-carrera')}
            </div>

            <div className="grid grid-cols-2 gap-2">
              <div className="space-y-1">
                <Label>Mínimo opcional [min]</Label>
                <Input
                  type="number"
                  min={1}
                  value={carreraMin}
                  onChange={(e) => setCarreraMin(e.target.value)}
                  placeholder="vacío = sin límite"
                  className="font-mono tabular-nums"
                />
              </div>
              <div className="space-y-1">
                <Label>Máximo opcional [max]</Label>
                <Input
                  type="number"
                  min={1}
                  value={carreraMax}
                  onChange={(e) => setCarreraMax(e.target.value)}
                  placeholder="vacío = sin límite"
                  className="font-mono tabular-nums"
                />
              </div>
            </div>

            <Button
              variant="primary"
              size="sm"
              disabled={busyKey === 'sotano-carrera' || !resolvedAccountId}
              onClick={() => void runNow('sotano-carrera', buildCarreraOverride(), '*carrera')}
            >
              <Play className="h-3.5 w-3.5" />
              Lanzar ahora
            </Button>
          </div>

          {/* *carrerapremio <premio> */}
          <div className="flex flex-col justify-between gap-3 rounded-xl border border-white/10 bg-[#120E21] p-4">
            <div className="flex items-start justify-between gap-2">
              <div>
                <div className="flex items-center gap-1.5">
                  <Sparkles className="h-3.5 w-3.5 text-amber-400" />
                  <h4 className="text-xs font-semibold text-zinc-100">
                    Admin: Carrera GRATIS
                  </h4>
                  <Badge tone="warning" className="text-[10px]">
                    Admin
                  </Badge>
                </div>
                <code className="mt-1 inline-block rounded bg-[#0F0C1B] px-1.5 py-0.5 font-mono text-[11px] text-indigo-300">
                  *carrerapremio {carreraPremio.trim() || '<premio>'}
                </code>
              </div>
              {renderScheduleHeader('sotano-carrera-premio')}
            </div>

            <div className="space-y-1">
              <Label>Premio (&lt;premio&gt;)</Label>
              <Input
                type="number"
                min={1}
                value={carreraPremio}
                onChange={(e) => setCarreraPremio(e.target.value)}
                className="font-mono tabular-nums"
              />
            </div>

            <Button
              variant="primary"
              size="sm"
              disabled={busyKey === 'sotano-carrera-premio' || !resolvedAccountId}
              onClick={() =>
                void runNow(
                  'sotano-carrera-premio',
                  `*carrerapremio ${carreraPremio.trim()}`,
                  '*carrerapremio',
                )
              }
            >
              <Play className="h-3.5 w-3.5" />
              Lanzar ahora
            </Button>
          </div>

          {/* *puertas */}
          <div className="flex flex-col justify-between gap-3 rounded-xl border border-white/10 bg-[#120E21] p-4">
            <div className="flex items-start justify-between gap-2">
              <div>
                <div className="flex items-center gap-1.5">
                  <DoorOpen className="h-3.5 w-3.5 text-emerald-400" />
                  <h4 className="text-xs font-semibold text-zinc-100">
                    Las 20 Puertas Misteriosas
                  </h4>
                </div>
                <code className="mt-1 inline-block rounded bg-[#0F0C1B] px-1.5 py-0.5 font-mono text-[11px] text-indigo-300">
                  *puertas
                </code>
              </div>
              {renderScheduleHeader('sotano-puertas')}
            </div>

            <p className="text-[11px] text-zinc-400">
              Inicia el evento de puertas y captura cualquier botón desconocido en Terminal 3.
            </p>

            <Button
              variant="primary"
              size="sm"
              disabled={busyKey === 'sotano-puertas' || !resolvedAccountId}
              onClick={() => void runNow('sotano-puertas', '*puertas', '*puertas')}
            >
              <Play className="h-3.5 w-3.5" />
              Lanzar ahora
            </Button>
          </div>

          {/* *supervivencia <premio> */}
          <div className="flex flex-col justify-between gap-3 rounded-xl border border-white/10 bg-[#120E21] p-4">
            <div className="flex items-start justify-between gap-2">
              <div>
                <div className="flex items-center gap-1.5">
                  <Swords className="h-3.5 w-3.5 text-rose-400" />
                  <h4 className="text-xs font-semibold text-zinc-100">
                    Torneo: Puertas Eliminatorias
                  </h4>
                </div>
                <code className="mt-1 inline-block rounded bg-[#0F0C1B] px-1.5 py-0.5 font-mono text-[11px] text-indigo-300">
                  *supervivencia {supervivenciaPremio.trim() || '<premio>'}
                </code>
              </div>
              {renderScheduleHeader('sotano-supervivencia')}
            </div>

            <div className="space-y-1">
              <Label>Premio del torneo (&lt;premio&gt;)</Label>
              <Input
                type="number"
                min={1}
                value={supervivenciaPremio}
                onChange={(e) => setSupervivenciaPremio(e.target.value)}
                className="font-mono tabular-nums"
              />
            </div>

            <Button
              variant="primary"
              size="sm"
              disabled={busyKey === 'sotano-supervivencia' || !resolvedAccountId}
              onClick={() =>
                void runNow(
                  'sotano-supervivencia',
                  `*supervivencia ${supervivenciaPremio.trim()}`,
                  '*supervivencia',
                )
              }
            >
              <Play className="h-3.5 w-3.5" />
              Lanzar ahora
            </Button>
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
