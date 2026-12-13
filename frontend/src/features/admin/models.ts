import type { UserRole } from '../../auth/models';

export type { UserRole };

/** Mirrors the API contracts in Ims.Application/Admin. */
export interface Field {
  id: string;
  name: string;
  description: string | null;
  isActive: boolean;
}

export interface CreateFieldRequest {
  name: string;
  description: string | null;
}

export interface UpdateFieldRequest extends CreateFieldRequest {
  isActive: boolean;
}

/** AD-66: Arabic and English names, display order and active flag; no weights. */
export interface EvaluationCriterion {
  id: string;
  nameAr: string;
  nameEn: string;
  sortOrder: number;
  isActive: boolean;
}

/** A new criterion is active; its order is assigned by the API and never sent (AD-68 G7). */
export type CreateEvaluationCriterionRequest = Pick<EvaluationCriterion, 'nameAr' | 'nameEn'>;
export type UpdateEvaluationCriterionRequest = Pick<
  EvaluationCriterion,
  'nameAr' | 'nameEn' | 'isActive'
>;

/** Staff hold Employee, HR or Admin (PDF §8). */
export const STAFF_ROLES: readonly UserRole[] = ['Employee', 'HR', 'Admin'];

export interface User {
  id: string;
  fullName: string;
  email: string;
  department: string | null;
  role: UserRole;
}

/** A staff member named in a record. */
export interface StaffRef {
  id: string;
  fullName: string;
}

/**
 * The responsible HR of an accepted application (AD-64): the HR member who accepted it, the current one (an Admin's
 * latest appointment, else the accepting HR) and whether they hold the HR role now, and every appointment, oldest first.
 */
export interface ResponsibleHr {
  acceptedBy: StaffRef;
  current: StaffRef & { isHr: boolean };
  changes: { sequence: number; hr: StaffRef; changedBy: string; changedAt: string }[];
}

/**
 * An accepted application (PDF §2: the Admin sees the accepted trainees), with its recorded assignments and its
 * responsible HR.
 */
export interface AcceptedTrainee {
  applicationId: string;
  trainee: {
    fullName: string | null;
    university: string | null;
    major: string | null;
    studyYear: string | null;
  };
  fieldName: string;
  availableFrom: string;
  availableTo: string;
  hours: number;
  mandatoryForUniversity: boolean;
  acceptedAt: string | null;
  assignments: {
    employeeName: string;
    status: 'Active' | 'Completed' | 'EndedEarly' | 'Transferred' | 'Withdrawn';
    startDate: string;
    endDate: string;
  }[];
  responsibleHr: ResponsibleHr;
}

/** PDF §7: the 7 / 3 / 5-day intervals the Admin can change. */
export interface NotificationSettings {
  trainingEndingNoticeDays: number;
  lateEvaluationReminderDays: number;
  pendingRequestAlertDays: number;
}

/** The tables the audit log records (every table with the audit trigger). */
export const AUDITED_TABLES = [
  'application_attachments',
  'assignment_extensions',
  'assignment_transfers',
  'assignments',
  'certificate_templates',
  'contact_logs',
  'employees',
  'evaluation_criteria',
  'fields',
  'mentor_requests',
  'notification_settings',
  'notifications',
  'pending_reminders',
  'progress_notes',
  'responsible_hr_changes',
  'roles',
  'trainee_sign_in_codes',
  'trainees',
  'training_applications',
  'training_ending_notices',
  'transfer_decisions',
  'user_sessions',
  'weekly_summary_deliveries',
] as const;
export type AuditedTable = (typeof AUDITED_TABLES)[number];

export const AUDIT_OPERATIONS = ['INSERT', 'UPDATE'] as const;
export const AUDIT_ACTOR_TYPES = ['Staff', 'Trainee', 'Anonymous', 'System', 'Database'] as const;

/**
 * One audit log entry as the viewer receives it (AD-51): safe metadata only, never the stored values, plus who acted by
 * name. `entityId` is null for the sign-in tables (session and sign-in code ids are not shown). The audit log's own
 * sequential number is never sent (owner decision of 2026-11-22, option A).
 */
export interface AuditEntry {
  occurredAt: string;
  actorType: (typeof AUDIT_ACTOR_TYPES)[number];
  actorId: string | null;
  /** Staff and Trainee actors: whether the account was found. */
  actorKnown: boolean;
  /** The account's name (null when unknown, or a trainee who has not entered one). */
  actorName: string | null;
  /** Staff actors: their role now (roles are not kept historically). */
  actorCurrentRole: 'Admin' | 'HR' | 'Employee' | null;
  operation: (typeof AUDIT_OPERATIONS)[number];
  table: AuditedTable;
  entityId: string | null;
  /** What happened, as an event code and safe parameters (roles, statuses, property codes) to translate. */
  description?: { event: string; params?: Record<string, string | string[]> };
}

export interface AuditPage {
  hasMore: boolean;
  /** Opaque Load More cursor for the next (older) page with the same filters; null on the last page. */
  nextCursor: string | null;
  entries: AuditEntry[];
}

/** Viewer filters; '' = any. `from` / `to` are instants (ISO 8601), the end excluded. */
export interface AuditFilters {
  operation: string;
  table: string;
  actorType: string;
  actorId: string;
  from: string;
  to: string;
}
