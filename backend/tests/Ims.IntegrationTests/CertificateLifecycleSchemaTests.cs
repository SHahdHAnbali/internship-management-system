using Ims.IntegrationTests.Infrastructure;
using Npgsql;

namespace Ims.IntegrationTests;

/// <summary>
/// Migration CertificateLifecycle (Certificates Phase 2H; AD-75 C16–C19, C23, C55): the Invalid state, the lifecycle
/// functions' hardening and the insert-only lifecycle events. The management itself, as the Worker's roles and through
/// its API, is tested in backend-workers/test/certificate-management.test.ts.
/// </summary>
public sealed class CertificateLifecycleSchemaTests(ImsApiFactory factory) : IClassFixture<ImsApiFactory>
{
    private readonly CancellationToken _ct = TestContext.Current.CancellationToken;

    private async Task<NpgsqlConnection> OpenAsync()
    {
        var connection = new NpgsqlConnection(factory.ConnectionString);
        await connection.OpenAsync(_ct);
        return connection;
    }

    [Fact]
    public async Task The_lifecycle_functions_are_hardened_and_not_executable_by_public()
    {
        await using var connection = await OpenAsync();
        Assert.Equal(
            "ims_reactivate_certificate:true:pg_catalog, public, pg_temp:false|" +
            "ims_reactivate_certificate_with_pdf:true:pg_catalog, public, pg_temp:false|" +
            "ims_request_certificate_correction:true:pg_catalog, public, pg_temp:false|" +
            "ims_revoke_certificate:true:pg_catalog, public, pg_temp:false",
            await EvaluationSql.ScalarAsync(connection, """
                SELECT string_agg(p.proname || ':' || p.prosecdef::text || ':' ||
                                  replace(array_to_string(p.proconfig, ','), 'search_path=', '') || ':' ||
                                  EXISTS (SELECT 1 FROM aclexplode(p.proacl) x WHERE x.grantee = 0 AND x.privilege_type = 'EXECUTE')::text,
                                  '|' ORDER BY p.proname)
                  FROM pg_proc p
                 WHERE p.proname IN ('ims_revoke_certificate', 'ims_request_certificate_correction',
                                     'ims_reactivate_certificate', 'ims_reactivate_certificate_with_pdf')
                """));
        Assert.Contains("'Invalid'", (string)(await EvaluationSql.ScalarAsync(connection,
            "SELECT pg_get_constraintdef(oid) FROM pg_constraint WHERE conname = 'ck_certificates_status'"))!);
    }

    [Fact]
    public async Task Revocation_needs_the_acting_hr_as_actor_and_a_reason()
    {
        await using var connection = await OpenAsync();
        Assert.Equal("certificates_revocation_values", (await EvaluationSql.RefusedAsync(connection,
            "SELECT ims_revoke_certificate(gen_random_uuid(), gen_random_uuid(), '   ', now())")).ConstraintName);
        Assert.Equal("certificates_management_actor", (await EvaluationSql.RefusedAsync(connection,
            "SELECT ims_revoke_certificate(gen_random_uuid(), gen_random_uuid(), 'Reason', now())")).ConstraintName);
    }

    [Fact]
    public async Task Lifecycle_events_are_insert_only_and_a_revocation_always_has_its_reason()
    {
        await using var connection = await OpenAsync();
        Assert.Equal("23001", (await EvaluationSql.RefusedAsync(connection,
            "TRUNCATE certificate_lifecycle_events")).SqlState);
        // A revocation without its reason (or with a blank one) is refused by the database itself.
        Assert.Equal("ck_certificate_lifecycle_events_reason", (await EvaluationSql.RefusedAsync(connection, """
            INSERT INTO certificate_lifecycle_events (id, certificate_id, kind, hr_id, reason, occurred_at)
            VALUES (gen_random_uuid(), gen_random_uuid(), 'Revoked', gen_random_uuid(), '  ', now())
            """)).ConstraintName);
        Assert.Equal("BEFORE UPDATE", await EvaluationSql.ScalarAsync(connection, """
            SELECT CASE WHEN t.tgtype & 2 = 2 THEN 'BEFORE' ELSE 'AFTER' END || CASE WHEN t.tgtype & 16 = 16 THEN ' UPDATE' ELSE '' END
              FROM pg_trigger t WHERE t.tgname = 'certificate_lifecycle_events_guard'
            """));
    }

