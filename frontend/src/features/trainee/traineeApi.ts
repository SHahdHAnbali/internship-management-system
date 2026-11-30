import { API_BASE_URL, apiRequest } from '../../lib/api';
import type { FieldOption, MyApplication, MyCertificate, Profile } from './models';

/** Trainee API (`/api/trainee/...`, Trainee role only, always the signed-in trainee's own data). */
export const traineeApi = {
  fields: () => apiRequest<FieldOption[]>('GET', '/trainee/fields'),
  profile: () => apiRequest<Profile>('GET', '/trainee/profile'),
  /** Fills a genuinely missing full name and/or university (never replaces a recorded value). */
  completeProfile: (body: { fullName?: string; university?: string }) =>
    apiRequest<{ completed: true }>('POST', '/trainee/profile/complete', body),
  applications: () => apiRequest<MyApplication[]>('GET', '/trainee/applications'),
  /** The application form (PDF §4) as multipart: profile, request, `cv` and any `letters`. */
  submit: (form: FormData) => apiRequest<{ id: string }>('POST', '/trainee/applications', form),
  /** Q34: the trainee's own submitted application, edited before HR's decision (the same form's text fields). */
  update: (id: string, form: FormData) =>
    apiRequest<{ id: string }>('PUT', `/trainee/applications/${id}`, form),
  fileLink: (attachmentId: string) =>
    apiRequest<{ url: string }>('POST', `/trainee/attachments/${attachmentId}/link`),
  /** The trainee's own issued certificates (Certificates Phase 2G). */
  certificates: () => apiRequest<MyCertificate[]>('GET', '/trainee/certificates'),
  /** The trainee's own Private ⇄ Public choice (AD-75 C10). */
  setCertificateVisibility: (id: string, visibility: MyCertificate['visibility']) =>
    apiRequest<{ id: string; visibility: MyCertificate['visibility'] }>(
      'PUT',
      `/trainee/certificates/${id}/visibility`,
      { visibility },
    ),
  /** The trainee's own certificate PDF (same-origin, with the session; checked on every request). */
  certificatePdfUrl: (id: string) => `${API_BASE_URL}/trainee/certificates/${id}/pdf`,
};
