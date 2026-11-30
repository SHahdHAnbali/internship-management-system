import type { Settings } from '../../../config';
import { Database } from '../../../db';
import {
  certificateOperationsReadiness,
  type CertificateOperationPrerequisite,
  type CertificateOperationsEnv,
} from '../activation';
import { BUNDLED_CERTIFICATE_ASSETS } from '../pdf/assets';
import { correctNextCertificate, type CorrectionResult } from './correct';
import { issueNextCertificate, type IssuanceResult } from './issue';

/**
 * The operational entry point of the certificate issuance and of the correction with a new PDF (Certificates
 * operational readiness, 2026-11-30). **Called only by the dedicated issuer Worker** (`src/issuer.ts`,
 * `ims-certificate-issuer`, owner decision option A, 2026-11-30) on its five daily invocations; no route and no
 * `ims-api` module imports it. Every run is refused until all the fail-closed gates of `activation.ts` hold, the HR
 * signature (C8) included, which no configuration can satisfy today.
 *
 * When every gate holds, one run is bounded: at most one issuance and then at most one correction (one Browser Run
 * request each; the pipelines' advisory-lock rendering slot keeps the 10 s Quick Action spacing, so the second is
 * usually throttled), each with its own claim, lease and stale-snapshot check (issue.ts, correct.ts). The general
 * `ims_app` connection claims and records failures; the separate `ims_issuer` connection is used only for the final
 * transition. Nothing is logged here beyond outcome names; no SMTP is sent (the Ready and Reactivated notices are
 * recorded by the database in the issuing transaction and delivered later by the e-mail job).
 *
 * Refused: `{ outcome: 'disabled', missing }`, before any database connection, R2 access or Browser Run request.
 */
export type CertificateOperationsRun =
  | { outcome: 'disabled'; missing: CertificateOperationPrerequisite[] }
  | { outcome: 'done'; issuance: IssuanceResult; correction: CorrectionResult };

export async function runCertificateOperations(
  env: CertificateOperationsEnv,
  settings: Pick<Settings, 'certificateEmails' | 'eventEmails' | 'databaseUrl'>,
  now: () => Date,
): Promise<CertificateOperationsRun> {
  const readiness = certificateOperationsReadiness(env, settings);
  if (!readiness.ready) return { outcome: 'disabled', missing: readiness.missing };

  const db = new Database(settings.databaseUrl);
  const issuerDb = new Database(env.ISSUER_DATABASE_URL!.trim());
  try {
    const shared = { db, issuerDb, browser: env.BROWSER!, bucket: env.FILES!, assets: BUNDLED_CERTIFICATE_ASSETS, now };
    const issuance = await issueNextCertificate({
      ...shared,
      activation: { ownerDecisions: ['hrSignature', 'certificateReadyEmail'] },
    });
    const correction = await correctNextCertificate({
      ...shared,
      activation: { ownerDecisions: ['hrSignature', 'reactivationEmail'] },
    });
    return { outcome: 'done', issuance, correction };
  } finally {
    await Promise.allSettled([db.close(), issuerDb.close()]);
  }
}
