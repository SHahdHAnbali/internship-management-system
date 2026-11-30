using Ims.Domain.Certificates;
using Ims.Domain.Staff;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Metadata.Builders;

namespace Ims.Infrastructure.Persistence.Configurations;

internal sealed class CertificateCorrectionConfiguration : IEntityTypeConfiguration<CertificateCorrection>
{
    public void Configure(EntityTypeBuilder<CertificateCorrection> builder)
    {
        builder.ToTable("certificate_corrections", t =>
        {
            // C80: at least one of the seven values; text values trimmed and never blank; hours positive.
            // A save sets at least one value and resets none; a reset sets no value and names at least one known value.
            var fields = string.Join(", ", CertificateCorrection.Fields.Select(f => $"'{f}'"));
            t.HasCheckConstraint(
                "ck_certificate_corrections_any",
                "(reset_fields IS NULL AND num_nonnulls(trainee_name, university, field_name, start_date, end_date, agreed_hours, final_mentor_name) > 0)" +
                " OR (reset_fields IS NOT NULL AND cardinality(reset_fields) > 0 AND num_nonnulls(trainee_name, university, field_name, start_date, end_date, agreed_hours, final_mentor_name) = 0)");
            t.HasCheckConstraint("ck_certificate_corrections_reset_fields", $"reset_fields <@ ARRAY[{fields}]::text[]");
            t.HasCheckConstraint(
                "ck_certificate_corrections_text",
                "(trainee_name IS NULL OR (trainee_name = btrim(trainee_name) AND trainee_name <> ''))" +
                " AND (university IS NULL OR (university = btrim(university) AND university <> ''))" +
                " AND (field_name IS NULL OR (field_name = btrim(field_name) AND field_name <> ''))" +
                " AND (final_mentor_name IS NULL OR (final_mentor_name = btrim(final_mentor_name) AND final_mentor_name <> ''))");
            t.HasCheckConstraint("ck_certificate_corrections_hours", "agreed_hours IS NULL OR agreed_hours > 0");
            t.HasCheckConstraint(
                "ck_certificate_corrections_dates", "start_date IS NULL OR end_date IS NULL OR start_date <= end_date");
        });
        builder.Property(c => c.TraineeName).HasMaxLength(CertificateCorrection.TraineeNameMaxLength);
        builder.Property(c => c.University).HasMaxLength(CertificateCorrection.UniversityMaxLength);
        builder.Property(c => c.FieldName).HasMaxLength(CertificateCorrection.FieldNameMaxLength);
        builder.Property(c => c.FinalMentorName).HasMaxLength(CertificateCorrection.MentorNameMaxLength);
        builder.HasOne<Certificate>().WithMany().HasForeignKey(c => c.CertificateId);
        builder.HasOne<Employee>().WithMany().HasForeignKey(c => c.HrId);
        builder.Property(c => c.ResetFields).HasColumnType("text[]");
        builder.Property(c => c.Sequence).UseIdentityAlwaysColumn();
        builder.HasIndex(c => new { c.CertificateId, c.CreatedAt });
        builder.HasIndex(c => new { c.CertificateId, c.Sequence });
    }
}
