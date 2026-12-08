import { apiRequest } from '../lib/api';

/** The AD-66 verbal grades: the only form of an average the API ever returns (AD-68 G8). */
export type VerbalGrade = 'Excellent' | 'VeryGood' | 'Good' | 'Pass' | 'Poor';

export interface MentorProfile {
  employee: { id: string; fullName: string };
  /** Distinct trainees across the employee's assignments, every stored status (PDF «عدد من درّبهم»). */
  trainees: number;
  /** Assignment records of the employee, every stored status. */
  assignments: number;
  /**
   * The average of the Submitted final evaluations credited to them as final mentor that the viewer may see (NEW-03,
   * AD-68 G4), as a verbal grade; null: no such graded evaluation.
   */
  grade: VerbalGrade | null;
}

/** The same figures for the trainings that began in one year (NEW-13). */
export interface MentorYear {
  year: number;
  trainees: number;
  assignments: number;
  grade: VerbalGrade | null;
}

/** The filter choices: the years (newest first) and fields where the employee (or anyone, for HR's list) has trained. */
export interface MentorProfileOptions {
  years: number[];
  fields: { id: string; name: string }[];
}

export interface MentorProfileDetail extends MentorProfile {
  /** Newest year first; only years with trainings. */
  years: MentorYear[];
  options: MentorProfileOptions;
}

/** `year`: `YYYY` (absent: all years); `fieldId`: the application's field. */
export interface MentorProfileFilters {
  year?: string;
  fieldId?: string;
}

function query(values: Record<string, string | undefined>) {
  const search = new URLSearchParams(
    Object.entries(values).filter((e): e is [string, string] => Boolean(e[1])),
  ).toString();
  return search ? `?${search}` : '';
}

/**
 * The mentor profile: every employee for HR (`/api/hr/...`, with the chosen one's full profile when `employeeId` is
 * given), or the signed-in employee's own (`/api/employee/...`).
 */
export const mentorProfileApi = {
  all: ({ employeeId, ...filters }: MentorProfileFilters & { employeeId?: string } = {}) =>
    apiRequest<{
      rows: MentorProfile[];
      options: MentorProfileOptions;
      profile?: MentorProfileDetail;
    }>('GET', `/hr/reports/mentor-profile${query({ employeeId, ...filters })}`),
  own: (filters: MentorProfileFilters = {}) =>
    apiRequest<MentorProfileDetail>(
      'GET',
      `/employee/reports/mentor-profile${query({ ...filters })}`,
    ),
};
