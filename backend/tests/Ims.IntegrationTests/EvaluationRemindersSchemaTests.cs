using Ims.IntegrationTests.Infrastructure;
using Npgsql;

namespace Ims.IntegrationTests;

/// <summary>
/// Migration EvaluationReminders (R28 database foundation; AD-66, NEW-37, AD-74): the tracking records, their attempts and
/// the EvaluationRequested notification type. The schema only: nothing writes these tables yet (later R28 phases).
/// </summary>
public sealed class EvaluationRemindersSchemaTests(ImsApiFactory factory) : IClassFixture<ImsApiFactory>
{
    private static readonly string[] Tables = ["evaluation_reminders", "evaluation_reminder_attempts"];

    private readonly CancellationToken _ct = TestContext.Current.CancellationToken;

    private async Task<NpgsqlConnection> OpenAsync()
    {
        var connection = new NpgsqlConnection(factory.ConnectionString);
        await connection.OpenAsync(_ct);
        return connection;
    }

    /// <summary>An ended training with its tracking record (anchor 2027-01-10 09:00 UTC, interval 3); returns the ids.</summary>
    private static async Task<(Guid Reminder, Guid Application, Guid Assignment, Guid Mentor, Guid Hr)> ReminderAsync(NpgsqlConnection connection)
    {
        var (application, assignment, mentor) = await EvaluationSql.TrainingAsync(connection);
        var (reminder, hr) = (Guid.CreateVersion7(), Guid.CreateVersion7());
        await EvaluationSql.ExecuteAsync(connection, $"""
            INSERT INTO employees (id, full_name, email, role) VALUES ('{hr}', 'Synthetic HR', '{hr}@company.example', 'HR');
            INSERT INTO evaluation_reminders (id, application_id, assignment_id, anchor_at, interval_days, due_level, next_due_at, created_at, updated_at)
              VALUES ('{reminder}', '{application}', '{assignment}', '2027-01-10T09:00:00Z', 3, 0, '2027-01-13T09:00:00Z', now(), now());
            """);
        return (reminder, application, assignment, mentor, hr);
    }

    private static Task AttemptAsync(NpgsqlConnection connection, Guid reminder, int level, Guid primary, string outcome = "Attempting",
        string? completedAt = null, Guid? hrCopy = null, string? hrOutcome = null, string basis = "FinalMentor")
        => EvaluationSql.ExecuteAsync(connection, $"""
            INSERT INTO evaluation_reminder_attempts (id, reminder_id, level, attempted_at, primary_recipient_id, primary_basis, outcome,
                                                      hr_copy_recipient_id, hr_copy_outcome, completed_at)
              VALUES (gen_random_uuid(), '{reminder}', {level}, '2027-01-13T09:00:00Z', '{primary}', '{basis}', '{outcome}',
                      {(hrCopy is null ? "NULL" : $"'{hrCopy}'")}, {(hrOutcome is null ? "NULL" : $"'{hrOutcome}'")},
                      {(completedAt is null ? "NULL" : $"'{completedAt}'")})
            """);

    [Fact]
    public async Task Tables_have_exactly_the_planned_columns()
    {
        await using var connection = await OpenAsync();

        Assert.Equal(
            "evaluation_reminders: id uuid NO, application_id uuid NO, assignment_id uuid NO, anchor_at timestamp with time zone NO, " +
            "interval_days integer NO, due_level integer NO, next_due_at timestamp with time zone NO, current_level_due_at timestamp with time zone YES, " +
            "last_success_at timestamp with time zone YES, " +
            "last_success_level integer YES, created_at timestamp with time zone NO, updated_at timestamp with time zone NO | " +
            "evaluation_reminder_attempts: id uuid NO, reminder_id uuid NO, level integer NO, attempted_at timestamp with time zone NO, " +
            "primary_recipient_id uuid NO, primary_basis character varying(32) NO, outcome character varying(32) NO, hr_copy_recipient_id uuid YES, " +
            "hr_copy_outcome character varying(32) YES, completed_at timestamp with time zone YES",
            await EvaluationSql.ScalarAsync(connection, """
                SELECT string_agg(t || ': ' || cols, ' | ' ORDER BY array_position(ARRAY['evaluation_reminders','evaluation_reminder_attempts'], t))
                  FROM (SELECT c.relname AS t,
                               string_agg(a.attname || ' ' || format_type(a.atttypid, a.atttypmod) || ' ' || CASE WHEN a.attnotnull THEN 'NO' ELSE 'YES' END, ', ' ORDER BY a.attnum) AS cols
                          FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid
                         WHERE c.relname IN ('evaluation_reminders','evaluation_reminder_attempts') AND a.attnum > 0 AND NOT a.attisdropped
                         GROUP BY c.relname) s
                """));
    }

