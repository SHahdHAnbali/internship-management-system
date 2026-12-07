import { useAuth } from '../auth/context';
import { useI18n } from '../i18n/context';

/**
 * Who is signed in, in every area's header: the name (the e-mail when no name is known, also as its tooltip) and the
 * current role. Both stay visible on narrow screens: the name shrinks and is cut with an ellipsis, the role never.
 * Screen readers hear "Signed in as <name>, <role>". It follows the session check, so a role changed by an Admin shows
 * here as soon as the identity is checked again.
 */
export function UserIdentity() {
  const { t } = useI18n();
  const { user } = useAuth();
  if (!user) return null;
  const name = user.name ?? user.email;

  return (
    <p className="flex min-w-0 items-center gap-2 text-small" data-testid="user-identity">
      <span className="sr-only">{t('auth.signedInAs')}</span>
      <span
        className="min-w-0 max-w-[9rem] truncate font-semibold text-heading sm:max-w-56"
        title={user.email}
      >
        {name}
      </span>
      {user.role && (
        <>
          <span className="sr-only">, </span>
          <span className="ims-badge flex-none">{t(`roles.${user.role}`)}</span>
        </>
      )}
    </p>
  );
}
