using Ims.Domain.Common;

namespace Ims.Domain.Certificates;

/// <summary>
/// One attempt to render and store a certificate's PDF (Certificates Phase 2F). Recorded <see cref="CertificatePdfAttemptStatus.Pending"/>
/// with its R2 object key before anything is uploaded, so every object the issuance ever writes is known to the database
/// even when a later step fails or the Worker stops: a stored PDF that no certificate references can always be found,
/// and is never deleted or published automatically (what happens to it is an owner decision). At most one attempt per
/// certificate is Pending (the claim that keeps two runs from issuing the same certificate). It holds no certificate
/// content: the key, the integrity metadata and a technical reason code only.
/// <para>Mapped for the schema only (AD-38): the Worker creates and resolves these rows.</para>
/// </summary>
public sealed class CertificatePdfAttempt : Entity
{
    /// <summary>The technical reasons an attempt ends without issuance (no content, no message).</summary>
    public static readonly string[] Reasons =
    [
        // Failed: no object was written.
        "snapshot.invalid", "assets.font_unavailable", "assets.image_unavailable", "browser.unavailable",
        "browser.rate_limited", "browser.quota_exhausted", "render.failed", "pdf.invalid", "source.blocked",
        // Unreferenced: an object exists, or may exist, under the key.
        "storage.failed", "storage.key_exists", "storage.integrity_failed", "storage.missing", "source.stale",
        "source.not_ready", "certificate.already_issued", "issuance.refused", "issuance.failed", "lease.expired",
    ];

    private CertificatePdfAttempt()
    {
    }

    public Guid CertificateId { get; private set; }

    /// <summary>The R2 key reserved for this attempt's PDF; unique and never reused.</summary>
    public string StorageKey { get; private set; } = null!;

    public CertificatePdfAttemptStatus Status { get; private set; }

    /// <summary>Why the attempt ended without issuance (see <see cref="Reasons"/>); null while Pending and when Issued.</summary>
    public string? Reason { get; private set; }

    /// <summary>The stored object's verified SHA-256 and size, once known.</summary>
    public string? PdfSha256 { get; private set; }

    public int? PdfSizeBytes { get; private set; }

    public DateTimeOffset CreatedAt { get; private set; }

    public DateTimeOffset? ResolvedAt { get; private set; }
}

public enum CertificatePdfAttemptStatus
{
    /// <summary>Claimed: the PDF is being rendered or stored, or the Worker stopped before resolving it.</summary>
    Pending,

    /// <summary>Its PDF is the certificate's issued PDF.</summary>
    Issued,

    /// <summary>Ended before any object was written.</summary>
    Failed,

    /// <summary>Ended without issuance after its object was (or may have been) written: an object no certificate references.</summary>
    Unreferenced,
}
