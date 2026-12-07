import { STAFF_ROLES } from '../../domain/roles';
import { json, statusProblem } from '../../http/problems';
import type { Route } from '../../http/routes';

/**
 * My profile (Phase 2B): what the signed-in staff member's own account adds to `GET /api/auth/me`, which stays
 * unchanged. Only the department (owner decision: visible to its owner and to Admins, editable by Admins only). The
 * account is always the session's own; no id is taken from the request, so no one can read another account here.
 * Trainees and Google accounts without a staff role are refused (403).
 */
export const profileRoutes: Route[] = [
  {
    method: 'GET',
    path: '/api/staff/profile',
    policy: 'authenticated',
    async handle(c) {
      const user = c.var.user!;
      if (!user.role || !(STAFF_ROLES as readonly string[]).includes(user.role)) {
        return statusProblem(403, c.var.traceId, true);
      }
      const { rows } = await c.var.db.query<{ department: string | null }>(
        'SELECT department FROM employees WHERE id = $1',
        [user.id],
      );
      if (!rows[0]) return statusProblem(403, c.var.traceId, true);
      return json({ department: rows[0].department });
    },
  },
];
