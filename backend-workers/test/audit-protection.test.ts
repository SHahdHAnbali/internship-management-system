import { describe, expect, it } from 'vitest';
import type pg from 'pg';
import { withDb } from './helpers';

/**
 * Audit and no-delete protection, read from the database catalog (PDF §8: every change audited, nothing deleted). Every
 * table in the schema is checked, so a table added by a later migration without `ims_protect_table` fails here.
 */
const BUSINESS_TABLES = [
  'application_attachments',
  'assignment_extensions',
  'assignment_transfers',
  'assignments',
  'certificate_corrections',
  'certificate_lifecycle_events',
  'certificate_notifications',
  'certificate_pdf_attempts',
  'certificate_preview_images',
  'certificate_templates',
  'certificates',
  'contact_logs',
  'employees',
  'evaluation_corrections',
  'evaluation_criteria',
  'evaluation_reminder_attempts',
  'evaluation_reminders',
  'evaluation_scores',
  'evaluations',
  'fields',
  'hr_signatures',
  'mentor_requests',
  'notification_settings',
  'notifications',
  'pending_reminders',
  'progress_notes',
  'responsible_hr_changes',
  'roles',
  'trainee_sign_in_codes',
  'trainees',
  'training_applications',
  'training_ending_notices',
  'transfer_decisions',
  'user_sessions',
  'weekly_summary_deliveries',
];

interface TriggerRow {
  table: string;
  name: string;
  enabled: string;
  fn: string;
  tgtype: number;
}

/** pg_trigger.tgtype bits (PostgreSQL `trigger.h`). */
function describeTrigger(t: TriggerRow) {
  const events = [
    t.tgtype & 4 ? 'INSERT' : null,
    t.tgtype & 8 ? 'DELETE' : null,
    t.tgtype & 16 ? 'UPDATE' : null,
    t.tgtype & 32 ? 'TRUNCATE' : null,
  ].filter(Boolean);
  return {
    name: t.name,
    enabled: t.enabled === 'O',
    timing: t.tgtype & 2 ? 'BEFORE' : t.tgtype & 64 ? 'INSTEAD OF' : 'AFTER',
    level: t.tgtype & 1 ? 'ROW' : 'STATEMENT',
    events,
    fn: t.fn,
  };
}

const AUDIT = {
  name: 'audit_row_change',
  enabled: true,
  timing: 'AFTER',
  level: 'ROW',
  events: ['INSERT', 'UPDATE'],
  fn: 'ims_audit_row_change',
};
/**
 * Deliberate extra triggers, by table (names sort between audit_row_change and no_delete). evaluation_criteria: the
 * database assigns each new criterion its order and refuses any later change of it (AD-68 G7). evaluations and
 * evaluation_scores: the final evaluation write guards (S2.2, K1 option B, migration EvaluationWriteGuards).
 */
