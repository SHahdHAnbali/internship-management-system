import type { Context } from 'hono';
import type { AppEnv } from '../../context';
import { bindJson, type RequestSchema } from '../../http/body';
import { errorProblem, json, statusProblem, validationProblem } from '../../http/problems';
import { routeId, type Route } from '../../http/routes';
import { sqlState } from '../../db';
import { reactivationActivation } from './activation';
import { parseIsoDate } from './correctionValues';
import { CURRENT_RESPONSIBLE_HR_ID } from '../training/responsibleHr';
import { filesBucket } from '../training/files';

/**
 * Certificates Phase 2H (AD-75 C16–C19, C23, C24, C41, C55): the current responsible HR's management of an issued
 * certificate, under `/api/hr/certificates` (HR role only: the Admin, mentors and trainees are refused by role).
 *
 * - The HR's identity is the session's only: the routes read no HR id, role or owner from the request. Each operation
 *   is one database function that locks the certificate, its training (against a concurrent responsible-HR appointment)
 *   and the HR's account (against a concurrent role change) and checks, inside that transaction, that the HR is the
 *   training's current responsible HR holding the HR role (C55: otherwise nobody may act).
 * - C24: nothing here reads or returns the certificate's content: no PDF, grade, comment, design or visibility; the list
 *   shows the training (as the HR's own pages do), the status and the dates only. A Private certificate is managed
 *   exactly like a Public one, without being opened.
 * - Revocation (C16): Valid → Invalid with the mandatory reason; the PDFs stay stored, the trainee's visibility is kept,
 *   and the public page shows Invalid with no PDF from the next request (Phase 2G).
 * - Correction (C18, C32–C35): a request only; the issuance completes it with a new PDF from the authoritative records
 *   (the correction module of the issuance, not part of this Worker's routes). No certificate field is typed in: no owner decision lists one.
 * - Reactivation without a correction (C19): refused unless the owner decisions in `certificateReactivation` are passed
 *   (C20: the reactivation e-mail is required; its copy is approved, its delivery is not authorized): never in a deployed configuration.
 * Outcomes carry no content; an unknown certificate and one the HR is not responsible for get the same 404.
 */
interface Row {
  id: string;
  application_id: string;
  trainee_name: string | null;
  field_name: string | null;
  status: 'Valid' | 'Invalid';
  issued_at: Date;
  last_event: string | null;
  last_event_at: Date | null;
  last_event_hr_id: string | null;
  corrected_fields: string[];
}

const revokeRequest: RequestSchema = {
  typeName: 'Ims.Api.Certificates.RevokeCertificateRequest',
  properties: [{ name: 'Reason', kind: 'string', required: true, maxLength: 2000 }],
  rejectUnmapped: true,
};
const emptyRequest: RequestSchema = {
  typeName: 'Ims.Api.Certificates.CertificateActionRequest',
  properties: [],
  rejectUnmapped: true,
};

/** Calls one lifecycle function as the session's HR, in a transaction audited as that HR. */
async function act(c: Context<AppEnv>, sql: string, params: unknown[]): Promise<string> {
  return c.var.db.transaction(c.var.actor, async (tx) => {
    const { rows } = await tx.query<{ outcome: string }>(sql, params);
    return rows[0]!.outcome;
  });
}

/**
 * The reactivation's activation: a test may inject it through the dependencies; otherwise the fail-closed gates of
 * activation.ts (which include the HR signature, C8, so it stays refused in every configuration today).
 */
function reactivation(c: Context<AppEnv>): { ownerDecisions: readonly string[] } | null {
  const injected = c.var.deps.certificateReactivation;
  return injected !== undefined ? injected : reactivationActivation(c.env, c.var.settings);
}

function answer(c: Context<AppEnv>, outcome: string, ok: Record<string, string>): Response {
  if (outcome in ok) return json({ id: routeId(c), status: ok[outcome] });
  if (outcome === 'not_found') return statusProblem(404, c.var.traceId, true);
  const conflicts: Record<string, string> = {
    not_issued: 'The certificate is not issued.',
    not_invalid: 'Only an Invalid certificate can be corrected or reactivated.',
    correction_pending: 'A correction is requested: the certificate is reactivated with its corrected PDF.',
    already_requested: 'A correction is already requested.',
  };
  return errorProblem(
    409,
    `certificate.${outcome}`,
    conflicts[outcome] ?? 'The certificate cannot be changed now.',
    c.var.traceId,
  );
}

/** The actions without input accept no body or `{}`; any property (an HR id, a role, an owner…) is refused. */
async function readEmptyBody(c: Context<AppEnv>) {
  if ((await c.req.raw.clone().text()).trim() === '') return { ok: true as const };
  return bindJson<Record<string, never>>(c.req.raw, emptyRequest, c.var.traceId);
}

