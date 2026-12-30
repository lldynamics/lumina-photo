import type { AuthStatusResponse, UserRole } from '../types.js';

export type RouteRole = 'public' | UserRole;

declare module 'fastify' {
  interface FastifyContextConfig {
    minRole?: RouteRole;
  }
}

export function isRouteRole(value: unknown): value is RouteRole {
  return value === 'public' || value === 'viewer' || value === 'member' || value === 'admin';
}

/** Library-scoped administrators can edit their own libraries but never administer the host. */
export function allowsRole(minimum: RouteRole | undefined, auth: AuthStatusResponse): boolean {
  if (minimum === 'public') return true;
  const user = auth.currentUser;
  if (!auth.authenticated || !user) return false;
  switch (minimum) {
    case 'admin':
      return user.role === 'admin' && user.allowedLibraryIds === null;
    case 'member':
      return user.role === 'member' || user.role === 'admin';
    case 'viewer':
      return user.role === 'viewer' || user.role === 'member' || user.role === 'admin';
    default:
      return false;
  }
}
