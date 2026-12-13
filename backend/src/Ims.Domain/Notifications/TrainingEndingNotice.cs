using Ims.Domain.Common;
using Ims.Domain.Roles;

namespace Ims.Domain.Notifications;

/// <summary>
/// One "training ending soon" in-app notice (R47; PDF §7 «اقتراب انتهاء التدريب (7 أيام)»; AD-66, owner decisions of the
/// R47 Phase 2A approval): a recipient was told that an Active training ends on <see cref="PlannedEndDate"/>. Written by
/// the Worker's daily 09:00 Asia/Hebron check together with the <see cref="NotificationType.TrainingEndingSoon"/>
/// notification that points to it, in one transaction. At most one per training application, recipient and planned end
/// date (unique), so a repeated or concurrent run, a changed Admin interval, a transfer back to an earlier mentor or a
/// planned end date seen before never notify the same person twice for the same date; a new planned end date (an
/// extension) can be notified once more. Insert-only and never deleted.
/// </summary>
public sealed class TrainingEndingNotice : Entity
{
    private TrainingEndingNotice()
    {
    }

    /// <summary>The training (application) whose planned end is notified; the key of the notice with the recipient and date.</summary>
    public Guid ApplicationId { get; private set; }

    /// <summary>The Active assignment the check found (the current mentor's), for traceability.</summary>
    public Guid AssignmentId { get; private set; }

    /// <summary>The current mentor (Employee role) or the current responsible HR (HR role) who was notified.</summary>
    public Guid RecipientId { get; private set; }

    /// <summary>
    /// The role the notice was addressed to: <see cref="UserRole.Employee"/> for the current mentor,
    /// <see cref="UserRole.HR"/> for the current responsible HR. C2 (AD-50): the notification is shown only while the
    /// recipient holds this role, so after a role change the previous role's notices are hidden (and kept).
    /// </summary>
    public UserRole RecipientRole { get; private set; }

    /// <summary>The planned end date the notice is about (the assignment's end date when it was notified).</summary>
    public DateOnly PlannedEndDate { get; private set; }

    public DateTimeOffset NotifiedAt { get; private set; }

    public static TrainingEndingNotice Create(
        Guid applicationId,
        Guid assignmentId,
        Guid recipientId,
        UserRole recipientRole,
        DateOnly plannedEndDate,
        DateTimeOffset now) =>
        recipientRole is not (UserRole.Employee or UserRole.HR)
            ? throw new DomainException("validation.invalid", "A training ending notice goes to an Employee or an HR user.")
            : new()
        {
            ApplicationId = Guard.NotEmpty(applicationId, "Application"),
            AssignmentId = Guard.NotEmpty(assignmentId, "Assignment"),
            RecipientId = Guard.NotEmpty(recipientId, "Recipient"),
            RecipientRole = recipientRole,
            PlannedEndDate = plannedEndDate,
            NotifiedAt = Guard.Utc(now),
        };
}
