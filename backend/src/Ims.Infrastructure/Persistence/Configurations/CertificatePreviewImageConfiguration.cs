using Ims.Domain.Certificates;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Metadata.Builders;

namespace Ims.Infrastructure.Persistence.Configurations;

internal sealed class CertificatePreviewImageConfiguration : IEntityTypeConfiguration<CertificatePreviewImage>
{
    public void Configure(EntityTypeBuilder<CertificatePreviewImage> builder)
    {
        builder.ToTable("certificate_preview_images", t =>
        {
            t.HasCheckConstraint(
                "ck_certificate_preview_images_storage_key",
                "storage_key ~ ('^certificates/' || certificate_id::text || '/preview-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\\.png$')");
            t.HasCheckConstraint("ck_certificate_preview_images_pdf_sha256", "pdf_sha256 ~ '^[0-9a-f]{64}$'");
            t.HasCheckConstraint("ck_certificate_preview_images_image_sha256", "image_sha256 ~ '^[0-9a-f]{64}$'");
            t.HasCheckConstraint(
                "ck_certificate_preview_images_image_size_bytes",
                $"image_size_bytes BETWEEN {CertificatePreviewImage.MinImageBytes} AND {CertificatePreviewImage.MaxImageBytes}");
        });
        builder.Property(i => i.PdfSha256).HasMaxLength(64);
        builder.Property(i => i.StorageKey).HasMaxLength(160);
        builder.Property(i => i.ImageSha256).HasMaxLength(64);
        builder.HasOne<Certificate>().WithMany().HasForeignKey(i => i.CertificateId);
        builder.HasIndex(i => i.StorageKey).IsUnique();
        // The current image of a certificate's PDF: the latest row for that certificate and PDF.
        builder.HasIndex(i => new { i.CertificateId, i.PdfSha256, i.CreatedAt });
    }
}
