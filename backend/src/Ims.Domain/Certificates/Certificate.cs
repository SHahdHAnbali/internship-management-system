using Ims.Domain.Common;

namespace Ims.Domain.Certificates;

/// <summary>
/// A training's certificate record (AD-75; Certificates Phase 2B: preparation only). One per training application, created
/// automatically once the training is eligible (C1–C4: an ended Completed or EndedEarly training with a submitted final
/// evaluation graded Good or better, or comment-only) and kept in <see cref="CertificateStatus.Preparing"/> until a later
/// phase generates and stores its PDF and issues it (C14). Eligibility and data readiness are separate:
/// <see cref="Eligible"/> is the latest eligibility assessment and <see cref="MissingItems"/> lists the mandatory items
/// (C6, C7) still missing, by identifier only; a record is ready for the PDF phase when it is eligible and nothing is
/// missing. It holds no certificate content (no names, grade or comment): those are read from their sources when needed.
/// <para>Mapped for the schema only (AD-38): the Worker creates and updates these rows.</para>
/// </summary>
public sealed class Certificate : Entity
{
    /// <summary>The mandatory certificate items a record may list as missing (C6, C7).</summary>
    public static readonly string[] Items =
    [
        "traineeName", "university", "field", "startDate", "endDate", "agreedHours", "finalMentorName", "grade", "mentorComment",
    ];

    private Certificate()
    {
    }

    public Guid ApplicationId { get; private set; }

    /// <summary>The training's one final evaluation (AD-66), submitted when the record was created.</summary>
    public Guid EvaluationId { get; private set; }

    public CertificateStatus Status { get; private set; }

    /// <summary>The latest eligibility assessment (it can change before issuance, for example after a correction, C42).</summary>
    public bool Eligible { get; private set; }

    /// <summary>The identifiers (see <see cref="Items"/>) of the mandatory items still missing; empty when complete.</summary>
    public string[] MissingItems { get; private set; } = [];

    public DateTimeOffset CreatedAt { get; private set; }

    public DateTimeOffset UpdatedAt { get; private set; }
}

/// <summary>Only the preparation state exists so far; the issued states come with the PDF phase.</summary>
public enum CertificateStatus
{
    Preparing,
}
