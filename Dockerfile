# Stage 1: Build backend and frontend workspaces
FROM node:22-alpine AS builder

WORKDIR /app

COPY package.json ./
COPY backend/package.json ./backend/
COPY frontend/package.json ./frontend/

RUN npm install

COPY backend ./backend
COPY frontend ./frontend

RUN npm run build

# Stage 2: Minimal production runtime serving API + WS + frontend/dist
FROM node:22-alpine AS runner

WORKDIR /app

ENV NODE_ENV=production
ENV HOST=0.0.0.0
ENV PORT=3001

COPY package.json ./
COPY backend/package.json ./backend/
COPY frontend/package.json ./frontend/

RUN npm install --omit=dev --workspace=backend

COPY --from=builder /app/backend/dist ./backend/dist
COPY --from=builder /app/frontend/dist ./frontend/dist

RUN mkdir -p /app/backend/data

WORKDIR /app/backend

EXPOSE 3001

CMD ["node", "dist/index.js"]
