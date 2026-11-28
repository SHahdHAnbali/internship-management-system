using Ims.Domain.Evaluations;
using Ims.Domain.Staff;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Metadata.Builders;

namespace Ims.Infrastructure.Persistence.Configurations;

internal sealed class EvaluationReminderAttemptConfiguration : IEntityTypeConfiguration<EvaluationReminderAttempt>
{
    public void Configure(EntityTypeBuilder<EvaluationReminderAttempt> builder)
    {
        builder.ToTable("evaluation_reminder_attempts", t =>
        {
            t.HasCheckConstraint("ck_evaluation_reminder_attempts_level", "level >= 1");
            // In progress exactly while the primary outcome is Attempting; the HR copy is in progress with it.
            t.HasCheckConstraint(
                "ck_evaluation_reminder_attempts_result",
                "(completed_at IS NULL) = (outcome = 'Attempting') AND " +
                "(completed_at IS NULL OR completed_at >= attempted_at) AND " +
                "(hr_copy_outcome IS NULL OR (hr_copy_outcome = 'Attempting') = (completed_at IS NULL))");
            // The responsible HR is copied only from the third due level, only when the final mentor is the primary
            // recipient (otherwise the HR is the primary recipient), and never twice (AD-66, AD-74).
            t.HasCheckConstraint(
                "ck_evaluation_reminder_attempts_hr_copy",
                "(hr_copy_recipient_id IS NULL) = (hr_copy_outcome IS NULL) AND " +
                "(hr_copy_recipient_id IS NULL OR (primary_basis = 'FinalMentor' AND level >= 3 " +
                "AND hr_copy_recipient_id <> primary_recipient_id))");
        });
        builder.HasOne<EvaluationReminder>().WithMany().HasForeignKey(a => a.ReminderId);
        builder.HasOne<Employee>().WithMany().HasForeignKey(a => a.PrimaryRecipientId);
        builder.HasOne<Employee>().WithMany().HasForeignKey(a => a.HrCopyRecipientId);
        // A due level is attempted at most once, whatever its result: no repeat after acceptance, no replay after an
        // unknown result (AD-74 edge 2), no retry of an explicit failure before the next level (AD-74 B2).
        builder.HasIndex(a => new { a.ReminderId, a.Level }).IsUnique();
    }
}
