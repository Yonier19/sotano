# Sótano Web

Plataforma web monorepo para automatización multi-cuenta (hasta 10 cuentas), consola en tiempo real vía WebSockets, persistencia local atómica y almacenamiento cifrado con **AES-256-GCM**.

## Estructura

- `backend/` — Node.js + TypeScript estricto, Fastify, `ws`, Zod y Vitest.
  - `src/data/` — Modelos Zod, `FileSecureStorage` (AES-256-GCM), `LiveLogStore` (ring buffer en memoria de 400 logs), `ScheduleStateStore` y `LocalRepository`.
  - `src/core/` — `CommandModule`, `CommandContext`, `CommandRegistry` e `InteractionHelper`.
  - `src/commands/` — Módulos aislados por carpeta (`mine`, `fish`, `collect`, `claim`, `work`, `crime`, `pet`, `missions`, `generic`).
  - `src/network/` — `DiscordAccountEngine` (Gateway v10 + REST v9 + dry-run), `EngineManager`, `HybridAutoRepairManager`, `GolemManager`, `ExtraLifeManager`, `NetworkMissionManager`.
  - `src/diagnostic/` — `DiagnosticSanitizer` y `DiagnosticEngine` (Markdown y formato compacto **Terminal 3**).
- `frontend/` — React + Vite + TypeScript + Tailwind CSS + `lucide-react` (`HomePage`, `CommandsPage`, `ConsolePage`, `SettingsPage`, `useSotanoSocket`).

## Requisitos

- Node.js 20+ (probado con Node 22 LTS) y npm 10+.

## Comandos locales

```bash
# 1. Instalar dependencias de ambos workspaces
npm install

# 2. Arrancar backend (3001) y frontend (5173) en paralelo
npm run dev

# 3. Ejecutar pruebas unitarias (Vitest)
npm test

# 4. Compilar backend y frontend para producción
npm run build
```

## Variables de entorno

Copia `.env.example` a `.env` (excluido por `.gitignore`):

- `PORT` (por defecto `3001`)
- `HOST` (en local `127.0.0.1`; en contenedor/VPS usar `0.0.0.0`)
- `SOTANO_MASTER_KEY` (opcional: 64 caracteres hexadecimales o frase maestra para cifrar `data/secrets.enc`; si se omite, se genera una clave local `*.key` ignorada por `.gitignore`)

## Despliegue con Docker (Railway / VPS)

```bash
docker build -t sotano-web .
docker run -p 3001:3001 -e SOTANO_MASTER_KEY="<tu-clave-maestra>" -v sotano_data:/app/backend/data sotano-web
```

En producción (`NODE_ENV=production`), el servidor Fastify sirve automáticamente los estáticos compilados de `frontend/dist`, la API `/api/*` y el WebSocket `/ws` en el mismo puerto (`PORT`).
