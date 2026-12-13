import type { AuditEntry } from '../models';

/**
 * Preview / demo training records: invented trainees, their applications, assignments, responsible-HR appointments and
 * audit log, stored once (normalised, like the database) and read through the preview store, which derives the
 * accepted trainees, the monthly and fields reports and the audit log from them. Nothing here is real: names,
 * universities and majors are made up, and ids are `pv-…`. Staff ids are the sample users of adminPreviewData.ts
 * (pv-user-1 Sara HR, 2 Omar, 3 Lina, 5 Rama: employees; 4 Yousef: HR until two months ago, now Admin; 6 Hiba HR).
 * Dates are relative to `now`, so the data never ages: the current month always has trainings in progress.
 */
export interface PreviewTrainee {
  id: string;
  fullName: string;
  university: string;
  major: string;
  studyYear: string;
}

export type PreviewApplicationStatus = 'Submitted' | 'UnderReview' | 'Accepted' | 'Rejected';

export interface PreviewApplication {
  id: string;
  traineeId: string;
  fieldId: string;
  status: PreviewApplicationStatus;
  submittedAt: string;
  decidedAt: string | null;
  decidedById: string | null;
  availableFrom: string;
  availableTo: string;
  hours: number;
  mandatoryForUniversity: boolean;
}

export type PreviewAssignmentStatus =
  | 'Active'
  | 'Completed'
  | 'EndedEarly'
  | 'Transferred'
  | 'Withdrawn';

export interface PreviewAssignment {
  id: string;
  applicationId: string;
  employeeId: string;
  status: PreviewAssignmentStatus;
  startDate: string;
  endDate: string;
  /** The assignment this one was transferred to; the final assignment of a training has none. */
  transferredToId: string | null;
}

export interface PreviewHrChange {
  applicationId: string;
  sequence: number;
  hrId: string;
  changedById: string;
  changedAt: string;
}

export interface PreviewRecords {
  trainees: PreviewTrainee[];
  applications: PreviewApplication[];
  assignments: PreviewAssignment[];
  hrChanges: PreviewHrChange[];
  /** Oldest first; the store serves it newest first. Staff names and roles are filled in when read. */
  auditLog: AuditEntry[];
}

/** `YYYY-MM-DD` of `day` (capped at the month's last day) in the month `offset` months from `now` (UTC). */
export function previewDate(now: Date, offset: number, day: number): string {
  const first = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + offset, 1));
  const last = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate();
  first.setUTCDate(Math.min(day, last));
  return first.toISOString().slice(0, 10);
}

/** An instant on that day at `hour:minute` UTC, never later than a minute before `now`. */
function previewInstant(now: Date, offset: number, day: number, hour: number, minute = 0): string {
  const at = new Date(`${previewDate(now, offset, day)}T00:00:00Z`);
  at.setUTCHours(hour, minute);
  return new Date(Math.min(at.getTime(), now.getTime() - 60_000)).toISOString();
}

