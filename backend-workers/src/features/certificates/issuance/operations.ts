import type { Settings } from '../../../config';
import { Database } from '../../../db';
import {
  certificateOperationsReadiness,
  type CertificateOperationPrerequisite,
  type CertificateOperationsEnv,
} from '../activation';
import { BUNDLED_CERTIFICATE_ASSETS } from '../pdf/assets';
import { correctNextCertificate, type CorrectionResult } from './correct';
import {
  generateAndRecordPreview,
  type PreviewBrowser,
  type PreviewDependencies,
  type PreviewOutcome,
} from '../pdf/previewImage';
import { issueNextCertificate, type IssuanceResult, type IssuedArtifact } from './issue';

/**
 * The operational entry point of the certificate issuance and of the correction with a new PDF (Certificates
 * operational readiness, 2026-11-30). **Called only by the dedicated issuer Worker** (`src/issuer.ts`,
 * `ims-certificate-issuer`, owner decision option A, 2026-11-30) on its five daily invocations; no route and no
 * `ims-api` module imports it. Every run is refused until all the fail-closed gates of `activation.ts` hold: the HR
 * signature (C8, implemented) and the explicit operational switches (CERTIFICATE_OPERATIONS and the e-mails), the
 * two credentials and the two bindings, none of which is set by default.
 *
 * When every gate holds, one run is bounded: at most one correction and then at most one issuance (one Browser Run
 * request each; the pipelines' advisory-lock rendering slot keeps the 10 s Quick Action spacing, so the second is
 * throttled whenever the first rendered), each with its own claim, lease and stale-snapshot check (issue.ts,
 * correct.ts). Phase 5.3-G7 / WP3 (owner decision WP3-D9, F-03): the correction goes first, so a correction that is
 * actually ready gets the rendering; when none is (idle: nothing claimed, nothing rendered), the issuance proceeds in
 * the same run. Strict priority: a continuous flow of ready corrections would delay the issuance (no alternation;
 * that would be a separate owner decision). The general
 * `ims_app` connection claims and records failures; the separate `ims_issuer` connection is used only for the final
 * transition. Nothing is logged here beyond outcome names; no SMTP is sent (the Ready and Reactivated notices are
 * recorded by the database in the issuing transaction and delivered later by the e-mail job).
 *
 * Refused: `{ outcome: 'disabled', missing }`, before any database connection, R2 access or Browser Run request.
 */
export type CertificateOperationsRun =
  | { outcome: 'disabled'; missing: CertificateOperationPrerequisite[] }
  | { outcome: 'done'; issuance: IssuanceResult; correction: CorrectionResult; previews: PreviewOutcome[] };

/**
 * The preview images of the PDFs issued in this run, one after the other: each Browser Run request waits until 11 s after
 * the latest one (the PDFs' and the previous preview's), so the Free Quick Action spacing holds. Never throws; every
 * outcome is a code, and a failed preview leaves the certificate as issued (its link preview stays the generic one).
 */
export async function makePreviews(deps: PreviewDependencies, artifacts: IssuedArtifact[]): Promise<PreviewOutcome[]> {
  const outcomes: PreviewOutcome[] = [];
  let last = artifacts.reduce((t, a) => Math.max(t, a.renderedAt.getTime()), 0);
  for (const artifact of artifacts) {
    outcomes.push(
      await generateAndRecordPreview(deps, {
        certificateId: artifact.certificateId,
        pdfSha256: artifact.pdfSha256,
        html: artifact.html,
        orientation: artifact.orientation,
        pdfRenderedAt: new Date(last),
      }),
    );
    last = deps.now().getTime();
  }
  return outcomes;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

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
    // LinkedIn preview images (owner decision 2026-12-12): told about each PDF issued or reactivated in this run, then
    // made after both operations, so they never sit between the two operations' rendering-slot checks.
    const artifacts: IssuedArtifact[] = [];
    const shared = {
      db,
      issuerDb,
      browser: env.BROWSER!,
      bucket: env.FILES!,
      assets: BUNDLED_CERTIFICATE_ASSETS,
      now,
      issued: (artifact: IssuedArtifact) => void artifacts.push(artifact),
    };
    const correction = await correctNextCertificate({
      ...shared,
      activation: { ownerDecisions: ['hrSignature', 'reactivationEmail'] },
    });
    const issuance = await issueNextCertificate({
      ...shared,
      activation: { ownerDecisions: ['hrSignature', 'certificateReadyEmail'] },
    });
    const previews = await makePreviews(
      { browser: env.BROWSER! as unknown as PreviewBrowser, bucket: env.FILES!, db, now, sleep },
      artifacts,
    );
    return { outcome: 'done', issuance, correction, previews };
  } finally {
    await Promise.allSettled([db.close(), issuerDb.close()]);
  }
}
