import { useEffect, useRef, useState } from 'react';
import {
  Bell,
  Bot,
  Clock,
  Download,
  Save,
  ShieldCheck,
  Upload,
  Volume2,
} from 'lucide-react';
import { toast } from 'sonner';
import { sotanoApi } from '../api';
import { Button } from '../components/ui/button';
import {
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from '../components/ui/card';
import { Input } from '../components/ui/input';
import { Label } from '../components/ui/label';
import { Separator } from '../components/ui/separator';
import { Switch } from '../components/ui/switch';
import type { GlobalSettings } from '../types';

interface SettingsPageProps {
  settings: GlobalSettings | null;
}

export function SettingsPage({ settings }: SettingsPageProps) {
  const [draft, setDraft] = useState<GlobalSettings | null>(settings);
  const [saving, setSaving] = useState(false);
  const [importing, setImporting] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (settings) {
      setDraft(settings);
    }
  }, [settings]);

  const handleSave = async () => {
    if (!draft) return;
    if (!draft.prefix.trim() || !draft.targetBotId.trim()) {
      toast.error('El prefijo y el ID de Nekotina son obligatorios');
      return;
    }
    if (draft.typingDelayMaxMs < draft.typingDelayMinMs) {
      toast.error('El retardo máximo de /typing debe ser mayor o igual al mínimo');
      return;
    }

    setSaving(true);
    try {
      await sotanoApi.updateGlobalSettings(draft);
      toast.success('Ajustes guardados correctamente');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Error guardando ajustes');
    } finally {
      setSaving(false);
    }
  };

  const handleExportBackup = async () => {
    try {
      const backup = await sotanoApi.exportBackup();
      const blob = new Blob([JSON.stringify(backup, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = `farmea-backup-${new Date().toISOString().slice(0, 10)}.json`;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      URL.revokeObjectURL(url);
      toast.success('Respaldo JSON exportado (sin tokens)');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Error exportando respaldo');
    }
  };

  const handleImportFile = async (file: File) => {
    setImporting(true);
    try {
      const text = await file.text();
      const parsed = JSON.parse(text) as unknown;
      await sotanoApi.importBackup(parsed);
      toast.success('Respaldo importado (los tokens cifrados se mantuvieron intactos)');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Archivo de respaldo inválido');
    } finally {
      setImporting(false);
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  };

  const handleToggleBrowserNotifications = async (checked: boolean) => {
    if (!draft) return;
    if (checked && typeof Notification !== 'undefined' && Notification.permission === 'default') {
      const perm = await Notification.requestPermission();
      if (perm !== 'granted') {
        toast.warning('Permiso de notificaciones del navegador denegado');
        return;
      }
    }
    setDraft({ ...draft, browserNotificationsEnabled: checked });
  };

  if (!draft) {
    return (
      <Card className="p-8 text-center text-xs text-zinc-500">
        Cargando ajustes del servidor...
      </Card>
    );
  }

  return (
    <div className="mx-auto max-w-4xl space-y-5">
      {/* Card 1: Target Bots & Prefix */}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Bot className="h-4 w-4 text-[#FF477E]" />
            Bots objetivo y prefijos
          </CardTitle>
          <CardDescription>
            Identificadores permitidos para capturar respuestas y eventos{' '}
            <code className="font-mono text-zinc-300">MESSAGE_UPDATE</code> en Discord.
          </CardDescription>
        </CardHeader>
        <CardContent className="grid gap-4 sm:grid-cols-2">
          <div className="space-y-1.5">
            <Label htmlFor="set-prefix">Prefijo principal (Nekotina)</Label>
            <Input
              id="set-prefix"
              value={draft.prefix}
              onChange={(e) => setDraft({ ...draft, prefix: e.target.value })}
              placeholder="!"
              className="font-mono"
            />
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="set-neko-id">ID de Nekotina</Label>
            <Input
              id="set-neko-id"
              value={draft.targetBotId}
              onChange={(e) => setDraft({ ...draft, targetBotId: e.target.value })}
              placeholder="429457053791158281"
              className="font-mono tabular-nums"
            />
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="set-sotano-id">ID de SótanoBotAPP (prefijo *)</Label>
            <Input
              id="set-sotano-id"
              value={draft.sotanoBotId}
              onChange={(e) => setDraft({ ...draft, sotanoBotId: e.target.value })}
              placeholder="ID de aplicación de SótanoBotAPP"
              className="font-mono tabular-nums"
            />
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="set-allowed-ids">IDs permitidos adicionales (coma)</Label>
            <Input
              id="set-allowed-ids"
              value={draft.allowedBotIds.join(', ')}
              onChange={(e) =>
                setDraft({
                  ...draft,
                  allowedBotIds: e.target.value
                    .split(',')
                    .map((s) => s.trim())
                    .filter((s) => s.length > 0),
                })
              }
              className="font-mono tabular-nums"
            />
          </div>
        </CardContent>
      </Card>

      {/* Card 2: Global Delays & Alerts */}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Clock className="h-4 w-4 text-zinc-400" />
            Retardos globales y alertas
          </CardTitle>
          <CardDescription>
            Tiempos naturales de <code className="font-mono text-zinc-300">/typing</code>, jitter y
            avisos prioritarios de captcha.
          </CardDescription>
        </CardHeader>

        <CardContent className="space-y-4">
          <div className="grid gap-4 sm:grid-cols-3">
            <div className="space-y-1.5">
              <Label htmlFor="set-typing-min">Typing mín. (ms)</Label>
              <Input
                id="set-typing-min"
                type="number"
                min={0}
                value={draft.typingDelayMinMs}
                onChange={(e) =>
                  setDraft({
                    ...draft,
                    typingDelayMinMs: Math.max(0, Number(e.target.value) || 0),
                  })
                }
                className="font-mono tabular-nums"
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="set-typing-max">Typing máx. (ms)</Label>
              <Input
                id="set-typing-max"
                type="number"
                min={0}
                value={draft.typingDelayMaxMs}
                onChange={(e) =>
                  setDraft({
                    ...draft,
                    typingDelayMaxMs: Math.max(0, Number(e.target.value) || 0),
                  })
                }
                className="font-mono tabular-nums"
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="set-jitter">Jitter (segundos)</Label>
              <Input
                id="set-jitter"
                type="number"
                min={0}
                step={0.5}
                value={draft.commandJitterSec}
                onChange={(e) =>
                  setDraft({
                    ...draft,
                    commandJitterSec: Math.max(0, Number(e.target.value) || 0),
                  })
                }
                className="font-mono tabular-nums"
              />
            </div>
          </div>

          <Separator />

          <div className="space-y-3">
            <div className="flex items-center justify-between gap-3 rounded-xl border border-white/10 bg-[#120E21] px-3.5 py-2.5">
              <div className="flex items-center gap-2.5">
                <Volume2 className="h-4 w-4 text-[#FF477E]" />
                <div>
                  <p className="text-xs font-medium text-[#F4F0FF]">Sonido de alerta de captcha</p>
                  <p className="text-[11px] text-[#A699C9]">
                    Reproduce un tono breve cuando se pausa una cuenta.
                  </p>
                </div>
              </div>
              <Switch
                checked={draft.captchaSoundEnabled}
                onCheckedChange={(checked) => setDraft({ ...draft, captchaSoundEnabled: checked })}
              />
            </div>

            <div className="flex items-center justify-between gap-3 rounded-xl border border-white/10 bg-[#120E21] px-3.5 py-2.5">
              <div className="flex items-center gap-2.5">
                <Bell className="h-4 w-4 text-[#00F5D4]" />
                <div>
                  <p className="text-xs font-medium text-[#F4F0FF]">
                    Notificaciones del navegador
                  </p>
                  <p className="text-[11px] text-[#A699C9]">
                    Notifica en escritorio aunque la pestaña esté en segundo plano.
                  </p>
                </div>
              </div>
              <Switch
                checked={draft.browserNotificationsEnabled}
                onCheckedChange={(checked) => void handleToggleBrowserNotifications(checked)}
              />
            </div>
          </div>
        </CardContent>

        <CardFooter className="justify-end">
          <Button variant="primary" disabled={saving} onClick={handleSave}>
            <Save className="h-3.5 w-3.5" />
            {saving ? 'Guardando...' : 'Guardar ajustes'}
          </Button>
        </CardFooter>
      </Card>

      {/* Card 3: Secret-Free JSON Backup */}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <ShieldCheck className="h-4 w-4 text-emerald-400" />
            Respaldo JSON (sin tokens)
          </CardTitle>
          <CardDescription>
            Exporta o importa cuentas, comandos, overrides y ajustes. Los tokens cifrados nunca se
            incluyen en el archivo exportado.
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-wrap gap-2.5">
          <Button variant="secondary" onClick={handleExportBackup}>
            <Download className="h-3.5 w-3.5 text-indigo-400" />
            Exportar JSON sin tokens
          </Button>
          <Button
            variant="secondary"
            disabled={importing}
            onClick={() => fileInputRef.current?.click()}
          >
            <Upload className="h-3.5 w-3.5 text-emerald-400" />
            {importing ? 'Importando...' : 'Importar respaldo JSON'}
          </Button>
          <input
            ref={fileInputRef}
            type="file"
            accept="application/json,.json"
            className="hidden"
            onChange={(e) => {
              const file = e.target.files?.[0];
              if (file) void handleImportFile(file);
            }}
          />
        </CardContent>
      </Card>
    </div>
  );
}
