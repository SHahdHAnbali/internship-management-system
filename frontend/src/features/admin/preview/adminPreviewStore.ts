import { API_BASE_URL, type MockResponse } from '../../../lib/api';
import {
  STAFF_ROLES,
  type AcceptedTrainee,
  type AuditEntry,
  type AuditPage,
  type UserRole,
} from '../models';
import { adminPreviewSeed } from './adminPreviewData';
import { DEMO_ADMIN } from './demoSession';

const LATENCY_MS = 300;
/** Smaller than the API's 50, so the sample log shows Load More. */
const AUDIT_PAGE_SIZE = 10;

/**
 * In-memory stand-in for the Admin API, used only in Admin Preview Mode and the Interactive Admin Demo. Mirrors the real
 * API's validation and status codes (400 invalid, 404 unknown id, 409 duplicate field name). A page reload restores the
 * sample data. The accepted trainees, the reports and the audit log are derived from the same sample records
 * (adminPreviewRecords.ts) the way the API derives them from the database, and every change made here is added to the
 * audit log as the signed-in demo Admin.
 */
export class AdminPreviewStore {
  private readonly prefix = `${API_BASE_URL}/admin/`;
  private data = adminPreviewSeed();

  reset(): void {
    this.data = adminPreviewSeed();
  }

  /** Returns a mock response for an Admin API request, or null when the request is not an Admin API call. */
  handle(method: string, url: string, body: unknown): Promise<MockResponse> | null {
    const path = url.split('?')[0];
    if (!path.startsWith(this.prefix)) return null;

    const [resource, id, sub] = path.slice(this.prefix.length).split('/');
    const input = (body ?? {}) as Record<string, unknown>;
    const route = `${method} ${resource}${id ? '/:id' : ''}${sub ? `/${sub}` : ''}`;

    switch (route) {
      case 'GET fields':
        return this.ok([...this.data.fields].sort((a, b) => a.name.localeCompare(b.name)));
      case 'POST fields':
        return this.saveField(null, input);
      case 'PUT fields/:id':
        return this.saveField(id, input);
      case 'GET evaluation-criteria':
        return this.ok(
          [...this.data.criteria].sort(
            (a, b) => a.sortOrder - b.sortOrder || a.nameAr.localeCompare(b.nameAr),
          ),
        );
      case 'POST evaluation-criteria':
        return this.saveCriterion(null, input);
      case 'PUT evaluation-criteria/:id':
        return this.saveCriterion(id, input);
      case 'GET users':
        return this.ok([...this.data.users].sort((a, b) => a.fullName.localeCompare(b.fullName)));
      case 'PUT users/:id/role':
        return this.changeRole(id, input['role']);
      case 'PUT users/:id/department':
        return this.changeDepartment(id, input['department']);
      case 'GET accepted-trainees':
        return this.ok(this.acceptedTrainees());
      case 'PUT accepted-trainees/:id/responsible-hr':
        return this.appointResponsibleHr(id, input['hrId']);
      case 'GET audit-logs':
        return this.auditPage(url);
      case 'GET reports/:id':
        if (id === 'fields') return this.fieldsReport(url);
        return id === 'monthly' ? this.monthlyReport(url) : this.error(404);
      case 'GET reports/:id/filters':
        if (id === 'fields') return this.ok({ employees: this.finalMentors() });
        return id === 'monthly' ? this.monthlyFilters() : this.error(404);
      case 'GET settings/:id':
        return id === 'notifications' ? this.ok(this.data.settings) : this.error(404);
      case 'PUT settings/:id':
        return id === 'notifications' ? this.saveSettings(input) : this.error(404);
      case 'GET certificate-template':
        return this.ok(this.data.certificateTemplate);
      case 'PUT certificate-template':
        return this.saveCertificateTemplate(input);
      case 'PUT certificate-template/:id':
      case 'DELETE certificate-template/:id':
        return this.setCertificateImage(id, method === 'PUT' ? body : null);
      default:
        return this.error(404);
    }
  }