    [Fact]
    public async Task Foreign_keys_restrict_deletes_and_the_unique_keys_exist()
    {
        await using var connection = await OpenAsync();

        Assert.Equal(
            "evaluation_reminder_attempts.hr_copy_recipient_id→employees r;evaluation_reminder_attempts.primary_recipient_id→employees r;" +
            "evaluation_reminder_attempts.reminder_id→evaluation_reminders r;evaluation_reminders.application_id→training_applications r;" +
            "evaluation_reminders.assignment_id→assignments r",
            await EvaluationSql.ScalarAsync(connection, """
                SELECT string_agg(fk, ';' ORDER BY fk) FROM (
                  SELECT format('%s.%s→%s %s', c.conrelid::regclass, a.attname, c.confrelid::regclass, c.confdeltype) AS fk
                    FROM pg_constraint c JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = c.conkey[1]
                   WHERE c.contype = 'f' AND c.conrelid::regclass::text IN ('evaluation_reminders','evaluation_reminder_attempts')) s
                """));
        Assert.Equal(
            "ix_evaluation_reminder_attempts_hr_copy_recipient_id,ix_evaluation_reminder_attempts_primary_recipient_id,ix_evaluation_reminders_assignment_id," +
            "ux_evaluation_reminder_attempts_reminder_id_level,ux_evaluation_reminders_application_id",
            await EvaluationSql.ScalarAsync(connection, """
                SELECT string_agg(indexname, ',' ORDER BY indexname) FROM pg_indexes
                 WHERE tablename IN ('evaluation_reminders','evaluation_reminder_attempts') AND indexname NOT LIKE 'pk_%'
                """));
        var missing = await EvaluationSql.RefusedAsync(connection, $"""
            INSERT INTO evaluation_reminders (id, application_id, assignment_id, anchor_at, interval_days, due_level, next_due_at, created_at, updated_at)
              VALUES (gen_random_uuid(), '{Guid.CreateVersion7()}', '{Guid.CreateVersion7()}', now(), 3, 0, now() + interval '3 days', now(), now())
            """);
        Assert.Equal(PostgresErrorCodes.ForeignKeyViolation, missing.SqlState);
    }

    [Fact]
    public async Task Both_tables_are_audited_guarded_and_refuse_delete_and_truncate()
    {
        await using var connection = await OpenAsync();
        var (reminder, _, _, mentor, _) = await ReminderAsync(connection);
        await AttemptAsync(connection, reminder, 1, mentor);

        Assert.Equal(
            "evaluation_reminder_attempts:audit_row_change,evaluation_reminder_attempts_guard,no_delete,no_truncate;" +
            "evaluation_reminders:audit_row_change,evaluation_reminders_guard,no_delete,no_truncate",
            await EvaluationSql.ScalarAsync(connection, """
                SELECT string_agg(relname || ':' || triggers, ';' ORDER BY relname)
                  FROM (SELECT c.relname, string_agg(t.tgname, ',' ORDER BY t.tgname) AS triggers
                          FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
                         WHERE NOT t.tgisinternal AND c.relname IN ('evaluation_reminders','evaluation_reminder_attempts')
                         GROUP BY c.relname) s
                """));
        Assert.Equal(2L, await EvaluationSql.ScalarAsync(connection, $"""
            SELECT count(*) FROM audit_logs WHERE operation = 'INSERT' AND table_name IN ('evaluation_reminders','evaluation_reminder_attempts')
               AND (entity_id = '{reminder}' OR new_values ->> 'reminder_id' = '{reminder}')
            """));
        foreach (var table in Tables)
        {
            Assert.Equal(PostgresErrorCodes.RestrictViolation, (await EvaluationSql.RefusedAsync(connection, $"DELETE FROM {table}")).SqlState);
            Assert.Equal(PostgresErrorCodes.RestrictViolation, (await EvaluationSql.RefusedAsync(connection, $"TRUNCATE {table} CASCADE")).SqlState);
        }
    }

