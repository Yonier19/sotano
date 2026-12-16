import type { PersonalAppConfig } from './appConfig';

/**
 * Plantilla de configuración personal para el APK de Android (Farmea).
 * Copia este archivo a `frontend/src/config/personalAppConfig.ts` (ignorado por Git)
 * y ajusta tu URL real de Render y credenciales de auto-acceso si lo deseas.
 */
export const PERSONAL_APP_CONFIG: PersonalAppConfig = {
  // URL pública de tu servicio Farmea en Render (con MongoDB Atlas, Gemini y cuentas ya integradas)
  API_BASE_URL: 'https://farmea.onrender.com',

  // URL de WebSocket en tiempo real de Render
  WS_URL: 'wss://farmea.onrender.com/ws',

  // Opcional: respaldo en red local Wi-Fi (ej. IP de tu PC ejecutando `npm run dev`)
  LOCAL_FALLBACK_URL: 'http://192.168.1.100:3001',

  // Acceso automático opcional para tu APK personal (el JWT también se guarda en Capacitor Preferences)
  AUTO_LOGIN: {
    enabled: true,
    username: '',
    password: '',
    jwtToken: '',
  },
};