const EXTRA_TRIGGERS: Record<string, object[]> = {
  // C8: a signature version is created by its own HR user and never changed (migration HrSignatures).
  hr_signatures: [
    {
      name: 'hr_signatures_guard',
      enabled: true,
      timing: 'BEFORE',
      level: 'ROW',
      events: ['INSERT', 'UPDATE'],
      fn: 'ims_hr_signatures_guard',
    },
  ],
  // Certificates Phase 2I.1: a waiting official-information notice becomes due again when an HR can exist for it.
  employees: [
    {
      name: 'employees_wake_certificate_notifications',
      enabled: true,
      timing: 'AFTER',
      level: 'ROW',
      events: ['UPDATE'],
      fn: 'ims_certificate_notifications_wake',
    },
  ],
  responsible_hr_changes: [
    {
      name: 'responsible_hr_changes_wake_certificate_notifications',
      enabled: true,
      timing: 'AFTER',
      level: 'ROW',
      events: ['INSERT'],
      fn: 'ims_certificate_notifications_wake',
    },
  ],
  evaluations: [
    {
      name: 'evaluations_guard',
      enabled: true,
      timing: 'BEFORE',
      level: 'ROW',
      events: ['UPDATE'],
      fn: 'ims_evaluations_guard',
    },
  ],
  evaluation_scores: [
    {
      name: 'evaluation_scores_guard',
      enabled: true,
      timing: 'BEFORE',
      level: 'ROW',
      events: ['INSERT', 'UPDATE'],
      fn: 'ims_evaluation_scores_guard',
    },
  ],
  // S2.4 (AD-72): H1 checks each record before it is written; H2, a deferred constraint trigger, checks at commit.
  evaluation_corrections: [
    {
      name: 'evaluation_corrections_guard',
      enabled: true,
      timing: 'BEFORE',
      level: 'ROW',
      events: ['INSERT'],
      fn: 'ims_evaluation_corrections_guard',
    },
    {
      name: 'evaluation_corrections_net_change',
      enabled: true,
      timing: 'AFTER',
      level: 'ROW',
      events: ['INSERT'],
      fn: 'ims_evaluation_corrections_net_change',
    },
  ],
  // R28 (AD-74): the anchor and identity never change, the due level and the last success never decrease; an attempt is
  // completed once and its recipients never change (migration EvaluationReminders).
  // Certificates Phase 2B: created only for an eligible training with its own submitted evaluation; the training,
  // evaluation and creation time never change (migration CertificatePreparation).
  certificates: [
    {
      name: 'certificates_guard',
      enabled: true,
      timing: 'BEFORE',
      level: 'ROW',
      events: ['INSERT', 'UPDATE'],
      fn: 'ims_certificates_guard',
    },
    // Certificates Phase 2I: records the trainee/HR notice for missing information, once per certificate and kind.
    {
      name: 'certificates_notify_missing',
      enabled: true,
      timing: 'AFTER',
      level: 'ROW',
      events: ['INSERT', 'UPDATE'],
      fn: 'ims_certificate_notify_missing',
    },
    // Certificates Phase 2I: records the "certificate ready" notice when a certificate becomes Valid by issuance.
    {
      name: 'certificates_notify_ready',
      enabled: true,
      timing: 'AFTER',
      level: 'ROW',
      events: ['UPDATE'],
      fn: 'ims_certificate_notify_ready',
    },
  ],
  // Certificates Phase 2I: a notification is created Pending; identity never changes; a resolved one is final.
  certificate_notifications: [
    {
      name: 'certificate_notifications_guard',
      enabled: true,
      timing: 'BEFORE',
      level: 'ROW',
      events: ['INSERT', 'UPDATE'],
      fn: 'ims_certificate_notifications_guard',
    },
  ],
  // Certificates Phase 2H.1 (C80): the certificate-only corrections are insert-only (migration CertificateCorrections).
  certificate_corrections: [
    {
      name: 'certificate_corrections_guard',
      enabled: true,
      timing: 'BEFORE',
      level: 'ROW',
      events: ['UPDATE'],
      fn: 'ims_certificate_corrections_guard',
    },
  ],
  // Certificates Phase 2H: the lifecycle events are insert-only (migration CertificateLifecycle).
  certificate_lifecycle_events: [
    {
      name: 'certificate_lifecycle_events_guard',
      enabled: true,
      timing: 'BEFORE',
      level: 'ROW',
      events: ['UPDATE'],
      fn: 'ims_certificate_lifecycle_events_guard',
    },
    // Certificates Phase 2I: one "certificate reactivated" notice per reactivation event.
    {
      name: 'certificate_lifecycle_events_notify_reactivated',
      enabled: true,
      timing: 'AFTER',
      level: 'ROW',
      events: ['INSERT'],
      fn: 'ims_certificate_notify_reactivated',
    },
  ],
  // Certificates Phase 2F: a PDF attempt is created Pending, resolved once, Issued only as its certificate's issued PDF
  // (migration CertificateIssuance).
  certificate_pdf_attempts: [
    {
      name: 'certificate_pdf_attempts_guard',
      enabled: true,
      timing: 'BEFORE',
      level: 'ROW',
      events: ['INSERT', 'UPDATE'],
      fn: 'ims_certificate_pdf_attempts_guard',
    },
  ],
  // The LinkedIn preview image of a Valid certificate: insert-only, and only for its current PDF
  // (migration CertificatePreviewImages).
  certificate_preview_images: [
    {
      name: 'certificate_preview_images_guard',
      enabled: true,
      timing: 'BEFORE',
      level: 'ROW',
      events: ['INSERT', 'UPDATE'],
      fn: 'ims_certificate_preview_images_guard',
    },
  ],
  evaluation_reminders: [
    {
      name: 'evaluation_reminders_guard',
      enabled: true,
      timing: 'BEFORE',
      level: 'ROW',
      events: ['UPDATE'],
      fn: 'ims_evaluation_reminders_guard',
    },
  ],
  evaluation_reminder_attempts: [
    {
      name: 'evaluation_reminder_attempts_guard',
      enabled: true,
      timing: 'BEFORE',
      level: 'ROW',
      events: ['UPDATE'],
      fn: 'ims_evaluation_reminder_attempts_guard',
    },
  ],
  evaluation_criteria: [
    {
      name: 'evaluation_criteria_order',
      enabled: true,
      timing: 'BEFORE',
      level: 'ROW',
      events: ['INSERT', 'UPDATE'],
      fn: 'ims_evaluation_criteria_order',
    },
  ],
};

