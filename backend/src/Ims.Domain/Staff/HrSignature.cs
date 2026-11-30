using Ims.Domain.Common;

namespace Ims.Domain.Staff;

/// <summary>
/// One immutable version of an HR user's signature image (AD-75 C8, owner approval 2026-11-30): uploaded by that HR
/// user from their own account, never on behalf of another. A replacement is a new version; a version is never changed
/// or deleted (database guard and no-delete triggers), so a certificate keeps the exact signature it was issued with
/// (<see cref="Certificates.Certificate.SignatureId"/>). The image is stored in the private database like the
/// template images (PNG, JPEG or WebP, at most <see cref="MaxBytes"/>); the audit log records its size and hash only.
/// <para>Mapped for the schema only (AD-38).</para>
/// </summary>
public sealed class HrSignature : Entity
{
    public const int MaxBytes = 512 * 1024;
    public const int MinDimension = 16;
    public const int MaxDimension = 4096;

    public static readonly string[] ContentTypes = ["image/png", "image/jpeg", "image/webp"];

    private HrSignature()
    {
        Image = [];
        ContentType = null!;
        Sha256 = null!;
    }

    /// <summary>The HR user who uploaded it (the signatory).</summary>
    public Guid EmployeeId { get; private set; }

    public byte[] Image { get; private set; }

    public string ContentType { get; private set; }

    /// <summary>SHA-256 (lower-case hex) of <see cref="Image"/>, checked by the database on insert.</summary>
    public string Sha256 { get; private set; }

    public int SizeBytes { get; private set; }

    public int Width { get; private set; }

    public int Height { get; private set; }

    public DateTimeOffset UploadedAt { get; private set; }
}
