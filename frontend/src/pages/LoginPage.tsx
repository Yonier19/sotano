import { useState, type FormEvent } from 'react';
import { Globe, KeyRound, Lock, LogIn, ShieldCheck, UserPlus } from 'lucide-react';
import { toast } from 'sonner';
import { setStoredAuthToken, sotanoApi } from '../api';
import {
  getActiveApiBaseUrl,
  getPersonalAppConfig,
  isNativeCapacitorApp,
  setCustomServerUrl,
} from '../config/appConfig';
import { Badge } from '../components/ui/badge';
import { Button } from '../components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '../components/ui/card';
import { Input } from '../components/ui/input';
import { Label } from '../components/ui/label';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../components/ui/tabs';
import type { AuthUser } from '../types';

interface LoginPageProps {
  hasUsers: boolean;
  onAuthenticated: (token: string, user: AuthUser) => void;
}

export function LoginPage({ hasUsers, onAuthenticated }: LoginPageProps) {
  const [mode, setMode] = useState<'login' | 'register'>(hasUsers ? 'login' : 'register');
  const [username, setUsername] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const nativeApp = isNativeCapacitorApp();
  const [showServerConfig, setShowServerConfig] = useState(nativeApp);
  const [serverUrlDraft, setServerUrlDraft] = useState(
    () => getActiveApiBaseUrl() || getPersonalAppConfig().API_BASE_URL,
  );

  const handleSaveServerUrl = async () => {
    const saved = await setCustomServerUrl(serverUrlDraft);
    setServerUrlDraft(saved);
    toast.success(`Servidor configurado: ${saved}`);
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    const cleanUser = username.trim();
    if (cleanUser.length < 3) {
      toast.error('El usuario debe tener al menos 3 caracteres');
      return;
    }
    if (password.length < 6) {
      toast.error('La contraseña debe tener al menos 6 caracteres');
      return;
    }

    setSubmitting(true);
    try {
      const res =
        mode === 'register'
          ? await sotanoApi.register({
              username: cleanUser,
              password,
              email: email.trim() || undefined,
            })
          : await sotanoApi.login({
              username: cleanUser,
              password,
            });

      setStoredAuthToken(res.token);
      toast.success(
        mode === 'register'
          ? `Cuenta "${res.user.username}" creada en Farmea (${res.user.role === 'admin' ? 'Administrador' : 'Usuario'})`
          : `Bienvenido de nuevo a Farmea, ${res.user.username}`,
      );
      onAuthenticated(res.token, res.user);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Error de autenticación');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="flex min-h-screen flex-col items-center justify-center bg-[#0F0C1B] bg-[radial-gradient(ellipse_at_top,_rgba(255,71,126,0.16),_transparent_55%),radial-gradient(ellipse_at_bottom_right,_rgba(0,245,212,0.10),_transparent_50%)] px-4 py-8 text-[#F4F0FF]">
      <div className="w-full max-w-md space-y-5">
        <div className="flex flex-col items-center text-center">
          <div className="flex h-14 w-14 items-center justify-center rounded-2xl bg-gradient-to-br from-[#FF477E] to-[#9B5DE5] font-mono text-xl font-bold text-white shadow-[0_0_28px_rgba(255,71,126,0.42)]">
            F
          </div>
          <h1 className="mt-3.5 text-2xl font-bold tracking-tight text-[#F4F0FF]">
            Farmea
          </h1>
          <p className="mt-1 text-xs text-[#A699C9]">
            Inicia sesión o regístrate para controlar tus bots 24/7, tus cuentas cifradas y el
            panel en vivo.
          </p>
        </div>

        <Card className="border-white/15 bg-[#1A162B]/95 backdrop-blur-md">
          <CardHeader className="pb-3">
            <div className="flex items-center justify-between gap-2">
              <CardTitle className="flex items-center gap-2 text-sm">
                <Lock className="h-4 w-4 text-[#FF477E]" />
                Acceso a Farmea
              </CardTitle>
              <Badge tone="cyan" className="text-[10px]">
                <ShieldCheck className="h-3 w-3" />
                Sesión JWT
              </Badge>
            </div>
            <CardDescription>
              {!hasUsers
                ? 'Aún no hay usuarios registrados. El primer usuario creado recibirá rol de Administrador.'
                : 'Tus cuentas de Discord, tokens cifrados y presets se sincronizan con tu usuario.'}
            </CardDescription>
          </CardHeader>

          <CardContent>
            <Tabs value={mode} onValueChange={(v) => setMode(v as 'login' | 'register')}>
              <TabsList className="grid w-full grid-cols-2">
                <TabsTrigger value="login">
                  <LogIn className="h-3.5 w-3.5" />
                  Iniciar sesión
                </TabsTrigger>
                <TabsTrigger value="register">
                  <UserPlus className="h-3.5 w-3.5" />
                  Registrarse
                </TabsTrigger>
              </TabsList>

              <form onSubmit={(e) => void handleSubmit(e)} className="mt-4 space-y-3.5">
                <div className="space-y-1.5">
                  <Label htmlFor="login-username">Usuario</Label>
                  <Input
                    id="login-username"
                    autoComplete="username"
                    placeholder="ej. admin_farmea"
                    value={username}
                    onChange={(e) => setUsername(e.target.value)}
                    required
                  />
                </div>

                <TabsContent value="register" className="mt-0 space-y-1.5">
                  <Label htmlFor="login-email">Correo electrónico (opcional)</Label>
                  <Input
                    id="login-email"
                    type="email"
                    autoComplete="email"
                    placeholder="tu@correo.com"
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                  />
                </TabsContent>

                <div className="space-y-1.5">
                  <Label htmlFor="login-password">Contraseña</Label>
                  <Input
                    id="login-password"
                    type="password"
                    autoComplete={mode === 'register' ? 'new-password' : 'current-password'}
                    placeholder="Mínimo 6 caracteres"
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    required
                  />
                </div>

                <Button
                  type="submit"
                  variant="primary"
                  size="md"
                  className="w-full"
                  disabled={submitting}
                >
                  <KeyRound className="h-3.5 w-3.5" />
                  {submitting
                    ? 'Verificando...'
                    : mode === 'register'
                      ? 'Crear cuenta y entrar'
                      : 'Iniciar sesión'}
                </Button>
              </form>
            </Tabs>

            <div className="mt-4 border-t border-white/10 pt-3">
              <button
                type="button"
                onClick={() => setShowServerConfig((v) => !v)}
                className="flex w-full items-center justify-between text-[11px] text-[#A699C9] transition-colors hover:text-[#00F5D4]"
              >
                <span className="inline-flex items-center gap-1.5">
                  <Globe className="h-3.5 w-3.5 text-[#00F5D4]" />
                  Servidor remoto (Render / Local)
                </span>
                <span className="font-mono text-[10px] text-[#00F5D4]/85">
                  {showServerConfig ? 'Ocultar' : 'Configurar'}
                </span>
              </button>

              {showServerConfig && (
                <div className="mt-2.5 space-y-2 rounded-lg border border-white/10 bg-[#0F0C1B]/80 p-2.5">
                  <Label htmlFor="login-server-url" className="text-[11px] text-[#A699C9]">
                    URL del backend Farmea (Render o LAN)
                  </Label>
                  <div className="flex items-center gap-2">
                    <Input
                      id="login-server-url"
                      type="url"
                      placeholder="https://farmea.onrender.com"
                      value={serverUrlDraft}
                      onChange={(e) => setServerUrlDraft(e.target.value)}
                      className="h-8 text-xs font-mono"
                    />
                    <Button
                      type="button"
                      variant="secondary"
                      size="sm"
                      onClick={() => void handleSaveServerUrl()}
                    >
                      Guardar
                    </Button>
                  </div>
                  <p className="text-[10px] text-[#8778B0]">
                    WebSocket (`/ws`) y MongoDB Atlas se sincronizan automáticamente con este servidor.
                  </p>
                </div>
              )}
            </div>
          </CardContent>
        </Card>
      </div>
    </div>
  );
}
