import type { Context } from 'hono';
import type { AppEnv } from '../../context';
import { compareMeans, verbalGrade } from '../../domain/evaluation';
import { DomainError } from '../../domain/errors';
import { json } from '../../http/problems';
import type { Route } from '../../http/routes';
import { optionalId } from './monthlyReport';

/**
 * The hiring pipeline (PDF §6 «خط التوظيف»: trainees recommended for hiring, ranked by evaluation; R41 / D-43; owner
 * decisions of 2026-12-08, AD-76). HR only; read-only. A recommendation report, not a hiring workflow: no hiring state,
 * stage or decision exists in IMS.
 *
 * Candidates, for every trainee:
 * 1. Their training periods: the applications with at least one assignment (an application never assigned is none).
 *    A period's original assignment is the one no transfer led to, its final assignment the one nothing was transferred
 *    out of (AD-65), both read from `assignment_transfers`.
 * 2. The latest period: the latest end date of the final assignment (planned while Active, actual once ended), then the
 *    latest original start date, then the latest application submission, then the highest application id.
 * 3. That period alone decides, before any filter: the trainee is a candidate only when it has a Submitted final
 *    evaluation whose current (corrected) hiring recommendation is Yes. A Withdrawn, still Active or unevaluated latest
 *    period, a Draft, Maybe or No excludes the trainee; an older period is never used instead.
 * Filters, applied to that latest period after the selection: `year` (the calendar year its original assignment began;
 * none: all years), `fieldId` (the application's field) and `employeeId` (the final mentor).
 *
 * Ranking: graded candidates by their evaluation's unrounded mean, highest first (compared exactly, `compareMeans`),
 * equal means by trainee name then id; candidates without a grade (comment-only evaluation) after them, by name then id.
 * The rank is the position after the filters.
 *
 * Privacy (AD-68 G4 exception for this report only, owner 2026-12-08): every HR user sees the recommendation (Yes) and
 * the verbal grade of every candidate, whoever is the responsible HR. Nothing else of the evaluation leaves this module:
 * no scores, no mean, no sum or count, no comment, no correction, no evaluation id or status (AD-68 G8). The general
 * evaluation access rule (`evaluation/access.ts`) is not used nor changed.
 */
interface Candidate {
  trainee_id: string;
  trainee_name: string | null;
  field_id: string;
  field_name: string;
  mentor_id: string;
  mentor_name: string;
  start_date: string;
  end_date: string;
  year: number;
  sum: number;
  count: number;
}

/** Every candidate of the latest-period rule, before the filters, in name then id order. */
async function candidates(c: Context<AppEnv>): Promise<Candidate[]> {
  const { rows } = await c.var.db.query<Candidate>(
    `WITH periods AS (
       SELECT a.id AS application_id, a.trainee_id, a.field_id, a.submitted_at,
              o.start_date, f.employee_id, f.end_date, f.status AS final_status
         FROM training_applications a
         JOIN LATERAL (SELECT s.start_date FROM assignments s
                        WHERE s.application_id = a.id
                          AND NOT EXISTS (SELECT 1 FROM assignment_transfers x WHERE x.to_assignment_id = s.id)
                        ORDER BY s.created_at, s.id LIMIT 1) o ON true
         JOIN LATERAL (SELECT s.employee_id, s.end_date, s.status FROM assignments s
                        WHERE s.application_id = a.id
                          AND NOT EXISTS (SELECT 1 FROM assignment_transfers x WHERE x.from_assignment_id = s.id)
                        ORDER BY s.created_at DESC, s.id DESC LIMIT 1) f ON true
     ),
     latest AS (
       SELECT DISTINCT ON (trainee_id) *
         FROM periods
        ORDER BY trainee_id, end_date DESC, start_date DESC, submitted_at DESC, application_id DESC
     )
     SELECT l.trainee_id, t.full_name AS trainee_name, l.field_id, fl.name AS field_name,
            l.employee_id AS mentor_id, m.full_name AS mentor_name,
            l.start_date::text AS start_date, l.end_date::text AS end_date,
            extract(year FROM l.start_date)::int AS year,
            coalesce(sum(sc.score), 0)::int AS sum, count(sc.id)::int AS count
       FROM latest l
       JOIN evaluations ev ON ev.application_id = l.application_id
                          AND ev.status = 'Submitted' AND ev.hiring_recommendation = 'Yes'
       JOIN trainees t ON t.id = l.trainee_id
       JOIN fields fl ON fl.id = l.field_id
       JOIN employees m ON m.id = l.employee_id
       LEFT JOIN evaluation_scores sc ON sc.evaluation_id = ev.id AND sc.frozen_sort_order IS NOT NULL
      WHERE l.final_status <> 'Withdrawn'
      GROUP BY l.trainee_id, t.full_name, l.field_id, fl.name, l.employee_id, m.full_name, l.start_date, l.end_date
      ORDER BY t.full_name, l.trainee_id`,
  );
  return rows;
}

/** `year`: `YYYY` or nothing (all years); anything else is a 400. */
function yearFilter(c: Context<AppEnv>): number | null {
  const value = c.req.query('year');
  if (!value) return null;
  if (!/^[1-9]\d{3}$/.test(value)) throw new DomainError('validation.invalid', 'The year must be given as YYYY.');
  return Number(value);
}

/** Distinct choices by id, ordered by name then id. */
function choices(list: { id: string; name: string }[]) {
  const unique = [...new Map(list.map((x) => [x.id, x])).values()];
  return unique.sort((x, y) => (x.name < y.name ? -1 : x.name > y.name ? 1 : x.id < y.id ? -1 : x.id > y.id ? 1 : 0));
}

async function hiringPipeline(c: Context<AppEnv>) {
  const year = yearFilter(c);
  const fieldId = optionalId(c, 'fieldId');
  const employeeId = optionalId(c, 'employeeId');
  const all = await candidates(c);

  const matching = all.filter(
    (x) =>
      (year === null || x.year === year) &&
      (fieldId === null || x.field_id === fieldId) &&
      (employeeId === null || x.mentor_id === employeeId),
  );
  // Stable sort: equal means (and the ungraded) keep the name, id order of the query.
  const ranked = [...matching].sort((x, y) => {
    if (x.count === 0 || y.count === 0) return (x.count === 0 ? 1 : 0) - (y.count === 0 ? 1 : 0);
    return compareMeans(y, x);
  });

  return json({
    rows: ranked.map((x, i) => ({
      rank: i + 1,
      trainee: { id: x.trainee_id, fullName: x.trainee_name },
      field: { id: x.field_id, name: x.field_name },
      mentor: { id: x.mentor_id, fullName: x.mentor_name },
      startDate: x.start_date,
      endDate: x.end_date,
      grade: verbalGrade(x.sum, x.count),
      recommendation: 'Yes' as const,
    })),
    // The filter choices: those of the candidates, whatever the filters (the current year is the page's to add).
    options: {
      years: [...new Set(all.map((x) => x.year))].sort((p, q) => q - p),
      fields: choices(all.map((x) => ({ id: x.field_id, name: x.field_name }))),
      mentors: choices(all.map((x) => ({ id: x.mentor_id, name: x.mentor_name }))).map((m) => ({
        id: m.id,
        fullName: m.name,
      })),
    },
  });
}

export const hiringPipelineRoutes: Route[] = [
  { method: 'GET', path: '/api/hr/reports/hiring-pipeline', policy: 'HR', handle: hiringPipeline },
];
