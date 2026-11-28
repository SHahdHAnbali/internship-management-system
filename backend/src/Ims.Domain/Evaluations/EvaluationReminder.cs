using Ims.Domain.Common;

namespace Ims.Domain.Evaluations;

/// <summary>
/// The late-evaluation reminder state of one ended training (R28; AD-66, NEW-37, AD-74): created only when HR records the
/// training's end as Completed or EndedEarly after R28's activation (Q-A: no backfill), one per training application.
/// <para>
/// <see cref="AnchorAt"/> is the moment HR recorded the ending (never the actual end date entered) and never changes.
/// <see cref="DueLevel"/> counts the due reminder intervals elapsed since the anchor, including those without a
/// successful send (AD-74 edge 1); it decides the escalation (the responsible HR from level 3) and never decreases.
/// <see cref="LastSuccessAt"/> and <see cref="LastSuccessLevel"/> record only confirmed SMTP acceptance (Q-D), kept apart
/// from the due level. <see cref="IntervalDays"/> is the interval in force (the Admin setting), so a change can be
/// applied from the last successful send (NEW-37 b) without resetting the sequence.
/// </para>
/// <para>Mapped for the schema only (AD-38): the Worker creates these rows when HR records an ending and updates them
/// in the daily reminder run.</para>
/// </summary>
public sealed class EvaluationReminder : Entity
{
    private EvaluationReminder()
    {
    }

    public Guid ApplicationId { get; private set; }

    /// <summary>The training's ended (latest) assignment.</summary>
    public Guid AssignmentId { get; private set; }

    /// <summary>When HR recorded the training's end: the scheduling anchor (NEW-37 a). Immutable.</summary>
    public DateTimeOffset AnchorAt { get; private set; }

    public int IntervalDays { get; private set; }

    public int DueLevel { get; private set; }

    public DateTimeOffset NextDueAt { get; private set; }

    /// <summary>
    /// The actual due moment of the latest accounted due level (null at level 0). Stored, never derived from
    /// <see cref="NextDueAt"/> and <see cref="IntervalDays"/>, so an interval change never counts an elapsed level twice
    /// (NEW-37 b, AD-74 edge 1). It moves only forward, and only with a new due level.
    /// </summary>
    public DateTimeOffset? CurrentLevelDueAt { get; private set; }

    public DateTimeOffset? LastSuccessAt { get; private set; }

    public int? LastSuccessLevel { get; private set; }

    public DateTimeOffset CreatedAt { get; private set; }

    public DateTimeOffset UpdatedAt { get; private set; }
}
