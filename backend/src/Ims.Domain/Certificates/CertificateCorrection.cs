using Ims.Domain.Common;

namespace Ims.Domain.Certificates;

/// <summary>
/// Certificate-only manual corrections (owner decision C80; Certificates Phase 2H.1): printed values the current
/// responsible HR replaces on an Invalid certificate, kept apart from every authoritative record (the trainee profile,
/// the application, the assignments, the field and the R27 evaluation are never written). Only these seven values;
/// never the grade, the mentor's comment, the code, the language, the design, the visibility or the signatory.
/// Insert-only: each save is one row with the values it sets (NULL = unchanged by that save), each removal one row naming
/// the values reset to the official value; a value's override is its latest operation (a saved value or a reset). Written only by <c>ims_save_certificate_correction</c>; never returned to HR or the Admin (C24).
/// </summary>
public sealed class CertificateCorrection : Entity
{
    public const int TraineeNameMaxLength = 200;
    public const int UniversityMaxLength = 200;
    public const int FieldNameMaxLength = 100;
    public const int MentorNameMaxLength = 200;

    /// <summary>The seven C80 values, by their API names (also the names a reset row lists).</summary>
    public static readonly string[] Fields =
    [
        "traineeName", "university", "field", "startDate", "endDate", "agreedHours", "finalMentorName",
    ];

    private CertificateCorrection()
    {
    }

    public Guid CertificateId { get; private set; }

    /// <summary>The current responsible HR who saved it.</summary>
    public Guid HrId { get; private set; }

    public string? TraineeName { get; private set; }

    public string? University { get; private set; }

    public string? FieldName { get; private set; }

    public DateOnly? StartDate { get; private set; }

    public DateOnly? EndDate { get; private set; }

    public int? AgreedHours { get; private set; }

    public string? FinalMentorName { get; private set; }

    /// <summary>
    /// The values this row resets to the official value (C80 removal, owner approval after Phase 2H.1): a reset row sets
    /// no value. A value's state is its latest operation by <see cref="Sequence"/>: a saved value, or a reset (the
    /// official value again). Older rows stay as history and never become active again.
    /// </summary>
    public string[]? ResetFields { get; private set; }

    /// <summary>The order of the operations on a certificate (identity), never a timestamp.</summary>
    public long Sequence { get; private set; }

    public DateTimeOffset CreatedAt { get; private set; }
}
