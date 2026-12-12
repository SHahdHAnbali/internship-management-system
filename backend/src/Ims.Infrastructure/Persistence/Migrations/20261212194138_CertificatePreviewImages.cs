using System;
using Microsoft.EntityFrameworkCore.Migrations;

#nullable disable

namespace Ims.Infrastructure.Persistence.Migrations
{
    /// <inheritdoc />
    public partial class CertificatePreviewImages : Migration
    {
        /// <inheritdoc />
        protected override void Up(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.CreateTable(
                name: "certificate_preview_images",
                columns: table => new
                {
                    id = table.Column<Guid>(type: "uuid", nullable: false),
                    certificate_id = table.Column<Guid>(type: "uuid", nullable: false),
                    pdf_sha256 = table.Column<string>(type: "character varying(64)", maxLength: 64, nullable: false),
                    storage_key = table.Column<string>(type: "character varying(160)", maxLength: 160, nullable: false),
                    image_sha256 = table.Column<string>(type: "character varying(64)", maxLength: 64, nullable: false),
                    image_size_bytes = table.Column<int>(type: "integer", nullable: false),
                    created_at = table.Column<DateTimeOffset>(type: "timestamp with time zone", nullable: false),
                    xmin = table.Column<uint>(type: "xid", rowVersion: true, nullable: false)
                },
                constraints: table =>
                {
                    table.PrimaryKey("pk_certificate_preview_images", x => x.id);
                    table.CheckConstraint("ck_certificate_preview_images_image_sha256", "image_sha256 ~ '^[0-9a-f]{64}$'");
                    table.CheckConstraint("ck_certificate_preview_images_image_size_bytes", "image_size_bytes BETWEEN 1024 AND 5242880");
                    table.CheckConstraint("ck_certificate_preview_images_pdf_sha256", "pdf_sha256 ~ '^[0-9a-f]{64}$'");
                    table.CheckConstraint("ck_certificate_preview_images_storage_key", "storage_key ~ ('^certificates/' || certificate_id::text || '/preview-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\\.png$')");
                    table.ForeignKey(
                        name: "fk_certificate_preview_images_certificates_certificate_id",
                        column: x => x.certificate_id,
                        principalTable: "certificates",
                        principalColumn: "id",
                        onDelete: ReferentialAction.Restrict);
                });

            migrationBuilder.CreateIndex(
                name: "ix_certificate_preview_images_certificate_id_pdf_sha256_created_at",
                table: "certificate_preview_images",
                columns: new[] { "certificate_id", "pdf_sha256", "created_at" });

            migrationBuilder.CreateIndex(
                name: "ux_certificate_preview_images_storage_key",
                table: "certificate_preview_images",
                column: "storage_key",
                unique: true);

            migrationBuilder.Sql(UpSql);
            migrationBuilder.Sql("SELECT ims_protect_table('certificate_preview_images');");
        }

        /// <inheritdoc />
        protected override void Down(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.Sql(DownSql);

            migrationBuilder.DropTable(
                name: "certificate_preview_images");
        }

        // Insert-only, and only for the certificate's current issued PDF: a row is accepted only while its certificate is
        // Valid and its PDF is exactly the one the image was rendered from; no row is ever changed (deletes are refused by
        // ims_protect_table). The endpoint serves a row only while that still holds, so a corrected or reactivated PDF
        // never shows an older image, and an Invalid, Private or Preparing certificate shows none.
        private const string UpSql = """
            CREATE FUNCTION ims_certificate_preview_images_guard() RETURNS trigger LANGUAGE plpgsql AS $$
            BEGIN
                IF TG_OP = 'UPDATE' THEN
                    RAISE EXCEPTION 'A certificate preview image is never changed.'
                        USING ERRCODE = 'restrict_violation', CONSTRAINT = 'certificate_preview_images_immutable';
                END IF;
                IF NOT EXISTS (SELECT 1 FROM certificates c
                                WHERE c.id = NEW.certificate_id AND c.status = 'Valid'
                                  AND c.pdf_sha256 = NEW.pdf_sha256) THEN
                    RAISE EXCEPTION 'A preview image is recorded only for the current PDF of a Valid certificate.'
                        USING ERRCODE = 'restrict_violation', CONSTRAINT = 'certificate_preview_images_current_pdf';
                END IF;
                RETURN NEW;
            END;
            $$;

            CREATE TRIGGER certificate_preview_images_guard BEFORE INSERT OR UPDATE ON certificate_preview_images
                FOR EACH ROW EXECUTE FUNCTION ims_certificate_preview_images_guard();
            """;

        private const string DownSql = """
            DROP TRIGGER IF EXISTS certificate_preview_images_guard ON certificate_preview_images;
            DROP FUNCTION IF EXISTS ims_certificate_preview_images_guard();
            """;
    }
}
