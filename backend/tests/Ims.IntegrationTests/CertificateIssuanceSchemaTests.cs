using Ims.IntegrationTests.Infrastructure;
using Npgsql;

namespace Ims.IntegrationTests;

/// <summary>
/// Migration CertificateIssuance (Certificates Phase 2F; AD-75 C10, C13–C15): the issuance function's hardening, the
/// certificate guard's issuance rules and the PDF attempts' protection. The whole issuance, as the Worker's
/// least-privilege role, is tested in backend-workers/test/certificate-issuance.test.ts.
/// </summary>
public sealed class CertificateIssuanceSchemaTests(ImsApiFactory factory) : IClassFixture<ImsApiFactory>
{
    private readonly CancellationToken _ct = TestContext.Current.CancellationToken;

    private async Task<NpgsqlConnection> OpenAsync()
    {
        var connection = new NpgsqlConnection(factory.ConnectionString);
        await connection.OpenAsync(_ct);
        return connection;
    }

    /// <summary>A Preparing certificate of a training with a submitted final evaluation; returns its id.</summary>
    private static async Task<Guid> PreparingAsync(NpgsqlConnection connection)
    {
        var (application, assignment, mentor) = await EvaluationSql.TrainingAsync(connection);
        var evaluation = await EvaluationSql.EvaluationAsync(connection, application, assignment, ", comment, hiring_recommendation", ", 'Comment', 'Yes'");
        await EvaluationSql.ExecuteAsync(connection,
            $"UPDATE evaluations SET status = 'Submitted', submitted_by_id = '{mentor}', submitted_at = now() WHERE id = '{evaluation}'");
        var id = Guid.CreateVersion7();
        await EvaluationSql.ExecuteAsync(connection, $"""
            INSERT INTO certificates (id, application_id, evaluation_id, status, eligible, missing_items, created_at, updated_at)
              VALUES ('{id}', '{application}', '{evaluation}', 'Preparing', true, ARRAY[]::text[], now(), now())
            """);
        return id;
    }

    [Fact]
    public async Task The_issuance_function_is_a_hardened_security_definer_not_executable_by_public()
    {
        await using var connection = await OpenAsync();
        Assert.Equal(
            "true|search_path=pg_catalog, public, pg_temp|false",
            await EvaluationSql.ScalarAsync(connection, """
                SELECT p.prosecdef::text || '|' || array_to_string(p.proconfig, ',') || '|' ||
                       EXISTS (SELECT 1 FROM aclexplode(p.proacl) x WHERE x.grantee = 0 AND x.privilege_type = 'EXECUTE')::text
                  FROM pg_proc p WHERE p.proname = 'ims_issue_certificate'
                """));
    }

    [Fact]
    public async Task Issuance_needs_the_function_and_the_issuer_role_and_a_verification_code_never_changes()
    {
        await using var connection = await OpenAsync();
        var id = await PreparingAsync(connection);

        Assert.Equal("certificates_issued_by_function", (await EvaluationSql.RefusedAsync(connection,
            $"UPDATE certificates SET status = 'Valid' WHERE id = '{id}'")).ConstraintName);
        // Phase 2F.1: only a session of the issuance role ims_issuer (not created in this schema-only database) may issue.
        Assert.Equal("certificates_issuer_role", (await EvaluationSql.RefusedAsync(connection,
            $"SELECT ims_issue_certificate('{id}', gen_random_uuid(), 'ar', '{{}}', NULL, gen_random_uuid(), repeat('a', 64), 2048, now(), gen_random_uuid(), gen_random_uuid())")).ConstraintName);

        // C79: 128 bits as 26 Crockford Base32 characters; the 60-bit form of Phase 2F is refused.
        Assert.Equal("ck_certificates_verification_code", (await EvaluationSql.RefusedAsync(connection,
            $"UPDATE certificates SET verification_code = 'ABCDEFGHJKMN' WHERE id = '{id}'")).ConstraintName);
        await EvaluationSql.ExecuteAsync(connection, $"UPDATE certificates SET verification_code = '0ABCDEFGHJKMNPQRSTVWXYZ012' WHERE id = '{id}'");
        Assert.Equal("certificates_verification_code_immutable", (await EvaluationSql.RefusedAsync(connection,
            $"UPDATE certificates SET verification_code = '0ABCDEFGHJKMNPQRSTVWXYZ013' WHERE id = '{id}'")).ConstraintName);
    }

