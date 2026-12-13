import type { Context } from 'hono';
import type { AppEnv } from '../../context';
import { DomainError, NotFoundError } from '../../domain/errors';
import { parseGuid } from '../../domain/uuid';
import { json, statusProblem } from '../../http/problems';
import { routeId, type Route } from '../../http/routes';
import { evaluableTrainings } from '../evaluation/access';
import { TYPES_BY_ROLE, type NotificationType } from './notify';

/** How many notifications one page holds (newest first; "load more" asks for the next page). */
const PAGE_SIZE = 20;

/** The types whose entity is the training application itself. */
const APPLICATION_TYPES = "('ApplicationSubmitted', 'TraineeDirectlyAssigned', 'EvaluationRequested')";
/** The types whose entity is another record of the training (R47: its `training_ending_notices` row). */
const OTHER_RECORD_TYPES = "('TrainingEndingSoon')";

/**
 * `/api/notifications`: the signed-in staff member's own in-app notifications, newest first in pages, and marking one
 * read (PDF §8: read or not). Owner decisions 2026-10-31: each role sees only the types addressed to that role, so after
 * a role change the previous role's notifications are hidden (kept in the database) (C2); every notification, read or
 * not, is reachable through "load more" (C3); only HR and Employee have notifications (C4). `EvaluationRequested` follows
 * the recipient's current right to evaluate instead (R28, below). `TrainingEndingSoon` (R47) goes to either role, so C2
 * is applied per notice: it is shown only while its recipient holds the role it was addressed to (its notice's
 * `recipient_role`: Employee as the mentor, HR as the responsible HR).
 */
interface Visibility {
  types: readonly NotificationType[];
  /** The trainings the user may evaluate now (R27 rules), for the `EvaluationRequested` notifications. */
  evaluable: string[];
  /** The user's current role, for the `TrainingEndingSoon` notifications (C2 per notice). */
  role: 'HR' | 'Employee';
}

/**
 * Owner decision (R28/C2, option 2): an `EvaluationRequested` notification is shown only while its recipient may evaluate
 * that training now, by the R27 evaluator rules read at this request (`evaluableTrainings`: the final mentor, or the
 * current responsible HR holding the HR role; the role is re-read on every request, AD-33). A recipient who loses that
 * right no longer sees it (the record stays); an employee who became HR and is still the final mentor keeps it; an Admin
 * has no notifications at all (C4). The same rule applies to the list, the unread count and marking read.
 */
async function visibility(c: Context<AppEnv>): Promise<Visibility | null> {
  const user = c.var.user!;
  if (user.role !== 'HR' && user.role !== 'Employee') return null;
  const trainings = await evaluableTrainings(c.var.db, { id: user.id, role: user.role }, null);
  return { types: TYPES_BY_ROLE[user.role], evaluable: trainings.map((t) => t.application_id), role: user.role };
}

/**
 * The visibility condition on a notification row: `p` = the parameter number of the evaluable training ids, `r` = that
 * of the user's current role.
 */
const visibleRequest = (column: string, p: number, r: number) =>
  `(${column}type <> 'EvaluationRequested' OR ${column}entity_id = ANY($${p}::uuid[]))
   AND (${column}type <> 'TrainingEndingSoon' OR EXISTS (
         SELECT 1 FROM training_ending_notices v WHERE v.id = ${column}entity_id AND v.recipient_role = $${r}))`;

interface NotificationRow {
  id: string;
  type: NotificationType;
  entity_id: string;
  is_read: boolean;
  created_at: Date;
  application_id: string | null;
  trainee_name: string | null;
  field_name: string | null;
  employee_name: string | null;
  planned_end_date: string | null;
}