  private saveField(id: string | null, body: Record<string, unknown>) {
    const name = typeof body['name'] === 'string' ? body['name'].trim() : '';
    const description =
      typeof body['description'] === 'string' ? body['description'].trim() || null : null;
    if (!name || name.length > 100 || (description?.length ?? 0) > 1000) return this.error(400);

    const existing = id ? this.data.fields.find((f) => f.id === id) : undefined;
    if (id && !existing) return this.error(404);
    if (this.data.fields.some((f) => f.id !== id && f.name.toLowerCase() === name.toLowerCase()))
      return this.error(409);

    if (existing) {
      const isActive = body['isActive'] !== false;
      const edited = existing.name !== name || existing.description !== description;
      const toggled = existing.isActive !== isActive;
      Object.assign(existing, { name, description, isActive });
      if (edited || toggled) {
        // As the API's descriptions: a status change is named; a text-only edit is "a field was updated".
        const status = isActive ? 'Activated' : 'Deactivated';
        const event = !toggled
          ? undefined
          : edited
            ? `field.updated${status}`
            : `field.${status.toLowerCase()}`;
        this.audit('UPDATE', 'fields', existing.id, event);
      }
      return this.ok(existing);
    }

    const field = { id: `pv-field-${crypto.randomUUID()}`, name, description, isActive: true };
    this.data.fields.push(field);
    this.audit('INSERT', 'fields', field.id, 'field.createdActive');
    return this.ok(field, 201);
  }

  private saveCriterion(id: string | null, body: Record<string, unknown>) {
    const text = (key: string) => (typeof body[key] === 'string' ? body[key].trim() : '');
    const nameAr = text('nameAr');
    const nameEn = text('nameEn');
    // As the API: the order is assigned (the highest + 1) and never changes; a request that sets one is refused.
    const setsOrder = Object.keys(body).some((key) => key.toLowerCase() === 'sortorder');
    if (setsOrder || !nameAr || !nameEn || nameAr.length > 200 || nameEn.length > 200)
      return this.error(400);

    if (id) {
      const existing = this.data.criteria.find((c) => c.id === id);
      if (!existing) return this.error(404);
      const isActive = body['isActive'] === true;
      const changes = [
        ...(existing.nameAr !== nameAr ? ['criterion.nameAr'] : []),
        ...(existing.nameEn !== nameEn ? ['criterion.nameEn'] : []),
        ...(existing.isActive !== isActive ? ['criterion.active'] : []),
      ];
      Object.assign(existing, { nameAr, nameEn, isActive });
      if (changes.length)
        this.audit('UPDATE', 'evaluation_criteria', id, 'criterion.changed', { changes });
      return this.ok(existing);
    }

    const criterion = {
      id: `pv-crit-${crypto.randomUUID()}`,
      nameAr,
      nameEn,
      sortOrder: Math.max(0, ...this.data.criteria.map((c) => c.sortOrder)) + 1,
      isActive: true,
    };
    this.data.criteria.push(criterion);
    this.audit('INSERT', 'evaluation_criteria', criterion.id);
    return this.ok(criterion, 201);
  }

  private changeRole(id: string, role: unknown) {
    const user = this.data.users.find((u) => u.id === id);
    if (!user) return this.error(404);
    if (!STAFF_ROLES.includes(role as UserRole)) return this.error(400);
    if (user.role !== role) {
      this.audit('UPDATE', 'employees', id, 'employee.roleChanged', {
        fromRole: user.role,
        toRole: role as string,
      });
    }
    user.role = role as UserRole;
    return this.ok(user);
  }

  private changeDepartment(id: string, department: unknown) {
    const user = this.data.users.find((u) => u.id === id);
    if (!user) return this.error(404);
    if (department !== null && typeof department !== 'string') return this.error(400);
    const value = typeof department === 'string' ? department.trim() : '';
    if (value.length > 200) return this.error(400);
    const next = value === '' ? null : value;
    if (user.department !== next)
      this.audit('UPDATE', 'employees', id, 'employee.departmentChanged');
    user.department = next;
    return this.ok(user);
  }

  private saveSettings(body: Record<string, unknown>) {
    const keys = [
      'trainingEndingNoticeDays',
      'lateEvaluationReminderDays',
      'pendingRequestAlertDays',
    ] as const;
    const values = keys.map((key) => Number(body[key]));
    if (values.some((v) => !Number.isInteger(v) || v < 1 || v > 365)) return this.error(400);
    const [trainingEndingNoticeDays, lateEvaluationReminderDays, pendingRequestAlertDays] = values;
    const codes = ['trainingEnding', 'lateEvaluation', 'pendingRequest'];
    const changes = keys
      .map((key, i) => (this.data.settings[key] !== values[i] ? `intervals.${codes[i]}` : ''))
      .filter(Boolean);
    if (changes.length)
      this.audit('UPDATE', 'notification_settings', 'pv-settings', 'intervals.changed', {
        changes,
      });
    this.data.settings = {
      trainingEndingNoticeDays,
      lateEvaluationReminderDays,
      pendingRequestAlertDays,
    };
    return this.ok(this.data.settings);
  }

