import { apiRequest } from '../lib/api';

/** PDF §7 in-app events whose workflow exists (HR: new application, mentor request; Employee: HR's decision). */
export type NotificationType =
  | 'ApplicationSubmitted'
  | 'MentorRequestSubmitted'
  | 'MentorRequestApproved'
  | 'MentorRequestRejected'
  | 'TraineeDirectlyAssigned'
  | 'EvaluationRequested';

export interface AppNotification {
  id: string;
  type: NotificationType;
  isRead: boolean;
  createdAt: string;
  applicationId: string | null;
  traineeName: string | null;
  fieldName: string | null;
  employeeName: string | null;
}

export interface Inbox {
  unreadCount: number;
  /** Older notifications exist after the last one of this page. */
  hasMore: boolean;
  notifications: AppNotification[];
}

/** The signed-in staff member's own notifications (`/api/notifications`, HR and Employee), newest first in pages. */
export const notificationsApi = {
  /** The newest page, or the page after notification `before` (the last one already shown). */
  inbox: (before?: string) =>
    apiRequest<Inbox>('GET', `/notifications${before ? `?before=${before}` : ''}`),
  markRead: (id: string) => apiRequest<void>('POST', `/notifications/${id}/read`),
};

/** Where each notification leads: the record it is about, in the recipient's own area (`role`: HR or Employee). */
export function notificationLink(n: AppNotification, role: 'HR' | 'Employee'): string {
  switch (n.type) {
    case 'EvaluationRequested': {
      // R28: the final evaluation of that training, in the recipient's own evaluations area.
      const base = role === 'HR' ? '/hr/evaluations' : '/employee/evaluations';
      return n.applicationId ? `${base}/${n.applicationId}` : base;
    }
    case 'ApplicationSubmitted':
      return n.applicationId ? `/hr/applications/${n.applicationId}` : '/hr/applications';
    case 'MentorRequestSubmitted':
      return '/hr/mentor-requests';
    default:
      return '/employee/trainees';
  }
}
