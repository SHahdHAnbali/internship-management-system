using Ims.Domain.Common;
using Ims.Domain.Notifications;
using Ims.Domain.Roles;

namespace Ims.UnitTests.Domain;

/// <summary>R47 (AD-66): one "training ending soon" notice per training, recipient and planned end date.</summary>
public sealed class TrainingEndingNoticeTests
{
    private static readonly DateTimeOffset Now = new(2027, 1, 14, 7, 0, 0, TimeSpan.Zero);

    [Fact]
    public void A_notice_records_the_training_assignment_recipient_and_planned_end_date()
    {
        var application = Guid.CreateVersion7();
        var assignment = Guid.CreateVersion7();
        var recipient = Guid.CreateVersion7();

        var notice = TrainingEndingNotice.Create(application, assignment, recipient, UserRole.HR, new DateOnly(2027, 1, 21), Now);

        Assert.Equal(
            (application, assignment, recipient, UserRole.HR, new DateOnly(2027, 1, 21), Now),
            (notice.ApplicationId, notice.AssignmentId, notice.RecipientId, notice.RecipientRole, notice.PlannedEndDate, notice.NotifiedAt));
        Assert.NotEqual(Guid.Empty, notice.Id);
    }

    [Fact]
    public void A_notice_needs_its_records_and_a_UTC_time()
    {
        var id = Guid.CreateVersion7();
        var date = new DateOnly(2027, 1, 21);
        Assert.Throws<DomainException>(() => TrainingEndingNotice.Create(Guid.Empty, id, id, UserRole.Employee, date, Now));
        Assert.Throws<DomainException>(() => TrainingEndingNotice.Create(id, Guid.Empty, id, UserRole.Employee, date, Now));
        Assert.Throws<DomainException>(() => TrainingEndingNotice.Create(id, id, Guid.Empty, UserRole.Employee, date, Now));
        Assert.Throws<DomainException>(() => TrainingEndingNotice.Create(id, id, id, UserRole.Employee, date, Now.ToOffset(TimeSpan.FromHours(2))));
    }

    [Theory]
    [InlineData(UserRole.Admin)]
    [InlineData(UserRole.Trainee)]
    public void A_notice_goes_to_an_Employee_or_an_HR_user_only(UserRole role)
    {
        var id = Guid.CreateVersion7();
        Assert.Throws<DomainException>(() => TrainingEndingNotice.Create(id, id, id, role, new DateOnly(2027, 1, 21), Now));
    }

    [Fact]
    public void The_notification_type_exists_for_the_notice() =>
        Assert.True(Enum.IsDefined(NotificationType.TrainingEndingSoon));
}