  private saveCertificateTemplate(body: Record<string, unknown>) {
    const template = this.data.certificateTemplate;
    if (typeof body['settings'] !== 'object' || body['settings'] === null) return this.error(400);
    if ((body['version'] ?? null) !== template.version) return this.error(409);
    // Staged image changes travel with the settings (null removes an image), as with the API. C8: the logo only.
    const images = (body['images'] ?? {}) as Record<string, { contentType: string } | null>;
    if (Object.keys(images).some((kind) => kind !== 'logo')) return this.error(400);
    if ('logo' in images) {
      const event = images['logo']
        ? template.logo
          ? 'logoReplaced'
          : 'logoUploaded'
        : 'logoRemoved';
      this.audit('UPDATE', 'certificate_templates', 'pv-certificate', `certificate.${event}`);
      template.logo = images['logo'] ? { contentType: images['logo'].contentType } : null;
    }
    this.audit('UPDATE', 'certificate_templates', 'pv-certificate', 'certificate.settingsChanged');
    Object.assign(template, {
      settings: structuredClone(body['settings']),
      isDefault: false,
      version: String(Number(template.version ?? 0) + 1),
      updatedAt: new Date().toISOString(),
    });
    return this.ok(template);
  }

  private setCertificateImage(kind: string, file: unknown) {
    if (kind !== 'logo') return this.error(404); // C8: no generic signature image
    const template = this.data.certificateTemplate;
    const event =
      file instanceof Blob ? (template.logo ? 'logoReplaced' : 'logoUploaded') : 'logoRemoved';
    this.audit('UPDATE', 'certificate_templates', 'pv-certificate', `certificate.${event}`);
    template.logo = file instanceof Blob ? { contentType: file.type } : null;
    template.version = String(Number(template.version ?? 0) + 1);
    template.isDefault = false;
    return this.ok(template);
  }

  /** The applications HR accepted, newest decision first, as `GET /api/admin/accepted-trainees` returns them. */
  private acceptedTrainees(): AcceptedTrainee[] {
    const { applications, assignments, hrChanges } = this.data;
    return applications
      .filter((a) => a.status === 'Accepted')
      .sort((a, b) => (b.decidedAt ?? '').localeCompare(a.decidedAt ?? ''))
      .map((a) => {
        const trainee = this.trainee(a.traineeId);
        const changes = hrChanges
          .filter((c) => c.applicationId === a.id)
          .sort((x, y) => x.sequence - y.sequence);
        const currentId = changes.at(-1)?.hrId ?? a.decidedById!;
        return {
          applicationId: a.id,
          trainee: {
            fullName: trainee?.fullName ?? null,
            university: trainee?.university ?? null,
            major: trainee?.major ?? null,
            studyYear: trainee?.studyYear ?? null,
          },
          fieldName: this.fieldName(a.fieldId),
          availableFrom: a.availableFrom,
          availableTo: a.availableTo,
          hours: a.hours,
          mandatoryForUniversity: a.mandatoryForUniversity,
          acceptedAt: a.decidedAt,
          assignments: assignments
            .filter((s) => s.applicationId === a.id)
            .sort((x, y) => x.startDate.localeCompare(y.startDate))
            .map((s) => ({
              employeeName: this.staff(s.employeeId).fullName,
              status: s.status,
              startDate: s.startDate,
              endDate: s.endDate,
            })),
          responsibleHr: {
            acceptedBy: this.staff(a.decidedById!),
            current: { ...this.staff(currentId), isHr: this.roleOf(currentId) === 'HR' },
            changes: changes.map((c) => ({
              sequence: c.sequence,
              hr: this.staff(c.hrId),
              changedBy: this.staff(c.changedById).fullName,
              changedAt: c.changedAt,
            })),
          },
        };
      });
  }

  /** AD-64 as the API: only for an accepted application, only a user who holds the HR role now; the same one: no-op. */
  private appointResponsibleHr(applicationId: string, hrId: unknown) {
    const application = this.data.applications.find((a) => a.id === applicationId);
    if (!application) return this.error(404);
    if (application.status !== 'Accepted' || typeof hrId !== 'string') return this.error(400);
    if (this.roleOf(hrId) !== 'HR') return this.error(400);
    const changes = this.data.hrChanges.filter((c) => c.applicationId === applicationId);
    const currentId = changes.at(-1)?.hrId ?? application.decidedById;
    if (currentId !== hrId) {
      const changedAt = new Date().toISOString();
      this.data.hrChanges.push({
        applicationId,
        sequence: changes.length + 1,
        hrId,
        changedById: DEMO_ADMIN.id,
        changedAt,
      });
      this.audit('INSERT', 'responsible_hr_changes', `pv-hrc-${crypto.randomUUID()}`);
    }
    return this.ok(this.acceptedTrainees().find((a) => a.applicationId === applicationId));
  }

