import { useState, type FormEvent } from 'react';
import { KeyRound, LogIn, ShieldCheck, UserPlus } from 'lucide-react';
import { toast } from 'sonner';
import { setStoredAuthToken, sotanoApi } from '../api';
import type { AuthUser } from '../types';
import { Button } from './ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from './ui/dialog';
import { Input } from './ui/input';
import { Label } from './ui/label';
import { Tabs, TabsContent, TabsList, TabsTrigger } from './ui/tabs';

interface AuthDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  defaultMode?: 'login' | 'register';
  onAuthenticated: (user: AuthUser) => Promise<void> | void;
}

export function AuthDialog({
  open,
  onOpenChange,
  defaultMode = 'login',
  onAuthenticated,
}: AuthDialogProps) {
  const [mode, setMode] = useState<'login' | 'register'>(defaultMode);
  const [username, setUsername] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [submitting, setSubmitting] = useState(false);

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
      await onAuthenticated(res.user);
      toast.success(
        mode === 'register'
          ? `Cuenta "${res.user.username}" creada con éxito`
          : `Sesión iniciada como ${res.user.username}`,
        {
          description: 'Tus cuentas de Discord, tokens cifrados y configuraciones quedan sincronizados.',
        },
      );
      setPassword('');
      onOpenChange(false);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Error de autenticación');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <ShieldCheck className="h-4 w-4 text-[#FF477E]" />
            Cuenta Farmea (Sesión JWT)
          </DialogTitle>
          <DialogDescription>
            Vincula tus cuentas de Discord, tokens cifrados, canales y presets a tu perfil para
            conservarlos al recargar o cambiar de dispositivo.
          </DialogDescription>
        </DialogHeader>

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
              <Label htmlFor="auth-username">Usuario</Label>
              <Input
                id="auth-username"
                autoComplete="username"
                placeholder="ej. admin_farmea"
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                required
              />
            </div>

            <TabsContent value="register" className="mt-0 space-y-1.5">
              <Label htmlFor="auth-email">Correo electrónico (opcional)</Label>
              <Input
                id="auth-email"
                type="email"
                autoComplete="email"
                placeholder="tu@correo.com"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
              />
            </TabsContent>

            <div className="space-y-1.5">
              <Label htmlFor="auth-password">Contraseña</Label>
              <Input
                id="auth-password"
                type="password"
                autoComplete={mode === 'register' ? 'new-password' : 'current-password'}
                placeholder="Mínimo 6 caracteres"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                required
              />
            </div>

            <DialogFooter className="pt-2">
              <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
                Cancelar
              </Button>
              <Button type="submit" variant="primary" disabled={submitting}>
                <KeyRound className="h-3.5 w-3.5" />
                {submitting
                  ? 'Procesando...'
                  : mode === 'register'
                    ? 'Crear cuenta'
                    : 'Entrar'}
              </Button>
            </DialogFooter>
          </form>
        </Tabs>
      </DialogContent>
    </Dialog>
  );
}
