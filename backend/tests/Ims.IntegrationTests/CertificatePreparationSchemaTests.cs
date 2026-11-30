using Ims.IntegrationTests.Infrastructure;
using Npgsql;

namespace Ims.IntegrationTests;

/// <summary>
/// Migration CertificatePreparation (Certificates Phase 2B; AD-75 C1–C4): the certificate record, created Preparing by
/// the Worker for an eligible training, one per training and per final evaluation, with its database guard and the usual
/// protection. The Worker's behaviour is tested in backend-workers/test/certificate-preparation.test.ts.
/// </summary>
public sealed class CertificatePreparationSchemaTests(ImsApiFactory factory) : IClassFixture<ImsApiFactory>
{
    private readonly CancellationToken _ct = TestContext.Current.CancellationToken;

    private async Task<NpgsqlConnection> OpenAsync()
    {
        var connection = new NpgsqlConnection(factory.ConnectionString);
        await connection.OpenAsync(_ct);
        return connection;
    }

    /// <summary>A training with a submitted final evaluation; returns the application and evaluation ids.</summary>
    private static async Task<(Guid Application, Guid Evaluation)> SubmittedAsync(NpgsqlConnection connection)
    {
        var (application, assignment, mentor) = await EvaluationSql.TrainingAsync(connection);
        var evaluation = await EvaluationSql.EvaluationAsync(connection, application, assignment, ", comment, hiring_recommendation", ", 'Comment', 'Yes'");
        await EvaluationSql.ExecuteAsync(connection,
            $"UPDATE evaluations SET status = 'Submitted', submitted_by_id = '{mentor}', submitted_at = now() WHERE id = '{evaluation}'");
        return (application, evaluation);
    }

    private static string Insert(Guid application, Guid evaluation, bool eligible = true, string status = "Preparing") => $"""
        INSERT INTO certificates (id, application_id, evaluation_id, status, eligible, missing_items, created_at, updated_at)
          VALUES (gen_random_uuid(), '{application}', '{evaluation}', '{status}', {eligible}, ARRAY[]::text[], now(), now())
        """;

    [Fact]
    public async Task Table_has_exactly_the_planned_columns_and_no_content()
    {
        await using var connection = await OpenAsync();

        // Phase 2B columns, then the Phase 2F issuance columns (migration CertificateIssuance): still no names, grade or
        // comment; the content is in the stored PDF only.
        Assert.Equal(
            "id uuid NO, application_id uuid NO, evaluation_id uuid NO, status character varying(32) NO, eligible boolean NO, " +
            "missing_items text[] NO, created_at timestamp with time zone NO, updated_at timestamp with time zone NO, " +
            "final_assignment_id uuid YES, issued_at timestamp with time zone YES, language character varying(2) YES, " +
            "pdf_sha256 character varying(64) YES, pdf_size_bytes integer YES, pdf_storage_key character varying(128) YES, " +
            "template_logo_sha256 character varying(64) YES, template_settings jsonb YES, verification_code character varying(26) YES, " +
            "visibility character varying(32) YES, " +
            // C8: the signatory and the signature version, fixed at issuance.
            "signatory_hr_id uuid YES, signature_id uuid YES",
            await EvaluationSql.ScalarAsync(connection, """
                SELECT string_agg(a.attname || ' ' || format_type(a.atttypid, a.atttypmod) || ' ' || CASE WHEN a.attnotnull THEN 'NO' ELSE 'YES' END, ', ' ORDER BY a.attnum)
                  FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid
                 WHERE c.relname = 'certificates' AND a.attnum > 0 AND NOT a.attisdropped AND a.attname <> 'xmin'
                """));
    }

    [Fact]
    public async Task One_record_per_training_and_evaluation_for_an_eligible_training_with_its_submitted_evaluation()
    {
        await using var connection = await OpenAsync();
        var (application, evaluation) = await SubmittedAsync(connection);
        var (otherApplication, otherAssignment, _) = await EvaluationSql.TrainingAsync(connection);
        var draft = await EvaluationSql.EvaluationAsync(connection, otherApplication, otherAssignment);

        Assert.Equal("certificates_created_eligible",
            (await EvaluationSql.RefusedAsync(connection, Insert(application, evaluation, eligible: false))).ConstraintName);
        Assert.Equal("certificates_submitted_evaluation",
            (await EvaluationSql.RefusedAsync(connection, Insert(otherApplication, evaluation))).ConstraintName);
        Assert.Equal("certificates_submitted_evaluation",
            (await EvaluationSql.RefusedAsync(connection, Insert(otherApplication, draft))).ConstraintName);
        Assert.Equal("certificates_created_preparing",
            (await EvaluationSql.RefusedAsync(connection, Insert(application, evaluation, status: "Valid"))).ConstraintName);
        Assert.Equal("certificates_created_preparing",
            (await EvaluationSql.RefusedAsync(connection, Insert(application, evaluation, status: "Revoked"))).ConstraintName);

        await EvaluationSql.ExecuteAsync(connection, Insert(application, evaluation));
        Assert.Equal("ux_certificates_application_id",
            (await EvaluationSql.RefusedAsync(connection, Insert(application, evaluation))).ConstraintName);
    }

    [Fact]
    public async Task A_record_keeps_its_identity_and_is_never_deleted()
    {
        await using var connection = await OpenAsync();
        var (application, evaluation) = await SubmittedAsync(connection);
        var (otherApplication, _) = await SubmittedAsync(connection);
        await EvaluationSql.ExecuteAsync(connection, Insert(application, evaluation));

        Assert.Equal("certificates_identity_immutable", (await EvaluationSql.RefusedAsync(connection,
            $"UPDATE certificates SET application_id = '{otherApplication}' WHERE application_id = '{application}'")).ConstraintName);
        Assert.Equal("ck_certificates_missing_items", (await EvaluationSql.RefusedAsync(connection,
            $"UPDATE certificates SET missing_items = '{{nickname}}' WHERE application_id = '{application}'")).ConstraintName);
        await EvaluationSql.ExecuteAsync(connection,
            $"UPDATE certificates SET eligible = false, missing_items = '{{university}}' WHERE application_id = '{application}'");
        Assert.Equal("23001", (await EvaluationSql.RefusedAsync(connection,
            $"DELETE FROM certificates WHERE application_id = '{application}'")).SqlState);
    }
}
