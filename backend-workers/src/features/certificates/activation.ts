import type { Settings } from '../../config';
import type { BrowserRunBinding } from './pdf/browserRun';

/**
 * The activation gates of the certificate operations (issuance, correction with a new PDF, reactivation), read in one
 * place. **Fail closed:** every prerequisite must hold at once; a partial configuration never opens anything.
 *
 * - `hrSignature` (AD-75 C8, Deferred 1): the responsible HR's signature (collection, storage, rendering). It is a
 *   **code fact, not a setting**: `HR_SIGNATURE_IMPLEMENTED` records that the signature mechanism is built and approved
 *   (owner's final C8 review, 2026-12-06), and no environment value can change it. It never activates anything by
 *   itself: the operations still need every prerequisite below, `operatorAuthorization` (CERTIFICATE_OPERATIONS, set
 *   nowhere by default) included, and each issuance still needs the responsible HR's own signature (`signature.missing`
 *   otherwise). There is no placeholder, dummy or test signature.
 * - `certificateEmails` (C9, C20): the ready/reactivated e-mails must be deliverable (CERTIFICATE_EMAILS=enabled and
 *   EVENT_EMAILS=enabled), so an issuance or a reactivation is never left unannounced.
 * - `operatorAuthorization`: CERTIFICATE_OPERATIONS=enabled, the owner's explicit authorization for this environment.
 * - `applicationCredential`: DATABASE_URL, the `ims_app` connection (claims and failure records).
 * - `issuerCredential`: ISSUER_DATABASE_URL, the `ims_issuer` connection (a secret of the dedicated issuer Worker
 *   `ims-certificate-issuer` only, never of `ims-api`, Phase 2F.1), distinct from DATABASE_URL; never logged.
 * - `browserBinding`: the Browser Run binding (BROWSER).
 * - `certificateBucket`: the private R2 bucket (FILES).
 *
 * The result lists the missing prerequisites by name only (never a value).
 */
export const HR_SIGNATURE_IMPLEMENTED = true as boolean;

export type CertificateOperationPrerequisite =
  | 'hrSignature'
  | 'certificateEmails'
  | 'operatorAuthorization'
  | 'applicationCredential'
  | 'issuerCredential'
  | 'browserBinding'
  | 'certificateBucket';

export interface CertificateOperationsReadiness {
  ready: boolean;
  missing: CertificateOperationPrerequisite[];
}

/** What the gates read (the dedicated issuer Worker's environment; `ims-api` passes only what it has). */
export interface CertificateOperationsEnv {
  CERTIFICATE_OPERATIONS?: string;
  ISSUER_DATABASE_URL?: string;
  BROWSER?: BrowserRunBinding;
  FILES?: R2Bucket;
}

type GateSettings = Pick<Settings, 'certificateEmails' | 'eventEmails' | 'databaseUrl'>;

/** The gates every certificate operation shares: C8 (code), the e-mails, the operator's authorization. */
function sharedGates(env: CertificateOperationsEnv, settings: GateSettings): CertificateOperationPrerequisite[] {
  const missing: CertificateOperationPrerequisite[] = [];
  if (!HR_SIGNATURE_IMPLEMENTED) missing.push('hrSignature');
  if (!(settings.certificateEmails && settings.eventEmails)) missing.push('certificateEmails');
  if ((env.CERTIFICATE_OPERATIONS?.trim().toLowerCase() ?? '') !== 'enabled') missing.push('operatorAuthorization');
  return missing;
}

/** The issuance and the corrected-PDF completion (the dedicated issuer Worker): every gate. */
export function certificateOperationsReadiness(
  env: CertificateOperationsEnv,
  settings: GateSettings,
): CertificateOperationsReadiness {
  const missing = sharedGates(env, settings);
  if (settings.databaseUrl.trim() === '') missing.push('applicationCredential');
  const issuer = env.ISSUER_DATABASE_URL?.trim() ?? '';
  if (issuer === '' || issuer === settings.databaseUrl.trim()) missing.push('issuerCredential');
  if (!env.BROWSER) missing.push('browserBinding');
  if (!env.FILES) missing.push('certificateBucket');
  return { ready: missing.length === 0, missing };
}

/**
 * The HR reactivation without a correction (C19, C20) in `ims-api`: it re-validates the stored PDF and runs through the
 * `ims_app` lifecycle function, so it needs neither the issuer credential (which `ims-api` never has, Phase 2F.1) nor
 * Browser Run; only the shared gates: C8 (no certificate can be Valid before it), e-mail B deliverable, and the
 * operator's authorization. Null: refused.
 */
export function reactivationActivation(
  env: CertificateOperationsEnv,
  settings: GateSettings,
): { ownerDecisions: readonly string[] } | null {
  return sharedGates(env, settings).length === 0 ? { ownerDecisions: ['reactivationEmail'] } : null;
}
