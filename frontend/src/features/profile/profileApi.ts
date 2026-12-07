import { apiRequest } from '../../lib/api';

/** Phase 2B: what My profile adds for a staff member (their own account only; `/api/auth/me` stays unchanged). */
export interface StaffProfile {
  department: string | null;
}

export const profileApi = {
  /** The signed-in staff member's own department (Admin, HR, Employee; refused for trainees). */
  staffProfile: () => apiRequest<StaffProfile>('GET', '/staff/profile'),
};
