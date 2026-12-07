import { useMemo } from 'react';
import { useToast } from '../../components/toastContext';
import { errorMessageKey } from '../../lib/errorMessage';
import { previewActive } from '../../preview/mode';

/** Refusals that have their own message; other errors get the shared messages (lib/errorMessage.ts). */
const CODE_MESSAGES: Record<string, string> = {
  'employee.self_role_change': 'admin.users.ownRole',
  'employee.last_admin': 'admin.users.lastAdmin',
  'responsible_hr.not_hr': 'admin.acceptedTrainees.errors.notHr',
};

/**
 * Maps an API error to the translated Admin message: the Admin refusals above, then the shared mapping, except that a
 * 409 keeps the Admin wording (a record changed in the meantime or a duplicate such as an existing field name).
 */
export function adminErrorKey(error: unknown): string {
  const key = errorMessageKey(error, CODE_MESSAGES);
  return key === 'errors.conflict' ? 'admin.errors.conflict' : key;
}

/** Success / error messages for Admin actions. In Preview Mode nothing reaches the server, so "saved" says so. */
export function useAdminFeedback() {
  const toast = useToast();
  return useMemo(
    () => ({
      saved: () => toast(previewActive ? 'preview.saved' : 'admin.messages.saved'),
      error: (error: unknown) => toast(adminErrorKey(error)),
    }),
    [toast],
  );
}