    [Fact]
    public async Task One_tracking_record_per_training_and_none_created_for_existing_trainings()
    {
        await using var connection = await OpenAsync();
        // An ended training and its evaluation, written as before R28: no tracking record appears by itself (no backfill).
        var (application, assignment, _) = await EvaluationSql.TrainingAsync(connection);
        await EvaluationSql.EvaluationAsync(connection, application, assignment);
        Assert.Equal(0L, await EvaluationSql.ScalarAsync(connection, $"SELECT count(*) FROM evaluation_reminders WHERE application_id = '{application}'"));

        var (_, tracked, trackedAssignment, _, _) = await ReminderAsync(connection);
        var second = await EvaluationSql.RefusedAsync(connection, $"""
            INSERT INTO evaluation_reminders (id, application_id, assignment_id, anchor_at, interval_days, due_level, next_due_at, created_at, updated_at)
              VALUES (gen_random_uuid(), '{tracked}', '{trackedAssignment}', now(), 3, 0, now() + interval '3 days', now(), now())
            """);
        Assert.Equal(PostgresErrorCodes.UniqueViolation, second.SqlState);
        Assert.Equal("ux_evaluation_reminders_application_id", second.ConstraintName);
    }

    [Theory]
    [InlineData("interval_days = 0", "ck_evaluation_reminders_interval")]
    [InlineData("next_due_at = anchor_at", "ck_evaluation_reminders_next_due")]
    [InlineData("last_success_at = '2027-01-13T09:00:00Z'", "ck_evaluation_reminders_last_success")]
    [InlineData("last_success_at = '2027-01-13T09:00:00Z', last_success_level = 1", "ck_evaluation_reminders_last_success")]
    [InlineData("due_level = 1, current_level_due_at = '2027-01-13T09:00:00Z', next_due_at = '2027-01-16T09:00:00Z', " +
                "last_success_at = '2027-01-09T09:00:00Z', last_success_level = 1", "ck_evaluation_reminders_last_success")]
    public async Task Invalid_reminder_states_are_refused(string change, string constraint)
    {
        await using var connection = await OpenAsync();
        var (reminder, _, _, _, _) = await ReminderAsync(connection);

        var refused = await EvaluationSql.RefusedAsync(connection, $"UPDATE evaluation_reminders SET {change} WHERE id = '{reminder}'");

        Assert.Equal(PostgresErrorCodes.CheckViolation, refused.SqlState);
        Assert.Equal(constraint, refused.ConstraintName);
    }

    [Fact]
    public async Task A_negative_due_level_is_refused_on_insert_and_as_a_decrease_on_update()
    {
        await using var connection = await OpenAsync();
        var (reminder, _, _, _, _) = await ReminderAsync(connection);
        var (application, assignment, _) = await EvaluationSql.TrainingAsync(connection);

        var inserted = await EvaluationSql.RefusedAsync(connection, $"""
            INSERT INTO evaluation_reminders (id, application_id, assignment_id, anchor_at, interval_days, due_level, next_due_at,
                                              current_level_due_at, created_at, updated_at)
              VALUES (gen_random_uuid(), '{application}', '{assignment}', now(), 3, -1, now() + interval '3 days',
                      now() + interval '1 day', now(), now())
            """);
        Assert.Equal(PostgresErrorCodes.CheckViolation, inserted.SqlState);
        Assert.Equal("ck_evaluation_reminders_due_level", inserted.ConstraintName);
        // On an update the guard answers first: a due level never decreases.
        var updated = await EvaluationSql.RefusedAsync(connection, $"UPDATE evaluation_reminders SET due_level = -1 WHERE id = '{reminder}'");
        Assert.Equal(PostgresErrorCodes.RestrictViolation, updated.SqlState);
        Assert.Equal("evaluation_reminders_due_level_monotonic", updated.ConstraintName);
    }

