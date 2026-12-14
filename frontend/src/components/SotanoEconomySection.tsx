import { useEffect, useState } from 'react';
import {
  Briefcase,
  CalendarCheck,
  Clock,
  Coins,
  Edit3,
  Gift,
  Landmark,
  Save,
  Wallet,
} from 'lucide-react';
import { toast } from 'sonner';
import { sotanoApi } from '../api';
import { Button } from './ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from './ui/card';
import { Input } from './ui/input';
import { Label } from './ui/label';
import { Switch } from './ui/switch';
import type { BotCommand, ScheduleSnapshot, SotanoEconomyConfig } from '../types';

const ECONOMY_IDS = [
  'sotano-work',
  'sotano-daily',
  'sotano-cofre',
  'sotano-dep',
  'sotano-bal',
] as const;

type EconomyCommandId = (typeof ECONOMY_IDS)[number];

const ECONOMY_META: Record<
  EconomyCommandId,
  { label: string; description: string; icon: typeof Coins }
> = {
  'sotano-work': {
    label: '*work',
    description: 'Trabajar en EL SÓTANO y sumar ganancias',
    icon: Briefcase,
  },
  'sotano-daily': {
    label: '*daily',
    description: 'Recompensa diaria cada 24h',
    icon: CalendarCheck,
  },
  'sotano-cofre': {
    label: '*cofre',
    description: 'Abrir Cofre Misterioso',
    icon: Gift,
  },
  'sotano-dep': {
    label: '*dep',
    description: 'Depósito total o excedente sobre reserva',
    icon: Landmark,
  },
  'sotano-bal': {
    label: '*bal',
    description: 'Saldo Cartera/Banco/Total y stop-loss',
    icon: Wallet,
  },
};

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

interface SotanoEconomySectionProps {
  economy: SotanoEconomyConfig | null;
  commands: BotCommand[];
  nextRunTimestamps: ScheduleSnapshot;
  nowMs: number;
  selectedAccountId?: string;
  onToggleCommand: (cmd: BotCommand) => Promise<void>;
  onEditCommand: (cmd: BotCommand) => void;
}

export function SotanoEconomySection({
  economy,
  commands,
  nextRunTimestamps,
  nowMs,
  selectedAccountId,
  onToggleCommand,
  onEditCommand,
}: SotanoEconomySectionProps) {
  const [draft, setDraft] = useState<SotanoEconomyConfig | null>(economy);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (economy) setDraft(economy);
  }, [economy]);

  if (!draft) return null;

  const getNearestCountdown = (commandId: string): number | undefined => {
    if (selectedAccountId) return nextRunTimestamps[selectedAccountId]?.[commandId];
    let earliest: number | undefined;
    for (const byCmd of Object.values(nextRunTimestamps)) {
      const ts = byCmd[commandId];
      if (ts !== undefined && (earliest === undefined || ts < earliest)) earliest = ts;
    }
    return earliest;
  };

  const handleSave = async () => {
    setSaving(true);
    try {
      await sotanoApi.updateSotanoEconomyConfig(draft);
      toast.success('Configuración de Economía — EL SÓTANO guardada');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Error guardando economía');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-4">
      <Card>
        <CardHeader className="flex-row flex-wrap items-center justify-between gap-3">
          <div className="space-y-0.5">
            <CardTitle className="flex items-center gap-2">
              <Coins className="h-4 w-4 text-emerald-400" />
              Economía — EL SÓTANO
            </CardTitle>
            <CardDescription>
              Auto-depósito y reserva de cartera para los comandos de{' '}
              <code className="font-mono text-zinc-300">SótanoBotAPP</code>.
            </CardDescription>
          </div>
          <Button variant="success" disabled={saving} onClick={handleSave}>
            <Save className="h-3.5 w-3.5" />
            {saving ? 'Guardando...' : 'Guardar Economía'}
          </Button>
        </CardHeader>

        <CardContent className="grid gap-4 sm:grid-cols-2">
          <div className="flex items-center justify-between gap-3 rounded-lg border border-white/5 bg-[#120E21] px-3.5 py-2.5">
            <div>
              <p className="text-xs font-medium text-zinc-100">Auto-depósito tras ganancias</p>
              <p className="text-[11px] text-zinc-400">
                Encadena <code className="font-mono text-emerald-300">*dep</code> tras{' '}
                <code className="font-mono">*work</code>, <code className="font-mono">*daily</code>{' '}
                o <code className="font-mono">*cofre</code>.
              </p>
            </div>
            <Switch
              checked={draft.autoDepositEnabled}
              onCheckedChange={(checked) => setDraft({ ...draft, autoDepositEnabled: checked })}
            />
          </div>

          <div className="space-y-1.5 rounded-lg border border-white/5 bg-[#120E21] px-3.5 py-2.5">
            <Label htmlFor="eco-reserve">Reserva de cartera para casino (keepWalletReserve)</Label>
            <Input
              id="eco-reserve"
              type="number"
              min={0}
              value={draft.keepWalletReserve}
              onChange={(e) =>
                setDraft({
                  ...draft,
                  keepWalletReserve: Math.max(0, Number(e.target.value) || 0),
                })
              }
              className="font-mono tabular-nums"
            />
            <p className="text-[11px] text-zinc-500">
              0 envía <code className="font-mono">*dep all</code>; &gt;0 deposita solo el excedente.
            </p>
          </div>
        </CardContent>
      </Card>

      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-5">
        {ECONOMY_IDS.map((id) => {
          const cmd = commands.find((c) => c.id === id);
          if (!cmd) return null;
          const meta = ECONOMY_META[id];
          const Icon = meta.icon;
          const nextTs = getNearestCountdown(id);

          return (
            <Card
              key={id}
              className={`flex flex-col justify-between p-4 transition-colors ${
                cmd.enabled ? 'hover:border-white/20' : 'opacity-75'
              }`}
            >
              <div>
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <Icon className="h-4 w-4 text-emerald-400" />
                    <code className="font-mono text-xs font-semibold text-zinc-100">
                      {meta.label}
                    </code>
                  </div>
                  <Switch checked={cmd.enabled} onCheckedChange={() => void onToggleCommand(cmd)} />
                </div>
                <p className="mt-2 text-[11px] leading-snug text-zinc-400">{meta.description}</p>
              </div>

              <div className="mt-4 space-y-2">
                <div className="flex items-center justify-between rounded-lg border border-white/5 bg-[#120E21] px-2.5 py-1.5 font-mono text-[11px] tabular-nums">
                  <span className="flex items-center gap-1 text-zinc-300">
                    <Clock className="h-3 w-3 text-zinc-500" />
                    {formatDuration(cmd.intervalSec)}
                  </span>
                  <span className={nextTs ? 'font-semibold text-emerald-300' : 'text-zinc-500'}>
                    {formatCountdown(nextTs, nowMs)}
                  </span>
                </div>

                <Button
                  variant="outline"
                  size="sm"
                  className="w-full"
                  onClick={() => onEditCommand(cmd)}
                >
                  <Edit3 className="h-3 w-3" />
                  Editar intervalo
                </Button>
              </div>
            </Card>
          );
        })}
      </div>
    </div>
  );
}
