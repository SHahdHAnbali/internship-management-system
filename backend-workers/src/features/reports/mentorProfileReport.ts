import type { Context } from 'hono';
import type { AppEnv } from '../../context';
import { averageVerbalGrade, type VerbalGrade } from '../../domain/evaluation';
import { DomainError } from '../../domain/errors';
import { json } from '../../http/problems';
import type { Route } from '../../http/routes';
import { CURRENT_RESPONSIBLE_HR_ID } from '../training/responsibleHr';
import { optionalId } from './monthlyReport';

/**
 * The mentor profile (PDF §6 «ملف المدرّب»: how many each employee has trained, over time, and the average of their
 * evaluations; for HR, and each employee for themselves). Read-only.
 *
 * Counts (owner approval 2026-11-03), from the stored assignments of every status: the distinct trainees an employee has
 * trained and the number of assignment records (a trainee assigned twice counts once and twice). Over "all years" a
 * trainee counts once; per year once in each year (so the years do not add up to the total).
 *
 * Year (NEW-13, owner 2026-12-08): a training period (one application, AD-49/Q38) belongs to the calendar year in which
 * its **original** assignment started: the one no transfer led to (no incoming link in `assignment_transfers`, AD-65).
 * Every assignment of the period, and its final evaluation, count in that year, for every mentor involved, whenever the
 * transfer, the end or the evaluation happened. `start_date` is a calendar date, so no time zone is involved.
 * Filters: `year` (`YYYY`; none = all years) and `fieldId` (the application's field), applied to every figure.
 *
 * Average (NEW-03, owner 2026-12-08): the verbal grade only (AD-68 G8: no number in any response). Only Submitted final
 * evaluations with frozen scores count, with their current (corrected) scores, each with the same weight
 * (`averageVerbalGrade`), credited to the training's **final** mentor (the assignment nothing was transferred out of).
 * AD-68 G4: an evaluation counts only when the viewer may see it, by the evaluation module's own rule
 * (`evaluation/access.ts`): the viewer is its final mentor, or holds HR and is the application's current responsible HR.
 * So two HR users may see different grades for the same mentor; nothing about the hidden evaluations is returned.
 *
 * HR: every employee who mentors (the Employee role) or has mentored (has an assignment), and the chosen one's profile
 * (`employeeId`); an employee: their own profile only, identified by the session. The Admin has no access (NEW-02).
 */
interface Viewer {
  id: string;
  role: string;
}

interface Filters {
  year: number | null;
  fieldId: string | null;
}

interface Counts {
  trainees: number;
  assignments: number;
}

interface YearStats extends Counts {
  year: number;
  grade: VerbalGrade | null;
}

/** One training period per application: its trainee, field and the year its original assignment started. */
const PERIODS = `
  periods AS (
    SELECT a.id AS application_id, a.trainee_id, a.field_id, extract(year FROM o.start_date)::int AS year
      FROM training_applications a
      JOIN LATERAL (SELECT s.start_date FROM assignments s
                     WHERE s.application_id = a.id
                       AND NOT EXISTS (SELECT 1 FROM assignment_transfers x WHERE x.to_assignment_id = s.id)
                     ORDER BY s.created_at, s.id LIMIT 1) o ON true
  ),
  work AS (
    SELECT s.employee_id, s.id AS assignment_id, p.trainee_id, p.field_id, p.year
      FROM assignments s JOIN periods p ON p.application_id = s.application_id
  )`;

/** `year`: `YYYY` or nothing (all years); anything else is a 400. */
function yearFilter(c: Context<AppEnv>): number | null {
  const value = c.req.query('year');
  if (!value) return null;
  if (!/^[1-9]\d{3}$/.test(value)) throw new DomainError('validation.invalid', 'The year must be given as YYYY.');
  return Number(value);
}

/** Distinct trainees and assignments per employee: overall (`year` null) and per year, with the filters applied. */
async function counts(c: Context<AppEnv>, employeeId: string | null, filters: Filters) {
  const { rows } = await c.var.db.query<{
    employee_id: string;
    year: number | null;
    overall: boolean;
    trainees: number;
    assignments: number;
  }>(
    `WITH ${PERIODS}
     SELECT employee_id, year, grouping(year) = 1 AS overall,
            count(DISTINCT trainee_id)::int AS trainees, count(*)::int AS assignments
       FROM work
      WHERE ($1::uuid IS NULL OR employee_id = $1) AND ($2::int IS NULL OR year = $2)
        AND ($3::uuid IS NULL OR field_id = $3)
      GROUP BY GROUPING SETS ((employee_id, year), (employee_id))`,
    [employeeId, filters.year, filters.fieldId],
  );
  return rows;
}

/**
 * The frozen scores of every Submitted final evaluation the viewer may see (AD-68 G4), per final mentor and year, with
 * the filters applied. Read only to grade them here; never returned.
 */