    [Theory]
    [InlineData("anchor_at = anchor_at + interval '1 hour'", "evaluation_reminders_identity_immutable")]
    [InlineData("application_id = application_id", null)]
    [InlineData("due_level = 2, current_level_due_at = '2027-01-16T09:00:00Z', next_due_at = '2027-01-19T09:00:00Z'", null)]
    public async Task The_anchor_and_identity_are_permanent_and_the_due_level_only_grows(string change, string? constraint)
    {
        await using var connection = await OpenAsync();
        var (reminder, _, _, _, _) = await ReminderAsync(connection);

        if (constraint is null)
        {
            await EvaluationSql.ExecuteAsync(connection, $"UPDATE evaluation_reminders SET {change} WHERE id = '{reminder}'");
            return;
        }

        var refused = await EvaluationSql.RefusedAsync(connection, $"UPDATE evaluation_reminders SET {change} WHERE id = '{reminder}'");
        Assert.Equal(PostgresErrorCodes.RestrictViolation, refused.SqlState);
        Assert.Equal(constraint, refused.ConstraintName);
    }

    [Fact]
    public async Task The_due_level_and_the_last_success_never_go_back_and_an_interval_change_keeps_them()
    {
        await using var connection = await OpenAsync();
        var (reminder, _, _, _, _) = await ReminderAsync(connection);
        // Three elapsed levels, the first one sent; then the Admin's interval changes (NEW-37 b): state kept.
        await EvaluationSql.ExecuteAsync(connection, $"""
            UPDATE evaluation_reminders SET due_level = 3, current_level_due_at = '2027-01-19T09:00:00Z', next_due_at = '2027-01-22T09:00:00Z',
                   last_success_at = '2027-01-13T09:00:00Z', last_success_level = 1 WHERE id = '{reminder}';
            UPDATE evaluation_reminders SET interval_days = 5, next_due_at = '2027-01-23T09:00:00Z' WHERE id = '{reminder}';
            """);

        var lower = await EvaluationSql.RefusedAsync(connection, $"UPDATE evaluation_reminders SET due_level = 2 WHERE id = '{reminder}'");
        Assert.Equal("evaluation_reminders_due_level_monotonic", lower.ConstraintName);
        var undone = await EvaluationSql.RefusedAsync(connection,
            $"UPDATE evaluation_reminders SET last_success_at = NULL, last_success_level = NULL WHERE id = '{reminder}'");
        Assert.Equal("evaluation_reminders_success_monotonic", undone.ConstraintName);
        Assert.Equal("3 5 1 2027-01-19 09:00", await EvaluationSql.ScalarAsync(connection,
            $"SELECT format('%s %s %s %s', due_level, interval_days, last_success_level, to_char(current_level_due_at AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI')) FROM evaluation_reminders WHERE id = '{reminder}'"));
    }

    [Theory]
    [InlineData(1, "NULL", "2027-01-16T09:00:00Z")] // a positive level without its due moment
    [InlineData(0, "'2027-01-12T09:00:00Z'", "2027-01-13T09:00:00Z")] // a due moment at level 0
    [InlineData(1, "'2027-01-10T09:00:00Z'", "2027-01-13T09:00:00Z")] // not after the anchor
    [InlineData(1, "'2027-01-13T09:00:00Z'", "2027-01-13T09:00:00Z")] // not before the next due moment
    public async Task The_current_level_due_moment_is_null_exactly_at_level_zero_and_between_the_anchor_and_the_next(
        int level, string dueAt, string nextDue)
    {
        await using var connection = await OpenAsync();
        var (application, assignment, _) = await EvaluationSql.TrainingAsync(connection);

        var refused = await EvaluationSql.RefusedAsync(connection, $"""
            INSERT INTO evaluation_reminders (id, application_id, assignment_id, anchor_at, interval_days, due_level, next_due_at,
                                              current_level_due_at, created_at, updated_at)
              VALUES (gen_random_uuid(), '{application}', '{assignment}', '2027-01-10T09:00:00Z', 3, {level}, '{nextDue}', {dueAt}, now(), now())
            """);

        Assert.Equal(PostgresErrorCodes.CheckViolation, refused.SqlState);
        Assert.Equal("ck_evaluation_reminders_current_level_due", refused.ConstraintName);
    }

