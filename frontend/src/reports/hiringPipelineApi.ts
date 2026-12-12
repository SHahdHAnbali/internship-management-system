import { apiRequest } from '../lib/api';
import type { VerbalGrade } from './mentorProfileApi';

/**
 * One candidate of the hiring pipeline (R41, AD-76): a trainee whose latest training has a Submitted final evaluation
 * recommending hiring. Of the evaluation only the verbal grade and the recommendation (AD-68 G4 exception of this report);
 * never a score, a mean or a comment (AD-68 G8).
 */
export interface HiringCandidate {
  /** The position in the ranking after the filters (not an evaluation value). */
  rank: number;
  trainee: { id: string; fullName: string | null };
  field: { id: string; name: string };
  /** The final mentor of the latest training (the end of its transfer chain). */
  mentor: { id: string; fullName: string };
  /** The original assignment's start and the final assignment's end (`YYYY-MM-DD`). */
  startDate: string;
  endDate: string;
  /** null: a comment-only evaluation (no grade). */
  grade: VerbalGrade | null;
  recommendation: 'Yes';
}

/** The filter choices: those of every candidate, whatever the filters. */
export interface HiringPipelineOptions {
  years: number[];
  fields: { id: string; name: string }[];
  mentors: { id: string; fullName: string }[];
}

/** `year`: `YYYY` (absent: all years); `fieldId`: the latest training's field; `employeeId`: its final mentor. */
export interface HiringPipelineFilters {
  year?: string;
  fieldId?: string;
  employeeId?: string;
}

export const hiringPipelineApi = {
  get: (filters: HiringPipelineFilters = {}) => {
    const search = new URLSearchParams(
      Object.entries(filters).filter((e): e is [string, string] => Boolean(e[1])),
    ).toString();
    return apiRequest<{ rows: HiringCandidate[]; options: HiringPipelineOptions }>(
      'GET',
      `/hr/reports/hiring-pipeline${search ? `?${search}` : ''}`,
    );
  },
};