export const certificateManagementRoutes: Route[] = [
  {
    // The certificates the session's HR may manage now: those of the trainings they are currently responsible for.
    method: 'GET',
    path: '/api/hr/certificates',
    policy: 'HR',
    async handle(c) {
      const { rows } = await c.var.db.query<Row>(
        `SELECT c.id, c.application_id, t.full_name AS trainee_name, f.name AS field_name, c.status, c.issued_at,
                le.kind AS last_event, le.occurred_at AS last_event_at, le.hr_id AS last_event_hr_id,
                ARRAY(SELECT cf.name FROM (VALUES ('traineeName', 'trainee_name'), ('university', 'university'),
                        ('field', 'field_name'), ('startDate', 'start_date'), ('endDate', 'end_date'),
                        ('agreedHours', 'agreed_hours'), ('finalMentorName', 'final_mentor_name')) AS cf(name, col)
                       -- active: the value's latest operation is a saved value, not a reset
                       WHERE (SELECT to_jsonb(x) ->> cf.col FROM certificate_corrections x
                               WHERE x.certificate_id = c.id
                                 AND (to_jsonb(x) ->> cf.col IS NOT NULL OR cf.name = ANY (coalesce(x.reset_fields, ARRAY[]::text[])))
                               ORDER BY x.sequence DESC LIMIT 1) IS NOT NULL) AS corrected_fields
           FROM certificates c
           JOIN training_applications a ON a.id = c.application_id
           JOIN trainees t ON t.id = a.trainee_id
           LEFT JOIN fields f ON f.id = a.field_id
           LEFT JOIN LATERAL (SELECT e.kind, e.occurred_at, e.hr_id FROM certificate_lifecycle_events e
                               WHERE e.certificate_id = c.id ORDER BY e.occurred_at DESC, e.id DESC LIMIT 1) le ON true
          WHERE c.status IN ('Valid', 'Invalid') AND a.status = 'Accepted' AND ${CURRENT_RESPONSIBLE_HR_ID} = $1
          ORDER BY c.issued_at DESC, c.id`,
        [c.var.user!.id],
      );
      // What the HR may do now (the server decides; the page only shows it). Reactivation is offered only while
      // activated (C20); every action is checked again by its database function.
      const reactivationActive = Boolean(reactivation(c)?.ownerDecisions.includes('reactivationEmail'));
      return json(
        rows.map((r) => {
          // A request counts only while its HR is the current responsible HR (the one asking now).
          const correctionRequested =
            r.status === 'Invalid' && r.last_event === 'CorrectionRequested' && r.last_event_hr_id === c.var.user!.id;
          return {
            id: r.id,
            applicationId: r.application_id,
            traineeName: r.trainee_name,
            fieldName: r.field_name,
            status: r.status,
            issuedAt: r.issued_at.toISOString(),
            correctionRequested,
            lastEvent: r.last_event ? { kind: r.last_event, at: r.last_event_at!.toISOString() } : null,
            // C80: which printed values carry a certificate-only correction (names only, never the values: C24).
            correctedFields: r.corrected_fields,
            actions: {
              revoke: r.status === 'Valid',
              correct: r.status === 'Invalid',
              requestCorrection: r.status === 'Invalid' && !correctionRequested,
              reactivate: r.status === 'Invalid' && !correctionRequested && reactivationActive,
            },
            reactivationActive,
          };
        }),
      );
    },
  },
  {
    // C16: Valid → Invalid with the mandatory reason.
    method: 'POST',
    path: '/api/hr/certificates/:id/revoke',
    policy: 'HR',
    async handle(c) {
      const body = await bindJson<{ reason: string }>(c.req.raw, revokeRequest, c.var.traceId);
      if (!body.ok) return body.response;
      const reason = body.value.reason.trim();
      if (reason.length === 0 || [...reason].length > 2000) {
        return validationProblem(
          { Reason: ['The revocation reason is required (at most 2000 characters).'] },
          c.var.traceId,
        );
      }
      const outcome = await act(c, 'SELECT ims_revoke_certificate($1, $2, $3, $4) AS outcome', [
        routeId(c),
        c.var.user!.id,
        reason,
        c.var.deps.now(),
      ]);
      return answer(c, outcome, { revoked: 'Invalid', already_invalid: 'Invalid' });
    },
  },
  {
    // C18: the request to correct an Invalid certificate (completed by the issuance with a new PDF).
    method: 'POST',
    path: '/api/hr/certificates/:id/correction',
    policy: 'HR',
    async handle(c) {
      const body = await readEmptyBody(c);
      if (!body.ok) return body.response;
      const outcome = await act(c, 'SELECT ims_request_certificate_correction($1, $2, $3) AS outcome', [
        routeId(c),
        c.var.user!.id,
        c.var.deps.now(),
      ]);
      return answer(c, outcome, { requested: 'Invalid' });
    },
  },
  {
    // C19: Invalid → Valid with its current PDF, only while activated (C20) and only if that PDF is still intact.
    method: 'POST',
    path: '/api/hr/certificates/:id/reactivate',
    policy: 'HR',
    async handle(c) {
      const body = await readEmptyBody(c);
      if (!body.ok) return body.response;
      if (!reactivation(c)?.ownerDecisions.includes('reactivationEmail')) {
        return errorProblem(
          503,
          'certificate.reactivation_disabled',
          'Reactivation is not activated yet: the reactivation e-mail (C20) is not activated.',
          c.var.traceId,
        );
      }
      // The PDF made valid again must still be exactly the one issued (read before; the function re-checks the rest).
      const { rows } = await c.var.db.query<{ pdf_storage_key: string; pdf_sha256: string; pdf_size_bytes: number }>(
        "SELECT pdf_storage_key, pdf_sha256, pdf_size_bytes FROM certificates WHERE id = $1 AND status = 'Invalid'",
        [routeId(c)],
      );
      const stored = rows[0];
      if (stored) {
        const head = await filesBucket(c).head(stored.pdf_storage_key);
        const sha = head?.checksums.sha256
          ? [...new Uint8Array(head.checksums.sha256)].map((b) => b.toString(16).padStart(2, '0')).join('')
          : null;
        if (!head || head.size !== stored.pdf_size_bytes || sha !== stored.pdf_sha256) {
          return errorProblem(
            503,
            'certificate.pdf_unavailable',
            'The certificate PDF is not available right now.',
            c.var.traceId,
          );
        }
      }
      const outcome = await act(c, 'SELECT ims_reactivate_certificate($1, $2, $3) AS outcome', [
        routeId(c),
        c.var.user!.id,
        c.var.deps.now(),
      ]);
      return answer(c, outcome, { reactivated: 'Valid', already_valid: 'Valid' });
    },
  },
  {
    // C80 removal: the current responsible HR removes one value's active correction (the official value is printed again
    // when the certificate is reactivated). Append-only, Invalid only; renders and reactivates nothing; returns no value.
    method: 'POST',
    path: '/api/hr/certificates/:id/corrections/reset',
    policy: 'HR',
    async handle(c) {
      const body = await bindJson<{ field: string }>(c.req.raw, resetRequest, c.var.traceId);
      if (!body.ok) return body.response;
      if (!(CORRECTION_FIELDS as readonly string[]).includes(body.value.field)) {
        return validationProblem({ Field: ['Choose one of the seven corrected values.'] }, c.var.traceId);
      }
      let outcome: string;
      try {
        outcome = await act(c, 'SELECT ims_reset_certificate_correction($1, $2, $3, $4) AS outcome', [
          routeId(c),
          c.var.user!.id,
          body.value.field,
          c.var.deps.now(),
        ]);
      } catch (error) {
        if (
          sqlState(error) === '23001' &&
          (error as { constraint?: string }).constraint === 'certificates_correction_dates'
        ) {
          return validationProblem(
            { Field: ['The printed start date cannot be after the printed end date.'] },
            c.var.traceId,
          );
        }
        throw error;
      }
      if (outcome === 'reset' || outcome === 'not_corrected') {
        return json({ id: routeId(c), status: 'Invalid', field: body.value.field, removed: outcome === 'reset' });
      }
      return answer(c, outcome, {});
    },
  },
  {
    // C80: certificate-only corrections of the seven approved printed values, by the current responsible HR, while
    // Invalid. Write-only (C24): the saved and the original values are never returned; the answer names the corrected
    // values only. Saving renders nothing: the issuance renders the corrected PDF when the reactivation is completed.
    method: 'POST',
    path: '/api/hr/certificates/:id/corrections',
    policy: 'HR',
    async handle(c) {
      const raw = await c.req.raw.clone().text();
      const body = await bindJson<CorrectionBody>(c.req.raw, correctionRequest, c.var.traceId);
      if (!body.ok) return body.response;
      // The binder gives a missing int its .NET default (0): the hours count as sent only if present and not null.
      const sentHours = hoursSent(raw);
      const checked = checkCorrection({ ...body.value, agreedHours: sentHours ? body.value.agreedHours : null });
      if ('errors' in checked) return validationProblem(checked.errors, c.var.traceId);
      const v = checked.values;
      let outcome: string;
      try {
        outcome = await act(
          c,
          'SELECT ims_save_certificate_correction($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) AS outcome',
          [
            routeId(c),
            c.var.user!.id,
            v.traineeName,
            v.university,
            v.field,
            v.startDate,
            v.endDate,
            v.agreedHours,
            v.finalMentorName,
            c.var.deps.now(),
          ],
        );
      } catch (error) {
        // The printed period would end before it starts once merged with the other values (no value is quoted back).
        if (
          sqlState(error) === '23001' &&
          (error as { constraint?: string }).constraint === 'certificates_correction_dates'
        ) {
          return validationProblem(
            { EndDate: ['The printed start date cannot be after the printed end date.'] },
            c.var.traceId,
          );
        }
        throw error;
      }
      if (outcome !== 'saved') return answer(c, outcome, {});
      return json({
        id: routeId(c),
        status: 'Invalid',
        correctedFields: Object.keys(v).filter((k) => v[k as keyof typeof v] !== null),
      });
    },
  },
];