    [Theory]
    [InlineData("current_level_due_at = '2027-01-14T09:00:00Z'")] // back, without a new level
    [InlineData("current_level_due_at = '2027-01-17T09:00:00Z'")] // forward, without a new level (an interval change)
    [InlineData("current_level_due_at = NULL")]
    [InlineData("due_level = 3, next_due_at = '2027-01-22T09:00:00Z'")] // a new level without its own due moment
    [InlineData("due_level = 3, current_level_due_at = '2027-01-15T09:00:00Z', next_due_at = '2027-01-22T09:00:00Z'")] // backwards
    public async Task The_current_level_due_moment_moves_only_forward_and_only_with_a_new_level(string change)
    {
        await using var connection = await OpenAsync();
        var (reminder, _, _, _, _) = await ReminderAsync(connection);
        await EvaluationSql.ExecuteAsync(connection, $"""
            UPDATE evaluation_reminders SET due_level = 2, current_level_due_at = '2027-01-16T09:00:00Z',
                   next_due_at = '2027-01-19T09:00:00Z' WHERE id = '{reminder}'
            """);

        var refused = await EvaluationSql.RefusedAsync(connection, $"UPDATE evaluation_reminders SET {change} WHERE id = '{reminder}'");

        Assert.Equal(PostgresErrorCodes.RestrictViolation, refused.SqlState);
        Assert.Equal("evaluation_reminders_level_due_monotonic", refused.ConstraintName);
    }

    [Fact]
    public async Task An_interval_change_keeps_the_current_level_due_moment_and_a_new_level_records_its_own()
    {
        await using var connection = await OpenAsync();
        var (reminder, _, _, _, _) = await ReminderAsync(connection);
        await EvaluationSql.ExecuteAsync(connection, $"""
            UPDATE evaluation_reminders SET due_level = 2, current_level_due_at = '2027-01-16T09:00:00Z',
                   next_due_at = '2027-01-19T09:00:00Z' WHERE id = '{reminder}';
            UPDATE evaluation_reminders SET interval_days = 5, next_due_at = '2027-01-20T09:00:00Z' WHERE id = '{reminder}';
            UPDATE evaluation_reminders SET due_level = 3, current_level_due_at = '2027-01-20T09:00:00Z',
                   next_due_at = '2027-01-25T09:00:00Z' WHERE id = '{reminder}';
            """);

        Assert.Equal("3 5 2027-01-20 09:00 2027-01-10 09:00", await EvaluationSql.ScalarAsync(connection,
            $"SELECT format('%s %s %s %s', due_level, interval_days, to_char(current_level_due_at AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI'), to_char(anchor_at AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI')) FROM evaluation_reminders WHERE id = '{reminder}'"));
    }

    [Theory]
    [InlineData("Accepted")]
    [InlineData("Failed")]
    [InlineData("Unknown")]
    [InlineData("Attempting")]
    public async Task A_level_is_attempted_once_whatever_its_result_and_a_later_level_still_can_be(string outcome)
    {
        await using var connection = await OpenAsync();
        var (reminder, _, _, mentor, _) = await ReminderAsync(connection);
        await AttemptAsync(connection, reminder, 1, mentor, outcome, outcome == "Attempting" ? null : "2027-01-13T09:00:05Z");

        // No repeat after acceptance, no replay of an unknown result (edge 2), no retry of a failure before the next level (B2).
        var again = await EvaluationSql.RefusedAsync(connection,
            $"INSERT INTO evaluation_reminder_attempts (id, reminder_id, level, attempted_at, primary_recipient_id, primary_basis, outcome) VALUES (gen_random_uuid(), '{reminder}', 1, now(), '{mentor}', 'FinalMentor', 'Attempting')");
        Assert.Equal(PostgresErrorCodes.UniqueViolation, again.SqlState);
        Assert.Equal("ux_evaluation_reminder_attempts_reminder_id_level", again.ConstraintName);

        await AttemptAsync(connection, reminder, 2, mentor);
        Assert.Equal($"1:{outcome},2:Attempting", await EvaluationSql.ScalarAsync(connection,
            $"SELECT string_agg(level || ':' || outcome, ',' ORDER BY level) FROM evaluation_reminder_attempts WHERE reminder_id = '{reminder}'"));
    }

