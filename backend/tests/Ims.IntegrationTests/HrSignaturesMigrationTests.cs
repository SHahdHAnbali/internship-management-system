using Ims.IntegrationTests.Infrastructure;
using Microsoft.EntityFrameworkCore;
using Npgsql;

namespace Ims.IntegrationTests;

/// <summary>A database of its own (it is migrated down and up again): the latest migration, HrSignatures included.</summary>
public sealed class HrSignaturesMigrationFactory : ImsApiFactory;

/// <summary>
/// Migration HrSignatures (AD-75 C8, owner decisions D1–D3): the immutable signature versions, the certificate's
/// signatory columns, the signature access functions and the 11-argument issuance function. Up and Down are both
/// applied on a real PostgreSQL: Down restores the previous schema exactly (the 9-argument function, no table, no
/// functions), and Up adds everything again. The behaviour is tested in backend-workers (real roles).
/// </summary>
public sealed class HrSignaturesMigrationTests(HrSignaturesMigrationFactory factory) : IClassFixture<HrSignaturesMigrationFactory>
{
    private const string Previous = "20261130083615_CertificateNotifications";

    private readonly CancellationToken _ct = TestContext.Current.CancellationToken;

    private async Task<string> StateAsync()
    {
        await using var connection = new NpgsqlConnection(factory.ConnectionString);
        await connection.OpenAsync(_ct);
        var state = await EvaluationSql.ScalarAsync(connection, """
            SELECT concat_ws(' | ',
              'table=' || (to_regclass('public.hr_signatures') IS NOT NULL),
              'columns=' || (SELECT count(*) FROM information_schema.columns
                              WHERE table_name = 'certificates' AND column_name IN ('signatory_hr_id', 'signature_id')),
              'own=' || (to_regprocedure('ims_hr_signature_own_image()') IS NOT NULL),
              'issuer=' || (to_regprocedure('ims_certificate_signature_image(uuid, uuid)') IS NOT NULL),
              'issue9=' || (to_regprocedure('ims_issue_certificate(uuid, uuid, text, jsonb, text, uuid, text, integer, timestamptz)') IS NOT NULL),
              'issue11=' || (to_regprocedure('ims_issue_certificate(uuid, uuid, text, jsonb, text, uuid, text, integer, timestamptz, uuid, uuid)') IS NOT NULL),
              'definer=' || (SELECT bool_and(p.prosecdef AND p.proconfig @> ARRAY['search_path=pg_catalog, public, pg_temp'])
                               FROM pg_proc p WHERE p.proname IN ('ims_hr_signature_own_image', 'ims_certificate_signature_image')),
              'public=' || (SELECT bool_or(has_function_privilege('public', p.oid, 'EXECUTE'))
                              FROM pg_proc p WHERE p.proname IN ('ims_hr_signature_own_image', 'ims_certificate_signature_image')))
            """);
        return (string)state!;
    }

    [Fact]
    public async Task Down_restores_the_previous_schema_and_Up_adds_the_signatures_again()
    {
        Assert.Equal(
            "table=true | columns=2 | own=true | issuer=true | issue9=false | issue11=true | definer=true | public=false",
            await StateAsync());

        await factory.WithDbAsync(async db =>
        {
            await db.Database.MigrateAsync(Previous, _ct);
            return 0;
        });
        // Down: no signature table, columns or functions; the issuance function of the previous migration is back.
        Assert.Equal("table=false | columns=0 | own=false | issuer=false | issue9=true | issue11=false", await StateAsync());

        await factory.WithDbAsync(async db =>
        {
            await db.Database.MigrateAsync(_ct);
            return 0;
        });
        Assert.Equal(
            "table=true | columns=2 | own=true | issuer=true | issue9=false | issue11=true | definer=true | public=false",
            await StateAsync());
    }
}
