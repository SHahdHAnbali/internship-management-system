using Ims.Domain.Applications;
using Ims.Domain.Certificates;
using Ims.Domain.Evaluations;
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
        });
        builder.Property(c => c.MissingItems).HasColumnType("text[]");
        builder.HasOne<TrainingApplication>().WithMany().HasForeignKey(c => c.ApplicationId);
        builder.HasOne<Evaluation>().WithMany().HasForeignKey(c => c.EvaluationId);
        // One certificate per training and per final evaluation, also under concurrent preparation (AD-75 C10: a
        // certificate keeps its id).
        builder.HasIndex(c => c.ApplicationId).IsUnique();
        builder.HasIndex(c => c.EvaluationId).IsUnique();
    }
}
