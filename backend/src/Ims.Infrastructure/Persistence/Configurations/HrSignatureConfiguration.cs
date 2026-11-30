using Ims.Domain.Staff;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Metadata.Builders;

namespace Ims.Infrastructure.Persistence.Configurations;

internal sealed class HrSignatureConfiguration : IEntityTypeConfiguration<HrSignature>
{
    public void Configure(EntityTypeBuilder<HrSignature> builder)
    {
        builder.ToTable("hr_signatures", t =>
        {
            var types = string.Join(", ", HrSignature.ContentTypes.Select(c => $"'{c}'"));
            t.HasCheckConstraint("ck_hr_signatures_content_type", $"content_type IN ({types})");
            t.HasCheckConstraint("ck_hr_signatures_sha256", "sha256 ~ '^[0-9a-f]{64}$'");
            t.HasCheckConstraint(
                "ck_hr_signatures_size", $"size_bytes BETWEEN 1 AND {HrSignature.MaxBytes} AND octet_length(image) = size_bytes");
            t.HasCheckConstraint(
                "ck_hr_signatures_dimensions",
                $"width BETWEEN {HrSignature.MinDimension} AND {HrSignature.MaxDimension}" +
                $" AND height BETWEEN {HrSignature.MinDimension} AND {HrSignature.MaxDimension}");
        });
        builder.Property(s => s.ContentType).HasMaxLength(32);
        builder.Property(s => s.Sha256).HasMaxLength(64);
        builder.HasOne<Employee>().WithMany().HasForeignKey(s => s.EmployeeId);
        // A certificate references a version together with its signatory (composite key below): they always match.
        builder.HasAlternateKey(s => new { s.Id, s.EmployeeId });
        // The current version of an HR user is the latest upload.
        builder.HasIndex(s => new { s.EmployeeId, s.UploadedAt });
    }
}
