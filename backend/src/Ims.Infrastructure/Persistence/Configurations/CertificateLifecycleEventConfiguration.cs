using Ims.Domain.Certificates;
using Ims.Domain.Staff;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Metadata.Builders;

namespace Ims.Infrastructure.Persistence.Configurations;

internal sealed class CertificateLifecycleEventConfiguration : IEntityTypeConfiguration<CertificateLifecycleEvent>
{
    public void Configure(EntityTypeBuilder<CertificateLifecycleEvent> builder)
    {
        builder.ToTable("certificate_lifecycle_events", t =>
        {
            // A revocation always has its reason (C16); no other event carries one.
            t.HasCheckConstraint(
                "ck_certificate_lifecycle_events_reason",
                "(kind = 'Revoked') = (reason IS NOT NULL AND btrim(reason) <> '')");
            t.HasCheckConstraint(
                "ck_certificate_lifecycle_events_pdf",
                "(kind = 'Reactivated') = (pdf_storage_key IS NOT NULL)");
        });
        builder.Property(e => e.Reason).HasMaxLength(CertificateLifecycleEvent.ReasonMaxLength);
        builder.Property(e => e.PdfStorageKey).HasMaxLength(128);
        builder.HasOne<Certificate>().WithMany().HasForeignKey(e => e.CertificateId);
        builder.HasOne<Employee>().WithMany().HasForeignKey(e => e.HrId);
        builder.HasIndex(e => new { e.CertificateId, e.OccurredAt });
    }
}