    [Fact]
    public async Task The_primary_and_the_hr_copy_results_are_independent_and_completed_once()
    {
        await using var connection = await OpenAsync();
        var (reminder, _, _, mentor, hr) = await ReminderAsync(connection);
        await AttemptAsync(connection, reminder, 3, mentor, hrCopy: hr, hrOutcome: "Attempting");

        // Primary accepted, HR copy failed (edge 3): one write, then never again.
        await EvaluationSql.ExecuteAsync(connection, $"""
            UPDATE evaluation_reminder_attempts SET outcome = 'Accepted', hr_copy_outcome = 'Failed', completed_at = '2027-01-19T09:00:05Z'
             WHERE reminder_id = '{reminder}' AND level = 3
            """);
        Assert.Equal("Accepted Failed", await EvaluationSql.ScalarAsync(connection,
            $"SELECT outcome || ' ' || hr_copy_outcome FROM evaluation_reminder_attempts WHERE reminder_id = '{reminder}'"));

        var rewrite = await EvaluationSql.RefusedAsync(connection,
            $"UPDATE evaluation_reminder_attempts SET hr_copy_outcome = 'Accepted' WHERE reminder_id = '{reminder}'");
        Assert.Equal("evaluation_reminder_attempts_completed_immutable", rewrite.ConstraintName);
        var recipient = await EvaluationSql.RefusedAsync(connection,
            $"UPDATE evaluation_reminder_attempts SET primary_recipient_id = '{hr}' WHERE reminder_id = '{reminder}'");
        Assert.Equal("evaluation_reminder_attempts_identity_immutable", recipient.ConstraintName);
    }

    [Theory]
    [InlineData(1, "Accepted", null, null, "FinalMentor", "ck_evaluation_reminder_attempts_result")]
    [InlineData(1, "Attempting", "2027-01-13T09:00:05Z", null, "FinalMentor", "ck_evaluation_reminder_attempts_result")]
    [InlineData(3, "Accepted", "2027-01-13T09:00:05Z", "Attempting", "FinalMentor", "ck_evaluation_reminder_attempts_result")]
    [InlineData(2, "Attempting", null, "Attempting", "FinalMentor", "ck_evaluation_reminder_attempts_hr_copy")]
    [InlineData(3, "Attempting", null, "Attempting", "ResponsibleHr", "ck_evaluation_reminder_attempts_hr_copy")]
    [InlineData(1, "Delivered", "2027-01-13T09:00:05Z", null, "FinalMentor", "ck_evaluation_reminder_attempts_outcome")]
    [InlineData(1, "Attempting", null, null, "Admin", "ck_evaluation_reminder_attempts_primary_basis")]
    [InlineData(0, "Attempting", null, null, "FinalMentor", "ck_evaluation_reminder_attempts_level")]
    public async Task Invalid_attempts_are_refused(int level, string outcome, string? completedAt, string? hrOutcome, string basis, string constraint)
    {
        await using var connection = await OpenAsync();
        var (reminder, _, _, mentor, hr) = await ReminderAsync(connection);

        var refused = await Assert.ThrowsAsync<PostgresException>(() =>
            AttemptAsync(connection, reminder, level, mentor, outcome, completedAt, hrOutcome is null ? null : hr, hrOutcome, basis));

        Assert.Equal(PostgresErrorCodes.CheckViolation, refused.SqlState);
        Assert.Equal(constraint, refused.ConstraintName);
    }

    [Fact]
    public async Task The_hr_copy_is_never_the_primary_recipient_and_notifications_accept_the_evaluation_request()
    {
        await using var connection = await OpenAsync();
        var (reminder, application, _, mentor, _) = await ReminderAsync(connection);

        var same = await Assert.ThrowsAsync<PostgresException>(() =>
            AttemptAsync(connection, reminder, 3, mentor, hrCopy: mentor, hrOutcome: "Attempting"));
        Assert.Equal("ck_evaluation_reminder_attempts_hr_copy", same.ConstraintName);

        await EvaluationSql.ExecuteAsync(connection, $"""
            INSERT INTO notifications (id, recipient_id, type, entity_id, is_read, created_at)
              VALUES (gen_random_uuid(), '{mentor}', 'EvaluationRequested', '{application}', false, now())
            """);
        Assert.Equal(1L, await EvaluationSql.ScalarAsync(connection,
            $"SELECT count(*) FROM notifications WHERE type = 'EvaluationRequested' AND entity_id = '{application}'"));
    }
}