interface CorrectionBody {
  traineeName?: string | null;
  university?: string | null;
  field?: string | null;
  startDate?: string | null;
  endDate?: string | null;
  agreedHours?: number | null;
  finalMentorName?: string | null;
}

/** C80: exactly the seven approved printed values; any other property (grade, comment, code, language…) is refused. */
const correctionRequest: RequestSchema = {
  typeName: 'Ims.Api.Certificates.CertificateCorrectionRequest',
  properties: [
    { name: 'TraineeName', kind: 'string', maxLength: 200 },
    { name: 'University', kind: 'string', maxLength: 200 },
    { name: 'Field', kind: 'string', maxLength: 100 },
    { name: 'StartDate', kind: 'string', maxLength: 10 },
    { name: 'EndDate', kind: 'string', maxLength: 10 },
    { name: 'AgreedHours', kind: 'int' },
    { name: 'FinalMentorName', kind: 'string', maxLength: 200 },
  ],
  rejectUnmapped: true,
};

type CorrectionValues = {
  traineeName: string | null;
  university: string | null;
  field: string | null;
  startDate: string | null;
  endDate: string | null;
  agreedHours: number | null;
  finalMentorName: string | null;
};

function checkCorrection(body: CorrectionBody): { values: CorrectionValues } | { errors: Record<string, string[]> } {
  const errors: Record<string, string[]> = {};
  // Texts are kept exactly as typed (any script, mixed directions), only trimmed; an empty one is "not corrected".
  const text = (value: string | null | undefined) => (value == null || value.trim() === '' ? null : value.trim());
  const date = (key: 'StartDate' | 'EndDate', value: string | null | undefined) => {
    if (value == null || value.trim() === '') return null;
    const parsed = parseIsoDate(value.trim());
    if (!parsed) errors[key] = ['Enter a valid date (yyyy-mm-dd).'];
    return parsed;
  };
  const values: CorrectionValues = {
    traineeName: text(body.traineeName),
    university: text(body.university),
    field: text(body.field),
    startDate: date('StartDate', body.startDate),
    endDate: date('EndDate', body.endDate),
    agreedHours: body.agreedHours ?? null,
    finalMentorName: text(body.finalMentorName),
  };
  if (values.agreedHours !== null && values.agreedHours <= 0) errors['AgreedHours'] = ['The hours must be positive.'];
  if (values.startDate && values.endDate && values.startDate > values.endDate) {
    errors['EndDate'] = ['The printed start date cannot be after the printed end date.'];
  }
  if (Object.values(values).every((v) => v === null) && Object.keys(errors).length === 0) {
    errors[''] = ['Enter at least one corrected value.'];
  }
  return Object.keys(errors).length > 0 ? { errors } : { values };
}

/** Whether the raw JSON body has a non-null `agreedHours` (any case, as the binder matches property names). */
function hoursSent(raw: string): boolean {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
    return Object.entries(parsed).some(([key, value]) => key.toLowerCase() === 'agreedhours' && value !== null);
  } catch {
    return false;
  }
}

/** The seven C80 values (their API names). */
const CORRECTION_FIELDS = [
  'traineeName',
  'university',
  'field',
  'startDate',
  'endDate',
  'agreedHours',
  'finalMentorName',
] as const;

const resetRequest: RequestSchema = {
  typeName: 'Ims.Api.Certificates.ResetCertificateCorrectionRequest',
  properties: [{ name: 'Field', kind: 'string', required: true, maxLength: 32 }],
  rejectUnmapped: true,
};
