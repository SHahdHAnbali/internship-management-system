using Ims.Domain.Common;

namespace Ims.Domain.Evaluations;

/// <summary>
/// One reserved attempt to send a late-evaluation reminder for one due level (R28; AD-66, AD-74). A level is attempted at
/// most once, whatever its result (unique per reminder and level): an accepted level is not repeated, an unknown result is
/// never replayed (AD-74 edge 2) and an explicit failure is not retried before the next level (AD-74 B2). A level for
/// which nobody was eligible (Q-B) or e-mails were disabled (Q-E) has no attempt, so it can still be attempted later.
/// <para>
/// The primary recipient's result (<see cref="Outcome"/>) decides whether the level counts as sent (AD-74 edge 3); the
/// responsible HR's escalation copy, from level 3 only, has its own result. Once completed, an attempt never changes, so
/// later role changes never rewrite its history.
/// </para>
/// <para>Mapped for the schema only (AD-38): the Worker writes these rows in the daily reminder run.</para>
/// </summary>
public sealed class EvaluationReminderAttempt : Entity
{
    private EvaluationReminderAttempt()
    {
    }

    public Guid ReminderId { get; private set; }

    /// <summary>The due level this attempt was made for (1, 2, …).</summary>
    public int Level { get; private set; }

    /// <summary>When the attempt was reserved, before any e-mail was handed to the SMTP server.</summary>
    public DateTimeOffset AttemptedAt { get; private set; }

    public Guid PrimaryRecipientId { get; private set; }

    public EvaluationReminderRecipientBasis PrimaryBasis { get; private set; }

    public EvaluationReminderOutcome Outcome { get; private set; }

    /// <summary>The responsible HR copied from level 3, when the primary recipient is the final mentor.</summary>
    public Guid? HrCopyRecipientId { get; private set; }

    public EvaluationReminderOutcome? HrCopyOutcome { get; private set; }

    /// <summary>When the results were recorded; null while the attempt is still <see cref="EvaluationReminderOutcome.Attempting"/>.</summary>
    public DateTimeOffset? CompletedAt { get; private set; }
}

/// <summary>Why the primary recipient received the reminder (AD-66: the final mentor, or the responsible HR instead).</summary>
public enum EvaluationReminderRecipientBasis
{
    FinalMentor,
    ResponsibleHr,
}

/// <summary>What the SMTP server answered (Q-D): acceptance is not inbox delivery; unknown is neither accepted nor failed.</summary>
public enum EvaluationReminderOutcome
{
    Attempting,
    Accepted,
    Failed,
    Unknown,
}
