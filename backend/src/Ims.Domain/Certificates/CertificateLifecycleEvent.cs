using Ims.Domain.Common;

namespace Ims.Domain.Certificates;

/// <summary>
/// One management event of an issued certificate (Certificates Phase 2H; AD-75 C16–C19, C23): its revocation by the
/// current responsible HR with the mandatory reason, the HR's request to correct it (a new PDF from the authoritative
/// records, with its original design and language), and its reactivation. Insert-only: the history is never changed.
/// It holds no certificate content; the revocation reason is kept here, never shown in the Admin audit viewer.
/// <para>Mapped for the schema only (AD-38): rows are written only by the lifecycle database functions.</para>
/// </summary>
public sealed class CertificateLifecycleEvent : Entity
{
    public const int ReasonMaxLength = 2000;

    private CertificateLifecycleEvent()
    {
    }

    public Guid CertificateId { get; private set; }

    public CertificateLifecycleEventKind Kind { get; private set; }

    /// <summary>The HR member who acted (revocation, correction request, reactivation) or whose request was completed.</summary>
    public Guid HrId { get; private set; }

    /// <summary>The revocation reason (mandatory for <see cref="CertificateLifecycleEventKind.Revoked"/>, absent otherwise).</summary>
    public string? Reason { get; private set; }

    /// <summary>For a reactivation: the PDF made current (the previous one stays stored, C36).</summary>
    public string? PdfStorageKey { get; private set; }

    public DateTimeOffset OccurredAt { get; private set; }
}

public enum CertificateLifecycleEventKind
{
    Revoked,
    CorrectionRequested,
    Reactivated,
}
