using Ims.Domain.Common;

namespace Ims.Domain.Notifications;

/// <summary>
/// One HR weekly summary e-mail to one HR user for one reporting week (R48; PDF §7 «ملخص أسبوعي»; AD-62 and the owner
/// decisions of the R48 Phase 2B approval). The week is identified by its <see cref="ReportDate"/>: the Thursday (Asia/Hebron)
/// whose 09:00 ends the reporting window. At most one per week and recipient (unique), recorded
/// <see cref="WeeklySummaryOutcome.Attempting"/> before the e-mail is sent, then completed once with what the SMTP server
/// answered (accepted by the server, never "delivered"). A row left Attempting means the run stopped before the outcome
/// was written; it is never sent again. No e-mail address or content is stored. Never deleted.
/// </summary>
public sealed class WeeklySummaryDelivery : Entity
{
    private WeeklySummaryDelivery()
    {
    }

    /// <summary>The Thursday (Asia/Hebron) whose 09:00 ends the reporting window.</summary>
    public DateOnly ReportDate { get; private set; }

    /// <summary>The HR user the summary is addressed to.</summary>
    public Guid RecipientId { get; private set; }

    public DateTimeOffset AttemptedAt { get; private set; }

    public WeeklySummaryOutcome Outcome { get; private set; }

    public DateTimeOffset? CompletedAt { get; private set; }

    public static WeeklySummaryDelivery Attempt(Guid recipientId, DateOnly reportDate, DateTimeOffset now) =>
        reportDate.DayOfWeek != DayOfWeek.Thursday
            ? throw new DomainException("validation.invalid", "A weekly summary's report date is a Thursday.")
            : new()
            {
                RecipientId = Guard.NotEmpty(recipientId, "Recipient"),
                ReportDate = reportDate,
                AttemptedAt = Guard.Utc(now),
                Outcome = WeeklySummaryOutcome.Attempting,
            };

    /// <summary>Records what the SMTP server answered, once.</summary>
    public void Complete(bool accepted, DateTimeOffset now)
    {
        if (Outcome != WeeklySummaryOutcome.Attempting)
        {
            throw new DomainException("weekly_summary.completed", "The weekly summary's outcome is already recorded.");
        }

        Outcome = accepted ? WeeklySummaryOutcome.Accepted : WeeklySummaryOutcome.Failed;
        CompletedAt = Guard.Utc(now);
    }
}

/// <summary>What happened to a weekly summary e-mail (the SMTP server's answer, not inbox delivery).</summary>
public enum WeeklySummaryOutcome
{
    Attempting,
    Accepted,
    Failed,
}