  /** The audit log newest first, filtered like the API (`from` included, `to` excluded), a page at a time. */
  private auditPage(url: string) {
    const query = new URLSearchParams(url.split('?')[1] ?? '');
    const value = (key: string) => query.get(key) ?? '';
    const from = value('from');
    const to = value('to');
    const offset = Number(value('cursor') || 0);
    if (!Number.isInteger(offset) || offset < 0) return this.error(400);
    // Newest first; entries of the same instant in reverse order of recording (like the log's own sequence).
    const matching = [...this.data.auditLog]
      .reverse()
      .filter(
        (e) =>
          (!value('operation') || e.operation === value('operation')) &&
          (!value('table') || e.table === value('table')) &&
          (!value('actorType') || e.actorType === value('actorType')) &&
          (!value('actorId') || e.actorId === value('actorId')) &&
          (!from || Date.parse(e.occurredAt) >= Date.parse(from)) &&
          (!to || Date.parse(e.occurredAt) < Date.parse(to)),
      )
      .sort((a, b) => b.occurredAt.localeCompare(a.occurredAt));
    const entries = matching.slice(offset, offset + AUDIT_PAGE_SIZE).map((e) => this.withActor(e));
    const hasMore = matching.length > offset + AUDIT_PAGE_SIZE;
    const page: AuditPage = {
      hasMore,
      nextCursor: hasMore ? String(offset + AUDIT_PAGE_SIZE) : null,
      entries,
    };
    return this.ok(page);
  }

  /** The actor's name and current role, looked up when read (as the API does). */
  private withActor(entry: AuditEntry): AuditEntry {
    if (entry.actorType === 'Staff' && entry.actorId) {
      const known =
        entry.actorId === DEMO_ADMIN.id || this.data.users.some((u) => u.id === entry.actorId);
      const role = this.roleOf(entry.actorId);
      return {
        ...entry,
        actorKnown: known,
        actorName: known ? this.staff(entry.actorId).fullName : null,
        actorCurrentRole: role === 'Admin' || role === 'HR' || role === 'Employee' ? role : null,
      };
    }
    if (entry.actorType === 'Trainee' && entry.actorId) {
      const trainee = this.trainee(entry.actorId);
      return { ...entry, actorKnown: !!trainee, actorName: trainee?.fullName ?? null };
    }
    return entry;
  }

  /** Every assignment that overlaps the month (`month=YYYY-MM`, 400 otherwise), by field and employee, as the API. */
  private monthlyReport(url: string) {
    const query = new URLSearchParams(url.split('?')[1] ?? '');
    const month = query.get('month') ?? '';
    const match = /^([1-9]\d{3})-(0[1-9]|1[0-2])$/.exec(month);
    if (!match) return this.error(400);
    const lastDay = new Date(Date.UTC(Number(match[1]), Number(match[2]), 0)).getUTCDate();
    const monthStart = `${month}-01`;
    const monthEnd = `${month}-${lastDay}`;
    const fieldId = query.get('fieldId') ?? '';
    const employeeId = query.get('employeeId') ?? '';
    const rows = this.data.assignments
      .filter((s) => s.startDate <= monthEnd && s.endDate >= monthStart)
      .map((s) => {
        const application = this.application(s.applicationId)!;
        return {
          assignmentId: s.id,
          traineeName: this.trainee(application.traineeId)?.fullName ?? null,
          employee: this.staff(s.employeeId),
          field: { id: application.fieldId, name: this.fieldName(application.fieldId) },
          startDate: s.startDate,
          endDate: s.endDate,
        };
      })
      .filter(
        (r) =>
          (!fieldId || r.field.id === fieldId) && (!employeeId || r.employee.id === employeeId),
      )
      .sort(
        (a, b) =>
          a.startDate.localeCompare(b.startDate) ||
          (a.traineeName ?? '').localeCompare(b.traineeName ?? ''),
      );
    return this.ok({ month, monthStart, monthEnd, rows });
  }

