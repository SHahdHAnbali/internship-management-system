using Ims.Domain.Common;

namespace Ims.Domain.Certificates;

/// <summary>
/// The LinkedIn link-preview image of an issued certificate (owner decision 2026-12-12, superseding the generic-image-only
/// OG-1/OG-2 for the image of a Public, Valid certificate): a 1200 × 627 PNG of the complete certificate, rendered by
/// the issuer from the same HTML as its PDF, stored privately in R2. Insert-only: each row is bound to the exact PDF it
/// shows (<see cref="PdfSha256"/>), so a corrected or reactivated PDF never shows an older image, and a row is never
/// changed or deleted. Served only by the public endpoint, only while the certificate is Public and Valid and still has
/// that PDF. A secondary artifact: its absence or failure never affects the certificate.
/// <para>Mapped for the schema only (AD-38): the issuer Worker inserts these rows; ims-api reads them.</para>
/// </summary>
public sealed class CertificatePreviewImage : Entity
{
    /// <summary>The largest stored image (LinkedIn accepts up to 5 MB).</summary>
    public const int MaxImageBytes = 5 * 1024 * 1024;

    /// <summary>The smallest plausible stored PNG.</summary>
    public const int MinImageBytes = 1024;

    private CertificatePreviewImage()
    {
    }

    public Guid CertificateId { get; private set; }

    /// <summary>The SHA-256 of the certificate PDF this image shows: the image is current only while it still matches.</summary>
    public string PdfSha256 { get; private set; } = null!;

    /// <summary>The private R2 key of the PNG; unique and never reused.</summary>
    public string StorageKey { get; private set; } = null!;

    public string ImageSha256 { get; private set; } = null!;

    public int ImageSizeBytes { get; private set; }

    public DateTimeOffset CreatedAt { get; private set; }
}
