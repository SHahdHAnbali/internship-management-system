using Ims.Domain.Common;
using Ims.Domain.Notifications;

namespace Ims.UnitTests.Domain;

/// <summary>R48: one weekly summary attempt per Thursday and HR user, completed once with the SMTP server's answer.</summary>
public sealed class WeeklySummaryDeliveryTests
{
    private static readonly DateTimeOffset Now = new(2027, 1, 14, 7, 0, 0, TimeSpan.Zero);
    private static readonly DateOnly Thursday = new(2027, 1, 14);

    [Fact]
    public void A_delivery_is_attempting_until_its_outcome_is_recorded_once()
    {
        var delivery = WeeklySummaryDelivery.Attempt(Guid.CreateVersion7(), Thursday, Now);
        Assert.Equal((WeeklySummaryOutcome.Attempting, Thursday, Now), (delivery.Outcome, delivery.ReportDate, delivery.AttemptedAt));
        Assert.Null(delivery.CompletedAt);

        delivery.Complete(accepted: false, Now.AddSeconds(3));
        Assert.Equal((WeeklySummaryOutcome.Failed, Now.AddSeconds(3)), (delivery.Outcome, delivery.CompletedAt!.Value));
        Assert.Equal(
            "weekly_summary.completed",
            Assert.Throws<DomainException>(() => delivery.Complete(accepted: true, Now)).Code);

        var accepted = WeeklySummaryDelivery.Attempt(Guid.CreateVersion7(), Thursday, Now);
        accepted.Complete(accepted: true, Now);
        Assert.Equal(WeeklySummaryOutcome.Accepted, accepted.Outcome);
    }

    [Fact]
    public void A_delivery_is_for_a_Thursday_a_recipient_and_a_UTC_time()
    {
        Assert.Throws<DomainException>(() => WeeklySummaryDelivery.Attempt(Guid.CreateVersion7(), Thursday.AddDays(1), Now));
        Assert.Throws<DomainException>(() => WeeklySummaryDelivery.Attempt(Guid.Empty, Thursday, Now));
        Assert.Throws<DomainException>(
            () => WeeklySummaryDelivery.Attempt(Guid.CreateVersion7(), Thursday, Now.ToOffset(TimeSpan.FromHours(2))));
    }
}