  /** The fields and employees that appear in recorded assignments, so every choice can match. */
  private monthlyFilters() {
    const fieldIds = new Set(
      this.data.assignments.map((s) => this.application(s.applicationId)!.fieldId),
    );
    const employeeIds = new Set(this.data.assignments.map((s) => s.employeeId));
    return this.ok({
      fields: this.data.fields
        .filter((f) => fieldIds.has(f.id))
        .map((f) => ({ id: f.id, name: f.name }))
        .sort((a, b) => a.name.localeCompare(b.name)),
      employees: [...employeeIds].map((id) => this.staff(id)).sort(byName),
    });
  }

  /**
   * Applications, accepted and completed per field, as the API: `month` = submitted in that month, `employeeId` = the
   * mentor of the final assignment (the one not transferred on), `fieldId` = that field's row only.
   */
  private fieldsReport(url: string) {
    const query = new URLSearchParams(url.split('?')[1] ?? '');
    const fieldId = query.get('fieldId') ?? '';
    const month = query.get('month') ?? '';
    const employeeId = query.get('employeeId') ?? '';
    if (month && !/^[1-9]\d{3}-(0[1-9]|1[0-2])$/.test(month)) return this.error(400);
    const periods = this.data.applications
      .map((a) => ({ application: a, final: this.finalAssignment(a.id) }))
      .filter(
        ({ application, final }) =>
          (!month || application.submittedAt.slice(0, 7) === month) &&
          (!employeeId || final?.employeeId === employeeId),
      );
    const rows = [...this.data.fields]
      .filter((f) => !fieldId || f.id === fieldId)
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((f) => {
        const inField = periods.filter((p) => p.application.fieldId === f.id);
        return {
          field: { id: f.id, name: f.name },
          applications: inField.length,
          accepted: inField.filter((p) => p.application.status === 'Accepted').length,
          completed: inField.filter(
            (p) => p.final?.status === 'Completed' || p.final?.status === 'EndedEarly',
          ).length,
        };
      });
    return this.ok({ rows });
  }

  /** The mentors of final assignments (the fields report's employee filter). */
  private finalMentors() {
    const ids = new Set(
      this.data.assignments.filter((s) => !s.transferredToId).map((s) => s.employeeId),
    );
    return [...ids].map((id) => this.staff(id)).sort(byName);
  }

  private finalAssignment(applicationId: string) {
    return this.data.assignments.find(
      (s) => s.applicationId === applicationId && !s.transferredToId,
    );
  }

  private application(id: string) {
    return this.data.applications.find((a) => a.id === id);
  }

  private trainee(id: string) {
    return this.data.trainees.find((t) => t.id === id);
  }

  private fieldName(id: string): string {
    return this.data.fields.find((f) => f.id === id)?.name ?? '';
  }

  /** A staff reference by id: a sample user, or the demo Admin. */
  private staff(id: string): { id: string; fullName: string } {
    if (id === DEMO_ADMIN.id) return { id, fullName: DEMO_ADMIN.name ?? '' };
    return { id, fullName: this.data.users.find((u) => u.id === id)?.fullName ?? '' };
  }

  private roleOf(id: string): UserRole | null {
    if (id === DEMO_ADMIN.id) return 'Admin';
    return this.data.users.find((u) => u.id === id)?.role ?? null;
  }

  /** Records a change made in the preview, as the database trigger would, by the signed-in demo Admin. */
  private audit(
    operation: AuditEntry['operation'],
    table: AuditEntry['table'],
    entityId: string,
    event?: string,
    params?: Record<string, string | string[]>,
  ): void {
    this.data.auditLog.push({
      occurredAt: new Date().toISOString(),
      actorType: 'Staff',
      actorId: DEMO_ADMIN.id,
      actorKnown: true,
      actorName: null,
      actorCurrentRole: null,
      operation,
      table,
      entityId,
      ...(event ? { description: { event, ...(params ? { params } : {}) } } : {}),
    });
  }

  private ok(body: unknown, status = 200): Promise<MockResponse> {
    return delay({ status, body: structuredClone(body) });
  }

  private error(status: number): Promise<MockResponse> {
    return delay({ status, body: { status, title: 'Preview mock error' } });
  }
}

function delay(response: MockResponse): Promise<MockResponse> {
  return new Promise((resolve) => setTimeout(() => resolve(response), LATENCY_MS));
}

function byName(a: { fullName: string }, b: { fullName: string }): number {
  return a.fullName.localeCompare(b.fullName);
}
