import { env } from 'cloudflare:workers';
import { describe, expect, it, vi } from 'vitest';
import {
  certificateOperationsReadiness,
  HR_SIGNATURE_IMPLEMENTED,
  reactivationActivation,
  type CertificateOperationsEnv,
} from '../src/features/certificates/activation';
import { runCertificateOperations } from '../src/features/certificates/issuance/operations';
import issuer, { ISSUER_CRONS, runIssuerJob, type IssuerEnv } from '../src/issuer';

/**
 * Certificates operational readiness (2026-11-30) and the dedicated issuer Worker `ims-certificate-issuer` (owner
 * decision, option A): the fail-closed gates, the operational entry point and the Worker's scheduled-only surface. The
 * HR signature (C8) is implemented (owner's final review, 2026-12-06), so the gate that keeps everything off by default
 * is the operator's explicit authorization (CERTIFICATE_OPERATIONS, set in no configuration file): these tests prove
 * that without it, or without any other prerequisite, nothing runs before a database connection, R2 access or Browser
 * Run request, and that only a complete configuration opens the pipelines. No real resource is used.
 */
const unreachableDb = 'postgres://nobody:nothing@127.0.0.1:1/none'; // any connection attempt would fail the run
const issuerDb = 'postgres://issuer:nothing@127.0.0.1:1/none';

function complete() {
  const browser = { quickAction: vi.fn(async () => new Response('%PDF')) };
  const bucket = { put: vi.fn(), get: vi.fn(), head: vi.fn() };
  const issuerEnv: IssuerEnv = {
    DATABASE_URL: unreachableDb,
    ISSUER_DATABASE_URL: issuerDb,
    CERTIFICATE_OPERATIONS: 'enabled',
    CERTIFICATE_EMAILS: 'enabled',
    EVENT_EMAILS: 'enabled',
    BROWSER: browser,
    FILES: bucket as unknown as R2Bucket,
  };
  const settings = { certificateEmails: true, eventEmails: true, databaseUrl: unreachableDb };
  return { browser, bucket, issuerEnv, settings };
}

/** A deployed issuer before the operator's explicit authorization: everything else set, CERTIFICATE_OPERATIONS absent. */
function unauthorized() {
  const parts = complete();
  return { ...parts, issuerEnv: { ...parts.issuerEnv, CERTIFICATE_OPERATIONS: undefined } };
}

/** Captures console output (JSON lines parsed) while `work` runs. */
async function captured<T>(work: () => Promise<T>) {
  const lines: string[] = [];
  for (const m of ['log', 'info', 'warn', 'error'] as const)
    vi.spyOn(console, m).mockImplementation((...args: unknown[]) => void lines.push(args.map(String).join(' ')));
  try {
    const result = await work();
    return { result, lines, parsed: lines.map((l) => JSON.parse(l) as Record<string, unknown>) };
  } finally {
    vi.restoreAllMocks();
  }
}

const sources = import.meta.glob('../src/**/*.ts', { query: '?raw', import: 'default', eager: true });
const configs = import.meta.glob(['../wrangler.jsonc', '../wrangler.issuer.jsonc'], {
  query: '?raw',
  import: 'default',
  eager: true,
});
const apiConfig = configs['../wrangler.jsonc'] as string;
const issuerConfig = configs['../wrangler.issuer.jsonc'] as string;
/** The JSONC without its comments (no comment marker appears inside a string value of these files). */
const parse = (jsonc: string) =>
  JSON.parse(
    jsonc
      .replace(/^\s*\/\/.*$/gm, '')
      .replace(/\s\/\/[^"\n]*$/gm, '')
      .replace(/,(\s*[}\]])/g, '$1'),
  );