const NO_DELETE = {
  name: 'no_delete',
  enabled: true,
  timing: 'BEFORE',
  level: 'ROW',
  events: ['DELETE'],
  fn: 'ims_prevent_delete',
};
const NO_TRUNCATE = {
  name: 'no_truncate',
  enabled: true,
  timing: 'BEFORE',
  level: 'STATEMENT',
  events: ['TRUNCATE'],
  fn: 'ims_prevent_delete',
};

/** Every table of the schema and its triggers, read with `db` (so it can also run inside a transaction). */
async function readSchema(db: pg.Client) {
  {
    const tables = await db.query<{ table: string }>(
      `SELECT c.relname AS table FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') AND c.relname <> '__EFMigrationsHistory'
        ORDER BY 1`,
    );
    const triggers = await db.query<TriggerRow>(
      `SELECT c.relname AS table, t.tgname AS name, t.tgenabled AS enabled, p.proname AS fn, t.tgtype::int AS tgtype
         FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace
         JOIN pg_proc p ON p.oid = t.tgfoid
        WHERE n.nspname = 'public' AND NOT t.tgisinternal
        ORDER BY 1, 2`,
    );
    const byTable = new Map<string, ReturnType<typeof describeTrigger>[]>();
    for (const row of triggers.rows) byTable.set(row.table, [...(byTable.get(row.table) ?? []), describeTrigger(row)]);
    return { tables: tables.rows.map((r) => r.table), byTable };
  }
}

const schema = () => withDb(readSchema);

describe('audit and no-delete protection (database catalog)', () => {
  it('every business table is audited and refuses DELETE and TRUNCATE, with enabled triggers', async () => {
    const { tables, byTable } = await schema();
    const business = tables.filter((t) => t !== 'audit_logs');
    // Every table found, including any added later, must carry the three protections.
    for (const table of business) {
      const extra = EXTRA_TRIGGERS[table] ?? [];
      // The catalog lists triggers by name.
      const expected = [AUDIT, ...extra, NO_DELETE, NO_TRUNCATE].sort((x, y) =>
        (x as { name: string }).name < (y as { name: string }).name ? -1 : 1,
      );
      expect(byTable.get(table), table).toEqual(expected);
    }
    // The known tables, so that a new one is a deliberate change here too.
    expect(business).toEqual(BUSINESS_TABLES);
  });

  it('audit_logs is append-only (written only by the audit trigger) and refuses TRUNCATE, and is not itself audited', async () => {
    const { tables, byTable } = await schema();
    expect(tables).toContain('audit_logs');
    expect(byTable.get('audit_logs')).toEqual([
      {
        name: 'append_only',
        enabled: true,
        timing: 'BEFORE',
        level: 'ROW',
        events: ['INSERT', 'DELETE', 'UPDATE'],
        fn: 'ims_audit_logs_append_only',
      },
      {
        name: 'no_truncate',
        enabled: true,
        timing: 'BEFORE',
        level: 'STATEMENT',
        events: ['TRUNCATE'],
        fn: 'ims_audit_logs_append_only',
      },
    ]);
  });

  it('detects a new table that was created without the protection (rolled back)', async () => {
    const found = await withDb(async (db) => {
      await db.query('BEGIN');
      try {
        await db.query('CREATE TABLE ims_unprotected_probe (id uuid PRIMARY KEY)');
        const { tables, byTable } = await readSchema(db);
        return { listed: tables.includes('ims_unprotected_probe'), triggers: byTable.get('ims_unprotected_probe') };
      } finally {
        await db.query('ROLLBACK');
      }
    });
    // The first test would fail on it: listed among the tables, with none of the three triggers.
    expect(found).toEqual({ listed: true, triggers: undefined });
    const { tables } = await schema();
    expect(tables).not.toContain('ims_unprotected_probe'); // nothing stayed
  });

  it('no event trigger or row-level security can bypass them', async () => {
    const result = await withDb((db) =>
      db.query<{ event_triggers: number; rls_tables: number }>(
        `SELECT (SELECT count(*)::int FROM pg_event_trigger) AS event_triggers,
                (SELECT count(*)::int FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                  WHERE n.nspname = 'public' AND c.relrowsecurity) AS rls_tables`,
      ),
    );
    expect(result.rows[0]).toEqual({ event_triggers: 0, rls_tables: 0 });
  });
});
