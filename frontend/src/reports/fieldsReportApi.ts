import { apiRequest } from '../lib/api';
import type { ReportArea } from './monthlyReportApi';

export interface FieldsReportRow {
  field: { id: string; name: string };
  /** Every application in the field, whatever its status (a trainee with two applications counts twice). */
  applications: number;
  /** Applications whose status is Accepted. */
  accepted: number;
  /** Training periods (one per application) whose final assignment is Completed or EndedEarly (NEW-39). */
  completed: number;
}

export interface FieldsReport {
  rows: FieldsReportRow[];
}

export interface FieldsReportFilters {
  /** The mentors of final assignments: every choice can match. */
  employees: { id: string; fullName: string }[];
}

/** Every filter is optional; an empty value means all. */
export interface FieldsReportQuery {
  fieldId?: string;
  /** `YYYY-MM`: applications submitted in that month in Asia/Hebron (NEW-12). */
  month?: string;
  /** The mentor of the final assignment (NEW-12). */
  employeeId?: string;
}

/** `/api/hr/reports/fields` or `/api/admin/reports/fields`: the same read-only report. */
export const fieldsReportApi = {
  report: (area: ReportArea, { fieldId, month, employeeId }: FieldsReportQuery = {}) => {
    const query = new URLSearchParams();
    if (fieldId) query.set('fieldId', fieldId);
    if (month) query.set('month', month);
    if (employeeId) query.set('employeeId', employeeId);
    const search = query.toString();
    return apiRequest<FieldsReport>('GET', `/${area}/reports/fields${search ? `?${search}` : ''}`);
  },
  filters: (area: ReportArea) =>
    apiRequest<FieldsReportFilters>('GET', `/${area}/reports/fields/filters`),
};