describe('activation gates (fail closed)', () => {
  it('the HR signature (C8) is a code fact, now implemented; it opens nothing without the operator authorization', () => {
    expect(HR_SIGNATURE_IMPLEMENTED).toBe(true);
    const { issuerEnv, settings } = unauthorized();
    expect(certificateOperationsReadiness(issuerEnv, settings)).toEqual({
      ready: false,
      missing: ['operatorAuthorization'],
    });
    // No other variable stands in for it (a C8 or signature "switch" is not a setting).
    const named = { ...issuerEnv, HR_SIGNATURE: 'enabled', C8: 'enabled' } as CertificateOperationsEnv;
    expect(certificateOperationsReadiness(named, settings).missing).toEqual(['operatorAuthorization']);
  });

  it('only a complete configuration is ready', () => {
    const { issuerEnv, settings } = complete();
    expect(certificateOperationsReadiness(issuerEnv, settings)).toEqual({ ready: true, missing: [] });
  });

  it('the repository configures no activation: neither Worker sets CERTIFICATE_OPERATIONS or the e-mail switches', () => {
    for (const config of [apiConfig, issuerConfig].map(parse)) {
      expect(config.vars?.CERTIFICATE_OPERATIONS).toBeUndefined();
      expect(config.vars?.CERTIFICATE_EMAILS).toBeUndefined();
    }
    expect(parse(issuerConfig).vars).toBeUndefined();
  });

  it('every other prerequisite is required too, each on its own; a partial configuration opens nothing', () => {
    const { issuerEnv, settings } = complete();
    const cases: [Partial<IssuerEnv>, Partial<typeof settings>, string][] = [
      [{}, { certificateEmails: false }, 'certificateEmails'],
      [{}, { eventEmails: false }, 'certificateEmails'],
      [{ CERTIFICATE_OPERATIONS: undefined }, {}, 'operatorAuthorization'],
      [{ CERTIFICATE_OPERATIONS: 'true' }, {}, 'operatorAuthorization'],
      [{ CERTIFICATE_OPERATIONS: 'disabled' }, {}, 'operatorAuthorization'],
      [{}, { databaseUrl: '' }, 'applicationCredential'],
      [{ ISSUER_DATABASE_URL: undefined }, {}, 'issuerCredential'],
      [{ ISSUER_DATABASE_URL: '  ' }, {}, 'issuerCredential'],
      [{ ISSUER_DATABASE_URL: unreachableDb }, {}, 'issuerCredential'], // ims_app's connection is not the issuer's
      [{ BROWSER: undefined }, {}, 'browserBinding'],
      [{ FILES: undefined }, {}, 'certificateBucket'],
    ];
    for (const [envChange, settingsChange, expected] of cases) {
      const readiness = certificateOperationsReadiness(
        { ...issuerEnv, ...envChange },
        { ...settings, ...settingsChange },
      );
      expect(readiness.ready).toBe(false);
      expect(readiness.missing).toEqual([expected]);
    }
  });

  it('HR reactivation in ims-api needs no issuer credential or Browser Run (Phase 2F.1); off without its switches', () => {
    const { settings } = complete();
    // ims-api's own environment: no issuer credential, no Browser Run. Refused without the operator authorization or
    // without deliverable e-mails; opened only with both (the reactivation e-mail decision).
    expect(reactivationActivation({}, settings)).toBeNull();
    expect(
      reactivationActivation({ CERTIFICATE_OPERATIONS: 'enabled' }, { ...settings, certificateEmails: false }),
    ).toBeNull();
    expect(
      reactivationActivation({ CERTIFICATE_OPERATIONS: 'enabled' }, { ...settings, eventEmails: false }),
    ).toBeNull();
    expect(reactivationActivation({ CERTIFICATE_OPERATIONS: 'enabled' }, settings)).toEqual({
      ownerDecisions: ['reactivationEmail'],
    });
  });
});

