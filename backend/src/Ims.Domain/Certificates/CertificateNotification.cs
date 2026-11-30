using Ims.Domain.Common;

namespace Ims.Domain.Certificates;

/// <summary>
/// The durable record of one certificate e-mail (Certificates Phase 2I; AD-75 C9, C20, C44–C49, C60–C62; AD-60 items
/// 4–7): written by database triggers inside the business transaction that caused it (so a rolled-back or failed
/// operation records nothing), unique by <see cref="IdempotencyKey"/> (one per issuance, per reactivation event, and one
/// missing-information notice of each kind per certificate), then delivered after the commit by the certificate
/// e-mail dispatcher (disabled until the owner approves the texts). The recipient is resolved at delivery time (the
/// trainee, or the current responsible HR), never stored ahead. It holds no certificate content: the kind, field codes
/// for the missing-information notices, and the delivery state.
/// <para>Mapped for the schema only (AD-38).</para>
/// </summary>
public sealed class CertificateNotification : Entity
{
    /// <summary>The trainee-maintained personal values (profile) and the official training values, by readiness code.</summary>
    public static readonly string[] PersonalFields = ["traineeName", "university"];

    public static readonly string[] OfficialFields =
        ["field", "startDate", "endDate", "agreedHours", "finalMentorName", "grade", "mentorComment"];

    private CertificateNotification()
    {
    }

    public Guid CertificateId { get; private set; }

    public CertificateNotificationKind Kind { get; private set; }

    /// <summary>Deterministic: <c>ready:&lt;certificate&gt;</c>, <c>reactivated:&lt;event&gt;</c>, <c>missing-personal:&lt;certificate&gt;</c>, <c>missing-official:&lt;certificate&gt;</c>.</summary>
    public string IdempotencyKey { get; private set; } = null!;

    /// <summary>The missing values at the first detection (codes only), for the missing-information notices.</summary>
    public string[]? MissingFields { get; private set; }

    public CertificateNotificationStatus Status { get; private set; }

    public int Attempts { get; private set; }

    /// <summary>When the next attempt may run (a retry delay, or the lease of an attempt in progress).</summary>
    public DateTimeOffset? NextAttemptAt { get; private set; }

    public DateTimeOffset? LastAttemptAt { get; private set; }

    public DateTimeOffset? SentAt { get; private set; }

    /// <summary>The account the last attempt went to (a trainee or an employee id), for follow-up; never an address.</summary>
    public Guid? RecipientId { get; private set; }

    /// <summary>Why it was not sent (Unsent), or the sanitized failure code of the last failed attempt.</summary>
    public string? Reason { get; private set; }

    public DateTimeOffset CreatedAt { get; private set; }
}

public enum CertificateNotificationKind
{
    CertificateReady,
    CertificateReactivated,
    MissingPersonalInformation,
    MissingOfficialInformation,
}

public enum CertificateNotificationStatus
{
    /// <summary>To be sent (first attempt, or a retry after a definite SMTP refusal).</summary>
    Pending,

    /// <summary>Accepted by the SMTP server (not proof of inbox delivery).</summary>
    Sent,

    /// <summary>Refused definitely after the last AD-60 retry.</summary>
    Failed,

    /// <summary>The SMTP server may have accepted it (timeout, dropped connection): not retried automatically (NEW-19).</summary>
    Uncertain,

    /// <summary>Not sent on purpose: no recipient, no current responsible HR, or no longer applicable.</summary>
    Unsent,
}
