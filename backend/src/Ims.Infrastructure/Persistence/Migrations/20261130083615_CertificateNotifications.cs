using System;
using Microsoft.EntityFrameworkCore.Migrations;

#nullable disable

namespace Ims.Infrastructure.Persistence.Migrations
{
    /// <summary>
    /// Certificates Phase 2I (AD-75 C9, C20, C44–C49, C60–C62; AD-60 items 4–7; local only, not applied on Neon): the
    /// durable record of certificate e-mails. Database triggers enqueue each one inside the business transaction that
    /// causes it (issuance, reactivation, the first detection of missing information), idempotently; nothing is enqueued
    /// for a rolled-back or failed operation. Delivery is the Worker's dispatcher (disabled). Grants: backend-workers/scripts.
    /// </summary>
    public partial class CertificateNotifications : Migration
    {
        /// <inheritdoc />
        protected override void Up(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.CreateTable(
                name: "certificate_notifications",
                columns: table => new
                {
                    id = table.Column<Guid>(type: "uuid", nullable: false),
                    certificate_id = table.Column<Guid>(type: "uuid", nullable: false),
                    kind = table.Column<string>(type: "character varying(32)", maxLength: 32, nullable: false),
                    idempotency_key = table.Column<string>(type: "character varying(100)", maxLength: 100, nullable: false),
                    missing_fields = table.Column<string[]>(type: "text[]", nullable: true),
                    status = table.Column<string>(type: "character varying(32)", maxLength: 32, nullable: false),
                    attempts = table.Column<int>(type: "integer", nullable: false),
                    next_attempt_at = table.Column<DateTimeOffset>(type: "timestamp with time zone", nullable: true),
                    last_attempt_at = table.Column<DateTimeOffset>(type: "timestamp with time zone", nullable: true),
                    sent_at = table.Column<DateTimeOffset>(type: "timestamp with time zone", nullable: true),
                    recipient_id = table.Column<Guid>(type: "uuid", nullable: true),
                    reason = table.Column<string>(type: "character varying(64)", maxLength: 64, nullable: true),
                    created_at = table.Column<DateTimeOffset>(type: "timestamp with time zone", nullable: false),
                    xmin = table.Column<uint>(type: "xid", rowVersion: true, nullable: false)
                },
                constraints: table =>
                {
                    table.PrimaryKey("pk_certificate_notifications", x => x.id);
                    table.CheckConstraint("ck_certificate_notifications_attempts", "attempts >= 0");
                    table.CheckConstraint("ck_certificate_notifications_kind", "kind IN ('CertificateReady', 'CertificateReactivated', 'MissingPersonalInformation', 'MissingOfficialInformation')");
                    table.CheckConstraint("ck_certificate_notifications_missing_fields", "(kind = 'MissingPersonalInformation' AND cardinality(missing_fields) > 0 AND missing_fields <@ ARRAY['traineeName', 'university']::text[]) OR (kind = 'MissingOfficialInformation' AND cardinality(missing_fields) > 0 AND missing_fields <@ ARRAY['field', 'startDate', 'endDate', 'agreedHours', 'finalMentorName', 'grade', 'mentorComment']::text[]) OR (kind IN ('CertificateReady', 'CertificateReactivated') AND missing_fields IS NULL)");
                    table.CheckConstraint("ck_certificate_notifications_sent", "(status = 'Sent') = (sent_at IS NOT NULL)");
                    table.CheckConstraint("ck_certificate_notifications_status", "status IN ('Pending', 'Sent', 'Failed', 'Uncertain', 'Unsent')");
                    table.ForeignKey(
                        name: "fk_certificate_notifications_certificates_certificate_id",
                        column: x => x.certificate_id,
                        principalTable: "certificates",
                        principalColumn: "id",
                        onDelete: ReferentialAction.Restrict);
                });

            migrationBuilder.CreateIndex(
                name: "ix_certificate_notifications_certificate_id",
                table: "certificate_notifications",
                column: "certificate_id");

            migrationBuilder.CreateIndex(
                name: "ix_certificate_notifications_status_next_attempt_at",
                table: "certificate_notifications",
                columns: new[] { "status", "next_attempt_at" });

            migrationBuilder.CreateIndex(
                name: "ux_certificate_notifications_idempotency_key",
                table: "certificate_notifications",
                column: "idempotency_key",
                unique: true);

            migrationBuilder.Sql(UpSql);
            migrationBuilder.Sql("SELECT ims_protect_table('certificate_notifications');");
        }

