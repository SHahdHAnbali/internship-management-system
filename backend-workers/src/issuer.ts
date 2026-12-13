import { Database } from './db';
import type { CertificateOperationsEnv } from './features/certificates/activation';
import { runCertificateOperations } from './features/certificates/issuance/operations';
import {
  parseBackfillGate,
  runPreviewBackfill,
  type BackfillBrowser,
  type BackfillOutcome,
  type PdfjsSources,
} from './features/certificates/pdf/historicalPreview';

/**
 * `ims-certificate-issuer` (owner decision, option A, 2026-11-30): the dedicated Worker of the certificate issuance and
 * of the corrected-PDF completion. Configured by `wrangler.issuer.jsonc`, separate from `ims-api` (`wrangler.jsonc`).
 *
 * - **Scheduled only.** The same five daily invocations as `ims-api` (03:05, 21:05, 22:05, 06:00 and 07:00 UTC, as two
 *   cron expressions); every run processes at most one issuance and one corrected-PDF completion
 *   (`runCertificateOperations`). An unknown cron runs nothing.
 * - **No HTTP surface.** It has no route, workers.dev or preview URL; any request that still reaches it gets an empty
 *   404. Nothing here issues on request.
 * - **Credential isolation (Phase 2F.1).** It alone holds ISSUER_DATABASE_URL (`ims_issuer`, the final transition only)
 *   besides its own DATABASE_URL (`ims_app`, claims and failure records); `ims-api` never has the issuer credential.
 * - **Fail closed.** Refused before any database, R2 or Browser Run access unless every gate of
 *   `features/certificates/activation.ts` holds, the HR signature (C8, a code constant) included. Logs carry outcome and
 *   prerequisite names only, never a value, an id or a credential.
 */
export const ISSUER_CRONS = ['5 3,21,22 * * *', '0 6,7 * * *'] as const;

export interface IssuerEnv extends CertificateOperationsEnv {
  /** Secret: the `ims_app` connection (never an owner or administrator credential). */
  DATABASE_URL?: string;
  /** Must match `ims-api`'s certificate e-mail activation: the Ready/Reactivated notices must be deliverable. */
  CERTIFICATE_EMAILS?: string;
  EVENT_EMAILS?: string;
  /**
   * Temporary, normally absent: `prepare|confirm:<certificateId>:<attempt>` runs that one-time action for the one
   * certificate issued before preview images existed (historicalPreview.ts). Set and removed by the owner per action.
   */
  PREVIEW_BACKFILL?: string;
}

const loadPdfjs = async (): Promise<PdfjsSources> =>
  (await import('./features/certificates/pdf/pdfjsSources')).PDFJS_SOURCES;

/**
 * The one-time historical preview, after this run's ordinary operations: nothing unless PREVIEW_BACKFILL is set (null);
 * a malformed value does nothing. A `prepare` waits for a run that made no preview image (one quick action per run).
 * Never throws: the issuance has already run and is not affected.
 */
export async function runPreviewBackfillJob(
  env: IssuerEnv,
  previewsThisRun: number,
  now: () => Date,
  pdfjs: () => Promise<PdfjsSources> = loadPdfjs,
): Promise<BackfillOutcome | null> {
  if (!env.PREVIEW_BACKFILL?.trim()) return null;
  const gate = parseBackfillGate(env.PREVIEW_BACKFILL);
  if (!gate) return 'backfill.gate_invalid';
  if (gate.action === 'prepare' && previewsThisRun > 0) return 'backfill.deferred';
  const db = new Database(env.DATABASE_URL?.trim() ?? '');
  try {
    return await runPreviewBackfill(
      {
        browser: env.BROWSER as unknown as BackfillBrowser,
        bucket: env.FILES!,
        db,
        now,
        pdfjs: gate.action === 'prepare' ? await pdfjs() : { library: '', worker: '' },
      },
      gate,
    );
  } catch {
    return 'render.failed';
  } finally {
    await db.close().catch(() => undefined);
  }
}

const enabled = (value: string | undefined) => (value?.trim().toLowerCase() ?? '') === 'enabled';

export async function runIssuerJob(cron: string, env: IssuerEnv, now: () => Date): Promise<void> {
  if (!(ISSUER_CRONS as readonly string[]).includes(cron)) {
    console.warn(JSON.stringify({ level: 'warn', message: 'Unknown Cron Trigger; nothing run', cron }));
    return;
  }
  try {
    const result = await runCertificateOperations(
      env,
      {
        databaseUrl: env.DATABASE_URL?.trim() ?? '',
        certificateEmails: enabled(env.CERTIFICATE_EMAILS),
        eventEmails: enabled(env.EVENT_EMAILS),
      },
      now,
    );
    console.log(
      JSON.stringify(
        result.outcome === 'disabled'
          ? { level: 'info', message: 'Certificate operations skipped', cron, missing: result.missing }
          : {
              level: 'info',
              message: 'Certificate operations run',
              cron,
              issuance: result.issuance.outcome,
              correction: result.correction.outcome,
            },
      ),
    );
    if (result.outcome === 'done') {
      const backfill = await runPreviewBackfillJob(env, result.previews.length, now);
      // The outcome code only: never the certificate, a key or a hash.
      if (backfill)
        console.log(JSON.stringify({ level: 'info', message: 'Certificate preview backfill', cron, backfill }));
    }
  } catch (error) {
    // The pipelines record every failure on their attempts; an unrecorded claim is resolved after its lease.
    console.error(
      JSON.stringify({
        level: 'error',
        message: 'Certificate operations run failed',
        cron,
        error: error instanceof Error ? error.name : 'Error',
      }),
    );
    throw error;
  }
}

export default {
  fetch(): Response {
    return new Response(null, { status: 404 });
  },
  scheduled(controller: ScheduledController, env: IssuerEnv, ctx: ExecutionContext): void {
    ctx.waitUntil(runIssuerJob(controller.cron, env, () => new Date()));
  },
} satisfies ExportedHandler<IssuerEnv>;
