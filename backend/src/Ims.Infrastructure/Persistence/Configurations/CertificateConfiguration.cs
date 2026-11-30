using Ims.Domain.Applications;
using Ims.Domain.Certificates;
using Ims.Domain.Evaluations;
using Ims.Domain.Mentoring;
using Ims.Domain.Staff;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Metadata.Builders;

namespace Ims.Infrastructure.Persistence.Configurations;

internal sealed class CertificateConfiguration : IEntityTypeConfiguration<Certificate>
{
    public void Configure(EntityTypeBuilder<Certificate> builder)
    {
        builder.ToTable("certificates", t =>
        {
            // Only the known item identifiers (C6, C7).
            var items = string.Join(", ", Certificate.Items.Select(i => $"'{i}'"));
            t.HasCheckConstraint("ck_certificates_missing_items", $"missing_items <@ ARRAY[{items}]::text[]");
            var languages = string.Join(", ", Certificate.Languages.Select(l => $"'{l}'"));
            t.HasCheckConstraint("ck_certificates_language", $"language IN ({languages})");
            t.HasCheckConstraint("ck_certificates_verification_code", $"verification_code ~ '{Certificate.VerificationCodePattern}'");
            t.HasCheckConstraint("ck_certificates_template_settings", "jsonb_typeof(template_settings) = 'object'");
            t.HasCheckConstraint("ck_certificates_template_logo_sha256", "template_logo_sha256 ~ '^[0-9a-f]{64}$'");
            t.HasCheckConstraint("ck_certificates_pdf_sha256", "pdf_sha256 ~ '^[0-9a-f]{64}$'");
            t.HasCheckConstraint(
                "ck_certificates_pdf_size_bytes", $"pdf_size_bytes BETWEEN {Certificate.MinPdfBytes} AND {Certificate.MaxPdfBytes}");
            // The object key is the certificate's own: certificates/<id>/<uuid>.pdf (never another certificate's).
            t.HasCheckConstraint(
                "ck_certificates_pdf_storage_key",
                "pdf_storage_key ~ ('^certificates/' || id::text || '/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\\.pdf$')");
            // Issued (Valid, or Invalid after a revocation, Phase 2H) means everything about the issuance is recorded;
            // Preparing means none of it is (the verification code may already be assigned: it is printed on the PDF
            // before issuance). The template logo is optional; the signatory and signature version (C8) are required.
            t.HasCheckConstraint(
                "ck_certificates_issuance",
                "(status = 'Preparing' AND language IS NULL AND visibility IS NULL AND template_settings IS NULL" +
                " AND template_logo_sha256 IS NULL AND final_assignment_id IS NULL AND pdf_storage_key IS NULL" +
                " AND pdf_sha256 IS NULL AND pdf_size_bytes IS NULL AND issued_at IS NULL" +
                " AND signatory_hr_id IS NULL AND signature_id IS NULL)" +
                " OR (status IN ('Valid', 'Invalid') AND eligible AND cardinality(missing_items) = 0 AND verification_code IS NOT NULL" +
                " AND language IS NOT NULL AND visibility IS NOT NULL AND template_settings IS NOT NULL" +
                " AND final_assignment_id IS NOT NULL AND pdf_storage_key IS NOT NULL AND pdf_sha256 IS NOT NULL" +
                " AND pdf_size_bytes IS NOT NULL AND issued_at IS NOT NULL" +
                " AND signatory_hr_id IS NOT NULL AND signature_id IS NOT NULL)");
        });
        builder.Property(c => c.MissingItems).HasColumnType("text[]");
        builder.Property(c => c.VerificationCode).HasMaxLength(Certificate.VerificationCodeLength);
        builder.Property(c => c.Language).HasMaxLength(2);
        builder.Property(c => c.TemplateSettings).HasColumnType("jsonb");
        builder.Property(c => c.TemplateLogoSha256).HasMaxLength(64);
        builder.Property(c => c.PdfStorageKey).HasMaxLength(128);
        builder.Property(c => c.PdfSha256).HasMaxLength(64);
        builder.HasOne<TrainingApplication>().WithMany().HasForeignKey(c => c.ApplicationId);
        builder.HasOne<Evaluation>().WithMany().HasForeignKey(c => c.EvaluationId);
        builder.HasOne<Assignment>().WithMany().HasForeignKey(c => c.FinalAssignmentId);
        // C8: the signature version belongs to the signatory (composite foreign key), and both outlive any change.
        builder.HasOne<Employee>().WithMany().HasForeignKey(c => c.SignatoryHrId);
        builder.HasOne<HrSignature>().WithMany()
            .HasForeignKey(c => new { c.SignatureId, c.SignatoryHrId })
            .HasPrincipalKey(s => new { s.Id, s.EmployeeId });
        // One certificate per training and per final evaluation, also under concurrent preparation (AD-75 C10: a
        // certificate keeps its id); verification codes and stored PDFs are never shared.
        builder.HasIndex(c => c.ApplicationId).IsUnique();
        builder.HasIndex(c => c.EvaluationId).IsUnique();
        builder.HasIndex(c => c.VerificationCode).IsUnique();
        builder.HasIndex(c => c.PdfStorageKey).IsUnique();
    }
}