export function previewRecords(now: Date): PreviewRecords {
  const date = (offset: number, day: number) => previewDate(now, offset, day);
  const at = (offset: number, day: number, hour: number, minute = 0) =>
    previewInstant(now, offset, day, hour, minute);

  const trainees: PreviewTrainee[] = [
    {
      id: 'pv-trainee-1',
      fullName: 'Maya Khalil',
      university: 'Northfield University',
      major: 'Computer Science',
      studyYear: '4',
    },
    {
      id: 'pv-trainee-2',
      fullName: 'جود سمير',
      university: 'جامعة الأفق',
      major: 'هندسة الحاسوب',
      studyYear: '3',
    },
    {
      id: 'pv-trainee-3',
      fullName: 'Karim Aziz',
      university: 'Cedar Valley University',
      major: 'Software Engineering',
      studyYear: '4',
    },
    {
      id: 'pv-trainee-4',
      fullName: 'Tala Amer',
      university: 'Northfield University',
      major: 'Graphic Design',
      studyYear: '3',
    },
    {
      id: 'pv-trainee-5',
      fullName: 'Zaid Hamdan',
      university: 'Cedar Valley University',
      major: 'Computer Engineering',
      studyYear: '5',
    },
    {
      id: 'pv-trainee-6',
      fullName: 'ريم عادل',
      university: 'جامعة الأفق',
      major: 'أنظمة المعلومات',
      studyYear: '4',
    },
    {
      id: 'pv-trainee-7',
      fullName: 'Lara Nimer',
      university: 'Northfield University',
      major: 'Data Science',
      studyYear: '2',
    },
    {
      id: 'pv-trainee-8',
      fullName: 'Hadi Saeed',
      university: 'Cedar Valley University',
      major: 'Information Systems',
      studyYear: '3',
    },
    {
      id: 'pv-trainee-9',
      fullName: 'سلمى ياسين',
      university: 'جامعة الأفق',
      major: 'علم الحاسوب',
      studyYear: '3',
    },
  ];

  const application = (
    n: number,
    fieldId: string,
    status: PreviewApplicationStatus,
    submittedAt: string,
    decided: [string, string] | null,
    available: [string, string],
    hours: number,
    mandatoryForUniversity: boolean,
  ): PreviewApplication => ({
    id: `pv-app-${n}`,
    traineeId: `pv-trainee-${n}`,
    fieldId,
    status,
    submittedAt,
    decidedAt: decided?.[0] ?? null,
    decidedById: decided?.[1] ?? null,
    availableFrom: available[0],
    availableTo: available[1],
    hours,
    mandatoryForUniversity,
  });
  const applications: PreviewApplication[] = [
    application(
      1,
      'pv-field-1',
      'Accepted',
      at(-4, 10, 8),
      [at(-3, 2, 10), 'pv-user-1'],
      [date(-2, 1), date(1, 28)],
      240,
      true,
    ),
    application(
      2,
      'pv-field-2',
      'Accepted',
      at(-3, 5, 9),
      [at(-2, 20, 11), 'pv-user-6'],
      [date(-1, 1), date(2, 15)],
      180,
      false,
    ),
    application(
      3,
      'pv-field-3',
      'Accepted',
      at(-6, 12, 7),
      [at(-5, 25, 9), 'pv-user-1'],
      [date(-4, 1), date(-1, 28)],
      200,
      true,
    ),
    application(
      4,
      'pv-field-4',
      'Accepted',
      at(-4, 2, 12),
      [at(-3, 15, 10), 'pv-user-4'],
      [date(-2, 1), date(1, 10)],
      160,
      true,
    ),
    application(
      5,
      'pv-field-1',
      'Accepted',
      at(-5, 8, 10),
      [at(-4, 20, 9), 'pv-user-1'],
      [date(-3, 1), date(0, 28)],
      240,
      false,
    ),
    application(
      6,
      'pv-field-2',
      'Accepted',
      at(-1, 12, 8),
      [at(0, 1, 9), 'pv-user-6'],
      [date(1, 1), date(3, 30)],
      120,
      true,
    ),
    application(
      7,
      'pv-field-1',
      'UnderReview',
      at(-1, 20, 13),
      null,
      [date(1, 1), date(3, 15)],
      200,
      true,
    ),
    application(
      8,
      'pv-field-3',
      'Rejected',
      at(-2, 3, 9),
      [at(-2, 14, 12), 'pv-user-1'],
      [date(-1, 1), date(1, 30)],
      150,
      false,
    ),
    application(
      9,
      'pv-field-2',
      'Submitted',
      at(0, 1, 8),
      null,
      [date(2, 1), date(4, 15)],
      180,
      true,
    ),
  ];

  const assignment = (
    n: number,
    app: number,
    employeeId: string,
    status: PreviewAssignmentStatus,
    startDate: string,
    endDate: string,
    transferredToId: string | null = null,
  ): PreviewAssignment => ({
    id: `pv-asg-${n}`,
    applicationId: `pv-app-${app}`,
    employeeId,
    status,
    startDate,
    endDate,
    transferredToId,
  });
  const assignments: PreviewAssignment[] = [
    assignment(1, 1, 'pv-user-2', 'Active', date(-2, 1), date(1, 28)),
    assignment(2, 2, 'pv-user-5', 'Active', date(-1, 1), date(2, 15)),
    assignment(3, 3, 'pv-user-3', 'Completed', date(-4, 1), date(-1, 28)),
    assignment(4, 4, 'pv-user-2', 'Transferred', date(-2, 1), date(-2, 20), 'pv-asg-5'),
    assignment(5, 4, 'pv-user-5', 'Active', date(-2, 21), date(1, 10)),
    assignment(6, 5, 'pv-user-2', 'EndedEarly', date(-3, 1), date(-1, 10)),
  ];

  // Sara accepted Maya; an Admin (Yousef) later made Hiba responsible. Tala was accepted by Yousef while he was HR.
  const hrChanges: PreviewHrChange[] = [
    {
      applicationId: 'pv-app-1',
      sequence: 1,
      hrId: 'pv-user-6',
      changedById: 'pv-user-4',
      changedAt: at(-1, 5, 10),
    },
  ];

  const staff = (id: string) => ({ actorType: 'Staff' as const, actorId: id });
  const trainee = (n: number) => ({ actorType: 'Trainee' as const, actorId: `pv-trainee-${n}` });
  const system = { actorType: 'System' as const, actorId: null };
  const entry = (
    occurredAt: string,
    actor: { actorType: AuditEntry['actorType']; actorId: string | null },
    operation: AuditEntry['operation'],
    table: AuditEntry['table'],
    entityId: string | null,
    event?: string,
    params?: Record<string, string | string[]>,
  ): AuditEntry => ({
    occurredAt,
    ...actor,
    actorKnown: actor.actorId !== null,
    actorName: null,
    actorCurrentRole: null,
    operation,
    table,
    entityId,
    ...(event ? { description: { event, ...(params ? { params } : {}) } } : {}),
  });
  const ADMIN = 'demo-admin';
  const auditLog: AuditEntry[] = [
    entry(at(-6, 1, 9), staff(ADMIN), 'INSERT', 'fields', 'pv-field-1', 'field.createdActive'),
    entry(at(-6, 1, 9, 5), staff(ADMIN), 'INSERT', 'fields', 'pv-field-2', 'field.createdActive'),
    entry(at(-6, 1, 9, 10), staff(ADMIN), 'INSERT', 'fields', 'pv-field-3', 'field.createdActive'),
    entry(at(-6, 1, 9, 15), staff(ADMIN), 'INSERT', 'fields', 'pv-field-4', 'field.createdActive'),
    entry(at(-6, 2, 10), staff(ADMIN), 'INSERT', 'fields', 'pv-field-5', 'field.createdInactive'),
    entry(
      at(-6, 3, 11),
      staff(ADMIN),
      'UPDATE',
      'notification_settings',
      'pv-settings',
      'intervals.changed',
      { changes: ['intervals.trainingEnding'] },
    ),
    entry(
      at(-6, 12, 7),
      trainee(3),
      'INSERT',
      'training_applications',
      'pv-app-3',
      'application.createdWithStatus',
      { status: 'Submitted' },
    ),
    entry(
      at(-6, 12, 7, 1),
      system,
      'INSERT',
      'notifications',
      'pv-ntf-1',
      'notification.createdApplicationSubmitted',
    ),
    entry(
      at(-5, 2, 9),
      staff(ADMIN),
      'UPDATE',
      'evaluation_criteria',
      'pv-crit-4',
      'criterion.changed',
      { changes: ['criterion.nameEn'] },
    ),
    entry(
      at(-5, 8, 10),
      trainee(5),
      'INSERT',
      'training_applications',
      'pv-app-5',
      'application.createdWithStatus',
      { status: 'Submitted' },
    ),
    entry(
      at(-5, 25, 9),
      staff('pv-user-1'),
      'UPDATE',
      'training_applications',
      'pv-app-3',
      'application.accepted',
    ),
    entry(
      at(-5, 28, 10),
      staff('pv-user-1'),
      'INSERT',
      'assignments',
      'pv-asg-3',
      'assignment.createdDirect',
    ),
    entry(
      at(-4, 1, 9),
      staff(ADMIN),
      'UPDATE',
      'employees',
      'pv-user-3',
      'employee.departmentChanged',
    ),
    entry(
      at(-4, 2, 12),
      trainee(4),
      'INSERT',
      'training_applications',
      'pv-app-4',
      'application.createdWithStatus',
      { status: 'Submitted' },
    ),
    entry(
      at(-4, 10, 8),
      trainee(1),
      'INSERT',
      'training_applications',
      'pv-app-1',
      'application.createdWithStatus',
      { status: 'Submitted' },
    ),
    entry(
      at(-4, 20, 9),
      staff('pv-user-1'),
      'UPDATE',
      'training_applications',
      'pv-app-5',
      'application.accepted',
    ),
    entry(
      at(-4, 25, 10),
      staff('pv-user-1'),
      'INSERT',
      'assignments',
      'pv-asg-6',
      'assignment.createdDirect',
    ),
    entry(
      at(-3, 2, 10),
      staff('pv-user-1'),
      'UPDATE',
      'training_applications',
      'pv-app-1',
      'application.accepted',
    ),
    entry(
      at(-3, 5, 9),
      trainee(2),
      'INSERT',
      'training_applications',
      'pv-app-2',
      'application.createdWithStatus',
      { status: 'Submitted' },
    ),
    entry(
      at(-3, 10, 11),
      staff('pv-user-1'),
      'UPDATE',
      'mentor_requests',
      'pv-mreq-1',
      'mentorRequest.approved',
    ),
    entry(
      at(-3, 10, 11, 1),
      staff('pv-user-1'),
      'INSERT',
      'assignments',
      'pv-asg-1',
      'assignment.createdFromRequest',
    ),
    entry(
      at(-3, 15, 10),
      staff('pv-user-4'),
      'UPDATE',
      'training_applications',
      'pv-app-4',
      'application.accepted',
    ),
    entry(
      at(-3, 20, 9),
      staff('pv-user-4'),
      'INSERT',
      'assignments',
      'pv-asg-4',
      'assignment.createdDirect',
    ),
    entry(at(-2, 3, 9), staff(ADMIN), 'UPDATE', 'employees', 'pv-user-4', 'employee.roleChanged', {
      fromRole: 'HR',
      toRole: 'Admin',
    }),
    entry(
      at(-2, 3, 9, 30),
      trainee(8),
      'INSERT',
      'training_applications',
      'pv-app-8',
      'application.createdWithStatus',
      { status: 'Submitted' },
    ),
    entry(
      at(-2, 14, 12),
      staff('pv-user-1'),
      'UPDATE',
      'training_applications',
      'pv-app-8',
      'application.rejected',
    ),
    entry(
      at(-2, 20, 11),
      staff('pv-user-6'),
      'UPDATE',
      'training_applications',
      'pv-app-2',
      'application.accepted',
    ),
    entry(
      at(-2, 20, 15),
      staff('pv-user-6'),
      'UPDATE',
      'assignments',
      'pv-asg-4',
      'assignment.statusChanged',
      { fromAssignmentStatus: 'Active', toAssignmentStatus: 'Transferred' },
    ),
    entry(
      at(-2, 20, 15, 1),
      staff('pv-user-6'),
      'INSERT',
      'assignments',
      'pv-asg-5',
      'assignment.createdDirect',
    ),
    entry(at(-2, 20, 15, 2), staff('pv-user-6'), 'INSERT', 'assignment_transfers', 'pv-trf-1'),
    entry(
      at(-2, 25, 10),
      staff('pv-user-6'),
      'INSERT',
      'assignments',
      'pv-asg-2',
      'assignment.createdDirect',
    ),
    entry(at(-1, 5, 10), staff('pv-user-4'), 'INSERT', 'responsible_hr_changes', 'pv-hrc-1'),
    entry(
      at(-1, 10, 16),
      staff('pv-user-2'),
      'UPDATE',
      'assignments',
      'pv-asg-6',
      'assignment.statusChanged',
      { fromAssignmentStatus: 'Active', toAssignmentStatus: 'EndedEarly' },
    ),
    entry(
      at(-1, 12, 8),
      trainee(6),
      'INSERT',
      'training_applications',
      'pv-app-6',
      'application.createdWithStatus',
      { status: 'Submitted' },
    ),
    entry(
      at(-1, 20, 13),
      trainee(7),
      'INSERT',
      'training_applications',
      'pv-app-7',
      'application.createdWithStatus',
      { status: 'Submitted' },
    ),
    entry(
      at(-1, 22, 9),
      staff('pv-user-1'),
      'UPDATE',
      'training_applications',
      'pv-app-7',
      'application.underReview',
    ),
    entry(
      at(-1, 28, 17),
      staff('pv-user-3'),
      'UPDATE',
      'assignments',
      'pv-asg-3',
      'assignment.statusChanged',
      { fromAssignmentStatus: 'Active', toAssignmentStatus: 'Completed' },
    ),
    entry(
      at(0, 1, 8),
      trainee(9),
      'INSERT',
      'training_applications',
      'pv-app-9',
      'application.createdWithStatus',
      { status: 'Submitted' },
    ),
    entry(
      at(0, 1, 9),
      staff('pv-user-6'),
      'UPDATE',
      'training_applications',
      'pv-app-6',
      'application.accepted',
    ),
    entry(
      at(0, 1, 9, 30),
      staff('pv-user-1'),
      'INSERT',
      'user_sessions',
      null,
      'session.startedStaff',
    ),
  ];

  return { trainees, applications, assignments, hrChanges, auditLog };
}
