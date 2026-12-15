import type { FastifyReply, FastifyRequest } from 'fastify';
import type { PublicUserProfile, UserRole } from '../data/userAuthStore.js';

export interface AuthenticatedUser {
  id: string;
  username: string;
  role: UserRole;
  email?: string;
}

declare module 'fastify' {
  interface FastifyRequest {
    user?: AuthenticatedUser;
  }
}

export function extractBearerToken(request: FastifyRequest): string | null {
  const authHeader = request.headers.authorization;
  if (!authHeader || typeof authHeader !== 'string') return null;
  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  return match?.[1]?.trim() || null;
}

export interface AuthMiddlewareDeps {
  verifyUserFromToken: (token: string) => Promise<PublicUserProfile | null>;
  onAuthenticated?: (user: PublicUserProfile) => Promise<void>;
}

/**
 * Creates Fastify `requireAuth` and `requireAdmin` authorization middlewares:
 * - `requireAuth`: validates JWT Bearer token, injects `req.user = { id, username, role }`,
 *   and returns HTTP 401 when missing or invalid.
 * - `requireAdmin`: enforces `req.user.role === "admin"`, returning HTTP 403 Forbidden otherwise.
 */
export function createAuthMiddlewares(deps: AuthMiddlewareDeps) {
  const requireAuth = async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
    const token = extractBearerToken(request);
    if (!token) {
      await reply.code(401).send({
        error: 'Autenticación requerida. Inicia sesión con JWT para continuar.',
      });
      return;
    }

    const verified = await deps.verifyUserFromToken(token);
    if (!verified) {
      await reply.code(401).send({
        error: 'Token de sesión inválido o expirado.',
      });
      return;
    }

    request.user = {
      id: verified.id,
      username: verified.username,
      role: verified.role,
      email: verified.email,
    };

    if (deps.onAuthenticated) {
      await deps.onAuthenticated(verified);
    }
  };

  const requireAdmin = async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
    if (!request.user) {
      await requireAuth(request, reply);
      if (reply.sent || !request.user) return;
    }

    if (request.user.role !== 'admin') {
      await reply.code(403).send({
        error: 'Acceso denegado: se requiere rol de administrador.',
      });
      return;
    }
  };

  return {
    requireAuth,
    requireAdmin,
  };
}
