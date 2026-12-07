import type { Context } from 'hono';
import type { AppEnv } from '../../context';
import { DomainError } from '../../domain/errors';
import { parseGuid } from '../../domain/uuid';
import { json } from '../../http/problems';
import type { Route } from '../../http/routes';
import { optionalId } from './monthlyReport';

/**
 * The fields report (PDF §6 «تقرير المجالات»: the number of applications, accepted and completed for each field; for HR
 * and the Admin). Read-only. For every field (including fields without applications), counted over application records
 * (a trainee with two applications counts twice):
 * - applications: every application, whatever its status;
 * - accepted: the applications whose (final) status is Accepted (AD-47);
 * - completed (NEW-39, owner 2026-12-07): the training periods whose final assignment is Completed or EndedEarly. One
 *   application is one training period (AD-49/Q38: never a second initial assignment); a transfer only adds assignments
 *   to it (AD-65). The final assignment is the one with no outgoing link in `assignment_transfers`, never chosen by date.
 * Filters (NEW-12, owner 2026-12-07), applied to all three counts alike:
 * - `month` (`YYYY-MM`): applications submitted in that calendar month in Asia/Hebron (the official IMS day, AD-62),
 *   from its first instant to the first instant of the next month; their current state is counted, whenever it changed;
 * - `employeeId`: applications whose final assignment's mentor is that employee (not the responsible HR); applications
 *   without an assignment are then left out, and earlier mentors of a transferred training are never counted;
 * - `fieldId`: that field's row only.
 * Without filters: all-time, field-wide totals, applications without an assignment included.
 */
async function fieldsReport(c: Context<AppEnv>) {
  const field = c.req.query('fieldId');
  const fieldId = field ? parseGuid(field) : null;
  if (field && !fieldId) throw new DomainError('validation.invalid', 'fieldId is not a valid id.');
  const monthValue = c.req.query('month');
  const month = monthValue ? monthStart(monthValue) : null;
  if (monthValue && !month) throw new DomainError('validation.invalid', 'The month must be given as YYYY-MM.');
  const employeeId = optionalId(c, 'employeeId');

  const { rows } = await c.var.db.query<{
    id: string;
    name: string;
    applications: number;
    accepted: number;
    completed: number;
  }>(
    `WITH final AS (
       SELECT s.application_id, s.employee_id, s.status
         FROM assignments s
        WHERE NOT EXISTS (SELECT 1 FROM assignment_transfers x WHERE x.from_assignment_id = s.id)
     ), counted AS (
       SELECT a.id, a.field_id, a.status, fa.status AS final_status
         FROM training_applications a LEFT JOIN final fa ON fa.application_id = a.id
        WHERE ($2::date IS NULL
               OR (a.submitted_at >= ($2::date::timestamp AT TIME ZONE 'Asia/Hebron')
                   AND a.submitted_at < (($2::date + interval '1 month')::timestamp AT TIME ZONE 'Asia/Hebron')))
          AND ($3::uuid IS NULL OR fa.employee_id = $3)
     )
     SELECT f.id, f.name, count(DISTINCT p.id)::int AS applications,
            count(DISTINCT p.id) FILTER (WHERE p.status = 'Accepted')::int AS accepted,
            count(DISTINCT p.id) FILTER (WHERE p.final_status IN ('Completed', 'EndedEarly'))::int AS completed
       FROM fields f LEFT JOIN counted p ON p.field_id = f.id
      WHERE $1::uuid IS NULL OR f.id = $1
      GROUP BY f.id, f.name
      ORDER BY f.name`,
    [fieldId, month, employeeId],
  );
  return json({
    rows: rows.map((r) => ({
      field: { id: r.id, name: r.name },
      applications: r.applications,
      accepted: r.accepted,
      completed: r.completed,
    })),
  });
}

/** `YYYY-MM` → the first day of that month (`YYYY-MM-01`), or null when it is not a valid month. */
function monthStart(value: string): string | null {
  return /^[1-9]\d{3}-(0[1-9]|1[0-2])$/.test(value) ? `${value}-01` : null;
}

/** The mentor filter's choices: the employees who are the mentor of a final assignment, so every choice can match. */
async function fieldsReportFilters(c: Context<AppEnv>) {
  const { rows } = await c.var.db.query<{ id: string; full_name: string }>(
    `SELECT e.id, e.full_name FROM employees e
      WHERE EXISTS (SELECT 1 FROM assignments s
                     WHERE s.employee_id = e.id
                       AND NOT EXISTS (SELECT 1 FROM assignment_transfers x WHERE x.from_assignment_id = s.id))
      ORDER BY e.full_name, e.id`,
  );
  return json({ employees: rows.map((e) => ({ id: e.id, fullName: e.full_name })) });
}

/** The same report in each area the PDF gives it to: HR and the Admin (one exact role per route). */
export const fieldsReportRoutes: Route[] = (['HR', 'Admin'] as const).flatMap((role): Route[] => {
  const base = role === 'HR' ? '/api/hr/reports/fields' : '/api/admin/reports/fields';
  return [
    { method: 'GET', path: base, policy: role, handle: fieldsReport },
    { method: 'GET', path: `${base}/filters`, policy: role, handle: fieldsReportFilters },
  ];
});