async function visibleEvaluations(c: Context<AppEnv>, viewer: Viewer, employeeId: string | null, filters: Filters) {
  const { rows } = await c.var.db.query<{ employee_id: string; year: number; sum: number; count: number }>(
    `WITH ${PERIODS}
     SELECT f.employee_id, p.year, sum(sc.score)::int AS sum, count(*)::int AS count
       FROM evaluations ev
       JOIN training_applications a ON a.id = ev.application_id
       JOIN periods p ON p.application_id = a.id
       JOIN LATERAL (SELECT s.employee_id FROM assignments s
                      WHERE s.application_id = a.id
                        AND NOT EXISTS (SELECT 1 FROM assignment_transfers x WHERE x.from_assignment_id = s.id)
                      ORDER BY s.created_at DESC, s.id DESC LIMIT 1) f ON true
       JOIN evaluation_scores sc ON sc.evaluation_id = ev.id AND sc.frozen_sort_order IS NOT NULL
      WHERE ev.status = 'Submitted'
        AND (f.employee_id = $1 OR ($2 = 'HR' AND ${CURRENT_RESPONSIBLE_HR_ID} = $1))
        AND ($3::uuid IS NULL OR f.employee_id = $3) AND ($4::int IS NULL OR p.year = $4)
        AND ($5::uuid IS NULL OR a.field_id = $5)
      GROUP BY ev.id, f.employee_id, p.year`,
    [viewer.id, viewer.role, employeeId, filters.year, filters.fieldId],
  );
  return rows;
}

/** The choices of the year and field filters: where the employee (or anyone, for HR's list) has trained, any year. */
async function choices(c: Context<AppEnv>, employeeId: string | null) {
  const { rows: years } = await c.var.db.query<{ year: number }>(
    `WITH ${PERIODS}
     SELECT DISTINCT year FROM work WHERE $1::uuid IS NULL OR employee_id = $1 ORDER BY year DESC`,
    [employeeId],
  );
  const { rows: fields } = await c.var.db.query<{ id: string; name: string }>(
    `WITH ${PERIODS}
     SELECT DISTINCT f.id, f.name FROM work w JOIN fields f ON f.id = w.field_id
      WHERE $1::uuid IS NULL OR w.employee_id = $1
      ORDER BY f.name, f.id`,
    [employeeId],
  );
  return { years: years.map((r) => r.year), fields: fields.map((f) => ({ id: f.id, name: f.name })) };
}

/** Everything about one employee: the figures for the filters, the year-by-year table (newest first), the choices. */
async function profileOf(
  c: Context<AppEnv>,
  viewer: Viewer,
  employee: { id: string; fullName: string },
  filters: Filters,
) {
  const [countRows, evaluations, options] = await Promise.all([
    counts(c, employee.id, filters),
    visibleEvaluations(c, viewer, employee.id, filters),
    choices(c, employee.id),
  ]);
  const overall = countRows.find((r) => r.overall);
  const years: YearStats[] = countRows
    .filter((r) => !r.overall)
    .map((r) => ({
      year: r.year!,
      trainees: r.trainees,
      assignments: r.assignments,
      grade: averageVerbalGrade(evaluations.filter((e) => e.year === r.year)),
    }))
    .sort((x, y) => y.year - x.year);
  return {
    employee,
    trainees: overall?.trainees ?? 0,
    assignments: overall?.assignments ?? 0,
    grade: averageVerbalGrade(evaluations),
    years,
    options,
  };
}

function filtersOf(c: Context<AppEnv>): Filters {
  return { year: yearFilter(c), fieldId: optionalId(c, 'fieldId') };
}

/**
 * HR: every employee who mentors or has mentored, each with the figures for the filters (zero when none) and the grade
 * of the evaluations this HR user may see; `employeeId` keeps that employee's row (an id outside the list gives none) and
 * adds their full profile. The choices are those of the chosen employee, or of everyone.
 */
async function allMentors(c: Context<AppEnv>) {
  const employeeId = optionalId(c, 'employeeId');
  const filters = filtersOf(c);
  const viewer = { id: c.var.user!.id, role: c.var.user!.role ?? '' };
  const { rows: employees } = await c.var.db.query<{ id: string; full_name: string }>(
    `SELECT e.id, e.full_name FROM employees e
      WHERE (e.role = 'Employee' OR EXISTS (SELECT 1 FROM assignments x WHERE x.employee_id = e.id))
        AND ($1::uuid IS NULL OR e.id = $1)
      ORDER BY e.full_name, e.id`,
    [employeeId],
  );
  const [countRows, evaluations, options] = await Promise.all([
    counts(c, employeeId, filters),
    visibleEvaluations(c, viewer, employeeId, filters),
    choices(c, employeeId),
  ]);
  const rows = employees.map((e) => {
    const overall = countRows.find((r) => r.overall && r.employee_id === e.id);
    return {
      employee: { id: e.id, fullName: e.full_name },
      trainees: overall?.trainees ?? 0,
      assignments: overall?.assignments ?? 0,
      grade: averageVerbalGrade(evaluations.filter((v) => v.employee_id === e.id)),
    };
  });
  const chosen = employeeId ? employees[0] : undefined;
  return json({
    rows,
    options,
    ...(chosen ? { profile: await profileOf(c, viewer, { id: chosen.id, fullName: chosen.full_name }, filters) } : {}),
  });
}

/** Employee: their own profile only; the id comes from the session, never from the request. */
async function ownProfile(c: Context<AppEnv>) {
  const filters = filtersOf(c);
  const user = c.var.user!;
  const { rows } = await c.var.db.query<{ id: string; full_name: string }>(
    'SELECT id, full_name FROM employees WHERE id = $1',
    [user.id],
  );
  const me = rows[0]!;
  return json(
    await profileOf(c, { id: user.id, role: user.role ?? '' }, { id: me.id, fullName: me.full_name }, filters),
  );
}

export const mentorProfileRoutes: Route[] = [
  { method: 'GET', path: '/api/hr/reports/mentor-profile', policy: 'HR', handle: allMentors },
  { method: 'GET', path: '/api/employee/reports/mentor-profile', policy: 'Employee', handle: ownProfile },
];