        /// <inheritdoc />
        protected override void Down(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.Sql(DownSql);
            migrationBuilder.DropTable(
                name: "certificate_notifications");
        }
        private const string UpSql = """
            -- C9: certificate ready, once, when the certificate becomes Valid for the first time (issuance only: a
            -- reactivation leaves Invalid, not Preparing).
            CREATE FUNCTION ims_certificate_notify_ready() RETURNS trigger
            LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
            BEGIN
                INSERT INTO public.certificate_notifications (id, certificate_id, kind, idempotency_key, status, attempts, created_at)
                VALUES (gen_random_uuid(), NEW.id, 'CertificateReady', 'ready:' || NEW.id, 'Pending', 0, clock_timestamp())
                ON CONFLICT (idempotency_key) DO NOTHING;
                RETURN NULL;
            END;
            $$;
            CREATE TRIGGER certificates_notify_ready AFTER UPDATE ON certificates
                FOR EACH ROW WHEN (OLD.status = 'Preparing' AND NEW.status = 'Valid')
                EXECUTE FUNCTION ims_certificate_notify_ready();

            -- C20: certificate reactivated, once per reactivation event (both paths insert a Reactivated event).
            CREATE FUNCTION ims_certificate_notify_reactivated() RETURNS trigger
            LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
            BEGIN
                INSERT INTO public.certificate_notifications (id, certificate_id, kind, idempotency_key, status, attempts, created_at)
                VALUES (gen_random_uuid(), NEW.certificate_id, 'CertificateReactivated', 'reactivated:' || NEW.id, 'Pending', 0,
                        clock_timestamp())
                ON CONFLICT (idempotency_key) DO NOTHING;
                RETURN NULL;
            END;
            $$;
            CREATE TRIGGER certificate_lifecycle_events_notify_reactivated AFTER INSERT ON certificate_lifecycle_events
                FOR EACH ROW WHEN (NEW.kind = 'Reactivated')
                EXECUTE FUNCTION ims_certificate_notify_reactivated();

            -- C44–C49, C60–C62: the first detection of missing information on an eligible Preparing certificate, one
            -- consolidated notice per kind and certificate, ever (never a reminder): the trainee's personal values, and
            -- the official training values for the responsible HR. Field codes only.
            CREATE FUNCTION ims_certificate_notify_missing() RETURNS trigger
            LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
            DECLARE
                personal text[] := ARRAY(SELECT m FROM unnest(NEW.missing_items) m
                                          WHERE m = ANY (ARRAY['traineeName', 'university']) ORDER BY m);
                official text[] := ARRAY(SELECT m FROM unnest(NEW.missing_items) m
                                          WHERE NOT m = ANY (ARRAY['traineeName', 'university']) ORDER BY m);
            BEGIN
                IF cardinality(personal) > 0 THEN
                    INSERT INTO public.certificate_notifications
                        (id, certificate_id, kind, idempotency_key, missing_fields, status, attempts, created_at)
                    VALUES (gen_random_uuid(), NEW.id, 'MissingPersonalInformation', 'missing-personal:' || NEW.id, personal,
                            'Pending', 0, clock_timestamp())
                    ON CONFLICT (idempotency_key) DO NOTHING;
                END IF;
                IF cardinality(official) > 0 THEN
                    INSERT INTO public.certificate_notifications
                        (id, certificate_id, kind, idempotency_key, missing_fields, status, attempts, created_at)
                    VALUES (gen_random_uuid(), NEW.id, 'MissingOfficialInformation', 'missing-official:' || NEW.id, official,
                            'Pending', 0, clock_timestamp())
                    ON CONFLICT (idempotency_key) DO NOTHING;
                END IF;
                RETURN NULL;
            END;
            $$;
            CREATE TRIGGER certificates_notify_missing AFTER INSERT OR UPDATE ON certificates
                FOR EACH ROW WHEN (NEW.status = 'Preparing' AND NEW.eligible AND cardinality(NEW.missing_items) > 0)
                EXECUTE FUNCTION ims_certificate_notify_missing();

            REVOKE ALL ON FUNCTION ims_certificate_notify_ready() FROM PUBLIC;
            REVOKE ALL ON FUNCTION ims_certificate_notify_reactivated() FROM PUBLIC;
            REVOKE ALL ON FUNCTION ims_certificate_notify_missing() FROM PUBLIC;

            -- A notification is created Pending with no attempt; what it is (certificate, kind, key, fields, creation)
            -- never changes; a final state (Sent, Failed, Uncertain, Unsent) never changes either.
            CREATE FUNCTION ims_certificate_notifications_guard() RETURNS trigger LANGUAGE plpgsql AS $$
            BEGIN
                IF TG_OP = 'INSERT' THEN
                    IF NEW.status <> 'Pending' OR NEW.attempts <> 0 OR NEW.sent_at IS NOT NULL THEN
                        RAISE EXCEPTION 'A certificate notification is created Pending.'
                            USING ERRCODE = 'restrict_violation', CONSTRAINT = 'certificate_notifications_created_pending';
                    END IF;
                    RETURN NEW;
                END IF;
                IF NEW.id IS DISTINCT FROM OLD.id OR NEW.certificate_id IS DISTINCT FROM OLD.certificate_id
                   OR NEW.kind IS DISTINCT FROM OLD.kind OR NEW.idempotency_key IS DISTINCT FROM OLD.idempotency_key
                   OR NEW.missing_fields IS DISTINCT FROM OLD.missing_fields OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
                    RAISE EXCEPTION 'A certificate notification''s content cannot be changed.'
                        USING ERRCODE = 'restrict_violation', CONSTRAINT = 'certificate_notifications_identity_immutable';
                END IF;
                IF OLD.status <> 'Pending' AND NEW IS DISTINCT FROM OLD THEN
                    RAISE EXCEPTION 'A delivered or closed certificate notification cannot be changed.'
                        USING ERRCODE = 'restrict_violation', CONSTRAINT = 'certificate_notifications_final';
                END IF;
                IF NEW.attempts < OLD.attempts THEN
                    RAISE EXCEPTION 'Attempts never decrease.'
                        USING ERRCODE = 'restrict_violation', CONSTRAINT = 'certificate_notifications_attempts';
                END IF;
                RETURN NEW;
            END;
            $$;
            CREATE TRIGGER certificate_notifications_guard BEFORE INSERT OR UPDATE ON certificate_notifications
                FOR EACH ROW EXECUTE FUNCTION ims_certificate_notifications_guard();

            -- Phase 2I.1: an official-information notice that found no current responsible HR waits (Pending, reason
            -- awaiting_responsible_hr) instead of being lost; it becomes due again only when an HR can exist for it: an
            -- Admin appoints a responsible HR for its training, or a user gains the HR role. Nothing is sent here; the
            -- dispatcher re-checks the current responsible HR (never the Admin or a previous HR). No reminder: still one
            -- e-mail at most per notice.
            CREATE FUNCTION ims_certificate_notifications_wake() RETURNS trigger
            LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
            -- No lost wake-up: the pending notices concerned are locked first and stay locked until this transaction
            -- commits. A dispatcher deciding meanwhile skips them (SKIP LOCKED) instead of parking them unseen; one that
            -- already holds them is waited for, and its parking is then seen by the UPDATE (a new statement).
            BEGIN
                IF TG_TABLE_NAME = 'responsible_hr_changes' THEN
                    PERFORM 1 FROM public.certificate_notifications n JOIN public.certificates c ON c.id = n.certificate_id
                     WHERE c.application_id = NEW.application_id AND n.status = 'Pending'
                       AND n.kind = 'MissingOfficialInformation'
                       FOR UPDATE OF n;
                    UPDATE public.certificate_notifications n SET reason = NULL
                      FROM public.certificates c
                     WHERE n.certificate_id = c.id AND c.application_id = NEW.application_id AND n.status = 'Pending'
                       AND n.kind = 'MissingOfficialInformation' AND n.reason = 'awaiting_responsible_hr';
                ELSE
                    PERFORM 1 FROM public.certificate_notifications n
                     WHERE n.status = 'Pending' AND n.kind = 'MissingOfficialInformation'
                       FOR UPDATE;
                    UPDATE public.certificate_notifications n SET reason = NULL
                     WHERE n.status = 'Pending' AND n.kind = 'MissingOfficialInformation'
                       AND n.reason = 'awaiting_responsible_hr';
                END IF;
                RETURN NULL;
            END;
            $$;
            REVOKE ALL ON FUNCTION ims_certificate_notifications_wake() FROM PUBLIC;
            CREATE TRIGGER responsible_hr_changes_wake_certificate_notifications AFTER INSERT ON responsible_hr_changes
                FOR EACH ROW EXECUTE FUNCTION ims_certificate_notifications_wake();
            CREATE TRIGGER employees_wake_certificate_notifications AFTER UPDATE OF role ON employees
                FOR EACH ROW WHEN (NEW.role = 'HR' AND OLD.role IS DISTINCT FROM 'HR')
                EXECUTE FUNCTION ims_certificate_notifications_wake();
            """;

        private const string DownSql = """
            DROP TRIGGER employees_wake_certificate_notifications ON employees;
            DROP TRIGGER responsible_hr_changes_wake_certificate_notifications ON responsible_hr_changes;
            DROP FUNCTION ims_certificate_notifications_wake();
            DROP TRIGGER certificate_notifications_guard ON certificate_notifications;
            DROP FUNCTION ims_certificate_notifications_guard();
            DROP TRIGGER certificates_notify_missing ON certificates;
            DROP FUNCTION ims_certificate_notify_missing();
            DROP TRIGGER certificate_lifecycle_events_notify_reactivated ON certificate_lifecycle_events;
            DROP FUNCTION ims_certificate_notify_reactivated();
            DROP TRIGGER certificates_notify_ready ON certificates;
            DROP FUNCTION ims_certificate_notify_ready();
            """;
    }
}
