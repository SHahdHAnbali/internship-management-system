using Ims.Domain.Certificates;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Metadata.Builders;

namespace Ims.Infrastructure.Persistence.Configurations;

internal sealed class CertificateNotificationConfiguration : IEntityTypeConfiguration<CertificateNotification>
{
    public void Configure(EntityTypeBuilder<CertificateNotification> builder)
    {
        builder.ToTable("certificate_notifications", t =>
        {
            var personal = string.Join(", ", CertificateNotification.PersonalFields.Select(f => $"'{f}'"));
            var official = string.Join(", ", CertificateNotification.OfficialFields.Select(f => $"'{f}'"));
            // The missing-information notices list their own kind of values only; the others list none.
            t.HasCheckConstraint(
                "ck_certificate_notifications_missing_fields",
                $"(kind = 'MissingPersonalInformation' AND cardinality(missing_fields) > 0 AND missing_fields <@ ARRAY[{personal}]::text[])" +
                $" OR (kind = 'MissingOfficialInformation' AND cardinality(missing_fields) > 0 AND missing_fields <@ ARRAY[{official}]::text[])" +
                " OR (kind IN ('CertificateReady', 'CertificateReactivated') AND missing_fields IS NULL)");
            t.HasCheckConstraint("ck_certificate_notifications_attempts", "attempts >= 0");
            t.HasCheckConstraint("ck_certificate_notifications_sent", "(status = 'Sent') = (sent_at IS NOT NULL)");
        });
        builder.Property(n => n.IdempotencyKey).HasMaxLength(100);
        builder.Property(n => n.MissingFields).HasColumnType("text[]");
        builder.Property(n => n.Reason).HasMaxLength(64);
        builder.HasOne<Certificate>().WithMany().HasForeignKey(n => n.CertificateId);
        builder.HasIndex(n => n.IdempotencyKey).IsUnique();
        builder.HasIndex(n => new { n.Status, n.NextAttemptAt });
        builder.HasIndex(n => n.CertificateId);
    }
}