describe('the dedicated issuer Worker ims-certificate-issuer (option A)', () => {
  it('its configuration: separate name, entry and build; the five daily invocations; no HTTP surface; no secret', () => {
    const config = parse(issuerConfig);
    expect(config.name).toBe('ims-certificate-issuer');
    expect(config.main).toBe('src/issuer.ts');
    expect(config.triggers).toEqual({ crons: ['5 3,21,22 * * *', '0 6,7 * * *'] });
    expect(config.triggers.crons).toEqual([...ISSUER_CRONS]);
    expect(config.workers_dev).toBe(false);
    expect(config.preview_urls).toBe(false);
    for (const key of ['routes', 'route', 'vars', 'services', 'durable_objects', 'kv_namespaces'])
      expect(config[key]).toBeUndefined();
    expect(config.alias).toEqual({
      '@ims/certificate-renderer': '../frontend/src/features/admin/certificate/renderCertificateMarkup.ts',
    });
    expect(config.browser).toEqual({ binding: 'BROWSER' });
    expect(config.r2_buckets).toEqual([{ binding: 'FILES', bucket_name: 'ims-files' }]);
    // Five times a day exactly: 03:05, 21:05 and 22:05; 06:00 and 07:00 UTC; no hourly schedule.
    const times = ISSUER_CRONS.flatMap((c) => {
      const [minute, hours] = c.split(' ');
      return hours!.split(',').map((h) => `${h.padStart(2, '0')}:${minute!.padStart(2, '0')}`);
    });
    expect(times.sort()).toEqual(['03:05', '06:00', '07:00', '21:05', '22:05']);
  });

  it('ims-api keeps none of it: no issuer credential, Browser Run binding, renderer alias or new trigger', () => {
    const config = parse(apiConfig);
    expect(config.name).toBe('ims-api');
    expect(config.triggers).toEqual({ crons: ['5 3,21,22 * * *', '0 6,7 * * *'] });
    expect(apiConfig).not.toMatch(/ISSUER_DATABASE_URL|"browser"|"alias"|certificate-renderer|CERTIFICATE_OPERATIONS/);
    // The issuance pipeline is reachable only from the issuer entry, never from ims-api's modules.
    const importers = Object.entries(sources)
      .filter(([path]) => !path.endsWith('/issuance/operations.ts'))
      .filter(([, text]) => /issuance\/operations|runCertificateOperations/.test(text as string))
      .map(([path]) => path);
    expect(importers).toEqual(['../src/issuer.ts']);
    expect(sources['../src/issuer.ts'] as string).not.toMatch(/from '\.\/(app|index|scheduled)'/);
    for (const [path, text] of Object.entries(sources)) {
      if (path === '../src/issuer.ts') continue;
      expect(text as string, path).not.toMatch(/from '(\.\.?\/)+issuer'/);
    }
  });

  it('no HTTP issuance endpoint: every request gets an empty 404', async () => {
    for (let i = 0; i < 3; i++) {
      const response = issuer.fetch();
      expect(response.status).toBe(404);
      expect(await response.text()).toBe('');
    }
  });

  it('each of the five invocations: refused without the operator authorization, before any database, R2 or Browser Run', async () => {
    const invocations: [string, Date][] = [
      [ISSUER_CRONS[0], new Date('2020-01-15T03:05:00Z')],
      [ISSUER_CRONS[0], new Date('2020-01-15T21:05:00Z')],
      [ISSUER_CRONS[0], new Date('2020-01-15T22:05:00Z')],
      [ISSUER_CRONS[1], new Date('2020-01-15T06:00:00Z')],
      [ISSUER_CRONS[1], new Date('2020-01-15T07:00:00Z')],
    ];
    for (const [cron, now] of invocations) {
      const { browser, bucket, issuerEnv } = unauthorized();
      const { parsed, lines } = await captured(() => runIssuerJob(cron, issuerEnv, () => now));
      expect(parsed).toEqual([
        { level: 'info', message: 'Certificate operations skipped', cron, missing: ['operatorAuthorization'] },
      ]);
      expect(browser.quickAction).not.toHaveBeenCalled();
      expect(bucket.put).not.toHaveBeenCalled();
      expect(bucket.get).not.toHaveBeenCalled();
      expect(lines.join('\n')).not.toMatch(/postgres:|nothing@|issuer:/);
    }
  });

  it('missing configuration and an unknown cron: safe skips, names only', async () => {
    const { parsed } = await captured(() => runIssuerJob(ISSUER_CRONS[0], {}, () => new Date()));
    expect(parsed[0]).toMatchObject({ message: 'Certificate operations skipped' });
    expect(parsed[0]!.missing).toEqual([
      'certificateEmails',
      'operatorAuthorization',
      'applicationCredential',
      'issuerCredential',
      'browserBinding',
      'certificateBucket',
    ]);
    const unknown = await captured(() => runIssuerJob('*/5 * * * *', complete().issuerEnv, () => new Date()));
    expect(unknown.parsed).toEqual([
      { level: 'warn', message: 'Unknown Cron Trigger; nothing run', cron: '*/5 * * * *' },
    ]);
  });

  it('overlapping invocations of both triggers: each refused independently; nothing rendered or stored', async () => {
    const { browser, bucket, issuerEnv } = unauthorized();
    const { parsed } = await captured(() =>
      Promise.all(
        [...ISSUER_CRONS, ...ISSUER_CRONS, ISSUER_CRONS[0]].map((c) => runIssuerJob(c, issuerEnv, () => new Date())),
      ),
    );
    expect(parsed.filter((p) => p.message === 'Certificate operations skipped')).toHaveLength(5);
    expect(browser.quickAction).not.toHaveBeenCalled();
    expect(bucket.put).not.toHaveBeenCalled();
  });

  it('the scheduled handler runs the job through the execution context', async () => {
    const { issuerEnv } = unauthorized();
    const pending: Promise<unknown>[] = [];
    const { parsed } = await captured(async () => {
      issuer.scheduled(
        { cron: ISSUER_CRONS[1], scheduledTime: Date.now(), noRetry() {} } as ScheduledController,
        issuerEnv,
        { waitUntil: (p: Promise<unknown>) => void pending.push(p), passThroughOnException() {} } as ExecutionContext,
      );
      await Promise.all(pending);
    });
    expect(pending).toHaveLength(1);
    expect(parsed[0]).toMatchObject({ message: 'Certificate operations skipped', missing: ['operatorAuthorization'] });
  });
});

describe('the operational entry point', () => {
  it('without the operator authorization: refused before any database connection, R2 access or Browser Run request', async () => {
    const { browser, bucket, issuerEnv, settings } = unauthorized();
    const { result, lines } = await captured(() => runCertificateOperations(issuerEnv, settings, () => new Date()));
    expect(result).toEqual({ outcome: 'disabled', missing: ['operatorAuthorization'] });
    expect(browser.quickAction).not.toHaveBeenCalled();
    expect(bucket.put).not.toHaveBeenCalled();
    expect(lines.join('\n')).not.toMatch(/postgres:|nothing@|issuer:/);
  });

  it('a complete configuration opens the pipelines (no test override): it goes on to the database', async () => {
    const { browser, bucket, issuerEnv, settings } = complete();
    // The unreachable database is the first thing it touches: the connection fails, nothing is rendered or stored.
    await expect(runCertificateOperations(issuerEnv, settings, () => new Date())).rejects.toThrow();
    expect(browser.quickAction).not.toHaveBeenCalled();
    expect(bucket.put).not.toHaveBeenCalled();
  });

  it('the ims-api test runtime has no Browser Run binding', () => {
    expect((env as unknown as Record<string, unknown>).BROWSER).toBeUndefined();
  });
});
