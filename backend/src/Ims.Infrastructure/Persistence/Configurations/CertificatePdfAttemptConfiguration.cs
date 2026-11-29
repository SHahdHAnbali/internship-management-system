using Ims.Domain.Certificates;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Metadata.Builders;

namespace Ims.Infrastructure.Persistence.Configurations;

internal sealed class CertificatePdfAttemptConfiguration : IEntityTypeConfiguration<CertificatePdfAttempt>
{
    public void Configure(EntityTypeBuilder<CertificatePdfAttempt> builder)
    {
        builder.ToTable("certificate_pdf_attempts", t =>
        {
            var reasons = string.Join(", ", CertificatePdfAttempt.Reasons.Select(r => $"'{r}'"));
            t.HasCheckConstraint("ck_certificate_pdf_attempts_reason", $"reason IN ({reasons})");
            t.HasCheckConstraint(
                "ck_certificate_pdf_attempts_storage_key",
                "storage_key ~ ('^certificates/' || certificate_id::text || '/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\\.pdf$')");
            t.HasCheckConstraint("ck_certificate_pdf_attempts_pdf_sha256", "pdf_sha256 ~ '^[0-9a-f]{64}$'");
            t.HasCheckConstraint(
                "ck_certificate_pdf_attempts_pdf_size_bytes",
                $"pdf_size_bytes BETWEEN {Certificate.MinPdfBytes} AND {Certificate.MaxPdfBytes}");
            // Pending: unresolved; Issued: resolved with the verified object, no reason; Failed or Unreferenced: resolved
            // with a reason.
            t.HasCheckConstraint(
                "ck_certificate_pdf_attempts_resolution",
                "(status = 'Pending' AND reason IS NULL AND resolved_at IS NULL)" +
                " OR (status = 'Issued' AND reason IS NULL AND resolved_at IS NOT NULL AND pdf_sha256 IS NOT NULL AND pdf_size_bytes IS NOT NULL)" +
                " OR (status IN ('Failed', 'Unreferenced') AND reason IS NOT NULL AND resolved_at IS NOT NULL)");
        });
        builder.Property(a => a.StorageKey).HasMaxLength(128);
        builder.Property(a => a.Reason).HasMaxLength(64);
        builder.Property(a => a.PdfSha256).HasMaxLength(64);
        builder.HasOne<Certificate>().WithMany().HasForeignKey(a => a.CertificateId);
        builder.HasIndex(a => a.StorageKey).IsUnique();
        // At most one attempt in progress per certificate: the claim that keeps concurrent runs apart.
        builder.HasIndex(a => a.CertificateId)
            .IsUnique()
            .HasFilter("status = 'Pending'")
            .HasDatabaseName("ux_certificate_pdf_attempts_pending");
        builder.HasIndex(a => new { a.CertificateId, a.CreatedAt });
    }
}