    [Fact]
    public async Task C80_corrections_are_saved_only_by_the_hardened_function_insert_only_with_at_least_one_value()
    {
        await using var connection = await OpenAsync();
        // Migration CertificateCorrections (Phase 2H.1).
        Assert.Equal("true:pg_catalog, public, pg_temp:false", await EvaluationSql.ScalarAsync(connection, """
            SELECT p.prosecdef::text || ':' || replace(array_to_string(p.proconfig, ','), 'search_path=', '') || ':' ||
                   EXISTS (SELECT 1 FROM aclexplode(p.proacl) x WHERE x.grantee = 0 AND x.privilege_type = 'EXECUTE')::text
              FROM pg_proc p WHERE p.proname = 'ims_save_certificate_correction'
            """));
        Assert.Equal("certificates_correction_values", (await EvaluationSql.RefusedAsync(connection,
            "SELECT ims_save_certificate_correction(gen_random_uuid(), gen_random_uuid(), '  ', NULL, NULL, NULL, NULL, NULL, NULL, now())")).ConstraintName);
        Assert.Equal("certificates_management_actor", (await EvaluationSql.RefusedAsync(connection,
            "SELECT ims_save_certificate_correction(gen_random_uuid(), gen_random_uuid(), 'Name', NULL, NULL, NULL, NULL, NULL, NULL, now())")).ConstraintName);
        Assert.Equal("ck_certificate_corrections_any", (await EvaluationSql.RefusedAsync(connection, """
            INSERT INTO certificate_corrections (id, certificate_id, hr_id, created_at)
            VALUES (gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), now())
            """)).ConstraintName);
        Assert.Equal("23001", (await EvaluationSql.RefusedAsync(connection, "TRUNCATE certificate_corrections")).SqlState);
        // Removal (append-only reset rows): the same hardening; a reset row sets no value and names only known values.
        Assert.Equal("true:pg_catalog, public, pg_temp:false", await EvaluationSql.ScalarAsync(connection, """
            SELECT p.prosecdef::text || ':' || replace(array_to_string(p.proconfig, ','), 'search_path=', '') || ':' ||
                   EXISTS (SELECT 1 FROM aclexplode(p.proacl) x WHERE x.grantee = 0 AND x.privilege_type = 'EXECUTE')::text
              FROM pg_proc p WHERE p.proname = 'ims_reset_certificate_correction'
            """));
        Assert.Equal("ck_certificate_corrections_any", (await EvaluationSql.RefusedAsync(connection, """
            INSERT INTO certificate_corrections (id, certificate_id, hr_id, trainee_name, reset_fields, created_at)
            VALUES (gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), 'x', ARRAY['traineeName'], now())
            """)).ConstraintName);
        Assert.Equal("ck_certificate_corrections_reset_fields", (await EvaluationSql.RefusedAsync(connection, """
            INSERT INTO certificate_corrections (id, certificate_id, hr_id, reset_fields, created_at)
            VALUES (gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), ARRAY['grade'], now())
            """)).ConstraintName);
        Assert.Equal("certificates_correction_values", (await EvaluationSql.RefusedAsync(connection,
            "SELECT ims_reset_certificate_correction(gen_random_uuid(), gen_random_uuid(), 'grade', now())")).ConstraintName);
        Assert.Equal("BEFORE UPDATE", await EvaluationSql.ScalarAsync(connection, """
            SELECT CASE WHEN t.tgtype & 2 = 2 THEN 'BEFORE' ELSE 'AFTER' END || CASE WHEN t.tgtype & 16 = 16 THEN ' UPDATE' ELSE '' END
              FROM pg_trigger t WHERE t.tgname = 'certificate_corrections_guard'
            """));
    }
}