    [Fact]
    public async Task The_visibility_function_is_a_hardened_security_definer_and_Public_is_allowed_only_once_issued()
    {
        await using var connection = await OpenAsync();
        // Migration CertificateVisibility (Phase 2G): the trainee's Private ⇄ Public switch, never by PUBLIC.
        Assert.Equal(
            "true|search_path=pg_catalog, public, pg_temp|false",
            await EvaluationSql.ScalarAsync(connection, """
                SELECT p.prosecdef::text || '|' || array_to_string(p.proconfig, ',') || '|' ||
                       EXISTS (SELECT 1 FROM aclexplode(p.proacl) x WHERE x.grantee = 0 AND x.privilege_type = 'EXECUTE')::text
                  FROM pg_proc p WHERE p.proname = 'ims_set_certificate_visibility'
                """));
        Assert.Equal("CHECK (((visibility)::text = ANY ((ARRAY['Private'::character varying, 'Public'::character varying])::text[])))",
            await EvaluationSql.ScalarAsync(connection,
                "SELECT pg_get_constraintdef(oid) FROM pg_constraint WHERE conname = 'ck_certificates_visibility'"));

        // A Preparing record has no visibility; only the function's trainee actor may call it.
        var id = await PreparingAsync(connection);
        Assert.Equal("ck_certificates_issuance", (await EvaluationSql.RefusedAsync(connection,
            $"UPDATE certificates SET visibility = 'Public' WHERE id = '{id}'")).ConstraintName);
        Assert.Equal("certificates_visibility_by_trainee", (await EvaluationSql.RefusedAsync(connection,
            $"SELECT ims_set_certificate_visibility('{id}', gen_random_uuid(), 'Public', now())")).ConstraintName);
    }

    [Fact]
    public async Task A_pdf_attempt_is_created_pending_resolved_once_and_never_deleted()
    {
        await using var connection = await OpenAsync();
        var id = await PreparingAsync(connection);
        string Insert(string status) => $"""
            INSERT INTO certificate_pdf_attempts (id, certificate_id, storage_key, status, created_at)
              VALUES (gen_random_uuid(), '{id}', 'certificates/{id}/' || gen_random_uuid() || '.pdf', '{status}', now())
            """;

        // Not before the certificate has its verification code (the QR code is printed on the PDF).
        Assert.Equal("certificate_pdf_attempts_certificate_preparing", (await EvaluationSql.RefusedAsync(connection, Insert("Pending"))).ConstraintName);
        await EvaluationSql.ExecuteAsync(connection, $"UPDATE certificates SET verification_code = '0QRSTVWXYZ23456789ABCDEFGH' WHERE id = '{id}'");
        Assert.Equal("certificate_pdf_attempts_created_pending", (await EvaluationSql.RefusedAsync(connection, Insert("Issued"))).ConstraintName);
        await EvaluationSql.ExecuteAsync(connection, Insert("Pending"));
        Assert.Equal("ux_certificate_pdf_attempts_certificate_id", (await EvaluationSql.RefusedAsync(connection, Insert("Pending"))).ConstraintName);

        await EvaluationSql.ExecuteAsync(connection,
            $"UPDATE certificate_pdf_attempts SET status = 'Failed', reason = 'browser.unavailable', resolved_at = now() WHERE certificate_id = '{id}'");
        Assert.Equal("certificate_pdf_attempts_resolved_immutable", (await EvaluationSql.RefusedAsync(connection,
            $"UPDATE certificate_pdf_attempts SET reason = 'render.failed' WHERE certificate_id = '{id}'")).ConstraintName);
        Assert.Equal("23001", (await EvaluationSql.RefusedAsync(connection,
            $"DELETE FROM certificate_pdf_attempts WHERE certificate_id = '{id}'")).SqlState);
    }
}