export const notificationRoutes: Route[] = [
  {
    method: 'GET',
    path: '/api/notifications',
    policy: 'authenticated',
    async handle(c) {
      const visible = await visibility(c);
      if (!visible) return statusProblem(403, c.var.traceId, true);
      const { types, evaluable, role } = visible;
      const userId = c.var.user!.id;

      // Keyset pagination: `before` is the last notification of the previous page. Ordering by (created_at, id) is
      // total and stable, so pages never skip or repeat a notification, and newer ones never shift older pages.
      const beforeParam = c.req.query('before');
      const before = beforeParam === undefined ? null : parseGuid(beforeParam);
      if (beforeParam !== undefined) {
        const { rows: cursor } = before
          ? await c.var.db.query(
              `SELECT 1 FROM notifications WHERE id = $1 AND recipient_id = $2 AND type = ANY($3) AND ${visibleRequest('', 4, 5)}`,
              [before, userId, types, evaluable, role],
            )
          : { rows: [] };
        if (cursor.length === 0) throw new DomainError('validation.invalid', 'The page position is not valid.');
      }

      // What the event is about, read from the records themselves (the application for a new application, a direct
      // assignment, AD-67, or a final-evaluation request, R28; the notice and its application and planned end date for a
      // training ending soon, R47; otherwise the mentor request and its application).
      const { rows } = await c.var.db.query<NotificationRow>(
        `SELECT n.id, n.type, n.entity_id, n.is_read, n.created_at, a.id AS application_id,
                t.full_name AS trainee_name, f.name AS field_name, e.full_name AS employee_name,
                te.planned_end_date::text AS planned_end_date
           FROM notifications n
           LEFT JOIN mentor_requests r
                  ON n.type NOT IN ${APPLICATION_TYPES} AND n.type NOT IN ${OTHER_RECORD_TYPES} AND r.id = n.entity_id
           LEFT JOIN employees e ON e.id = r.employee_id
           LEFT JOIN training_ending_notices te ON n.type = 'TrainingEndingSoon' AND te.id = n.entity_id
           LEFT JOIN training_applications a
                  ON a.id = CASE WHEN n.type IN ${APPLICATION_TYPES} THEN n.entity_id
                                 WHEN n.type = 'TrainingEndingSoon' THEN te.application_id
                                 ELSE r.application_id END
           LEFT JOIN trainees t ON t.id = a.trainee_id
           LEFT JOIN fields f ON f.id = a.field_id
          WHERE n.recipient_id = $1 AND n.type = ANY($2) AND ${visibleRequest('n.', 4, 5)}
            AND ($3::uuid IS NULL OR (n.created_at, n.id) < (SELECT p.created_at, p.id FROM notifications p WHERE p.id = $3))
          ORDER BY n.created_at DESC, n.id DESC
          LIMIT ${PAGE_SIZE + 1}`,
        [userId, types, before, evaluable, role],
      );
      const page = rows.slice(0, PAGE_SIZE);
      const { rows: unread } = await c.var.db.query<{ count: number }>(
        `SELECT count(*)::int AS count FROM notifications
          WHERE recipient_id = $1 AND type = ANY($2) AND NOT is_read AND ${visibleRequest('', 3, 4)}`,
        [userId, types, evaluable, role],
      );
      return json({
        unreadCount: unread[0]!.count,
        hasMore: rows.length > PAGE_SIZE,
        notifications: page.map((n) => ({
          id: n.id,
          type: n.type,
          isRead: n.is_read,
          createdAt: n.created_at,
          applicationId: n.application_id,
          traineeName: n.trainee_name,
          fieldName: n.field_name,
          employeeName: n.employee_name,
          plannedEndDate: n.planned_end_date,
        })),
      });
    },
  },
  {
    // Marks one of the caller's own notifications read. Already read: nothing changes (no extra audit row).
    method: 'POST',
    path: '/api/notifications/:id/read',
    policy: 'authenticated',
    async handle(c) {
      const visible = await visibility(c);
      if (!visible) return statusProblem(403, c.var.traceId, true);
      const id = routeId(c);
      const params = [id, c.var.user!.id, visible.types, visible.evaluable, visible.role];
      const { rowCount } = await c.var.db.transaction(c.var.actor, (tx) =>
        tx.query(
          `UPDATE notifications SET is_read = true
            WHERE id = $1 AND recipient_id = $2 AND type = ANY($3) AND ${visibleRequest('', 4, 5)} AND NOT is_read`,
          params,
        ),
      );
      if (rowCount === 0) {
        const { rows } = await c.var.db.query(
          `SELECT 1 FROM notifications WHERE id = $1 AND recipient_id = $2 AND type = ANY($3) AND ${visibleRequest('', 4, 5)}`,
          params,
        );
        if (rows.length === 0) throw NotFoundError.for('Notification', id);
      }
      return new Response(null, { status: 204 });
    },
  },
];
