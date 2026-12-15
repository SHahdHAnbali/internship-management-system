import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';
import { Link, useLocation } from 'react-router';
import { useAuth } from '../auth/context';
import { ROLE_HOME } from '../auth/models';
import { useI18n } from '../i18n/context';
import { Avatar } from './Avatar';

/**
 * Who is signed in, under the logo of every area's header, the same for every role: the avatar, the registered IMS name
 * (the e-mail only while there is none) and below it the current role. All stay visible on narrow screens: the name
 * shrinks and is cut with an ellipsis (its tooltip has it in full, with the e-mail), the role never. It follows the session check, so a role changed by an Admin shows here as soon as the identity is checked
 * again.
 *
 * For a role's user it is also a menu button (one shared implementation for the four areas): it opens a small menu with
 * My profile (`/<area>/profile`), the page's only entry point. Enter, Space or Down opens it with the item focused; Esc
 * closes it and returns the focus to the button; a click outside or choosing the item closes it. An account without a
 * role (no area, no profile page) gets the plain display.
 */
export function UserIdentity() {
  const { t } = useI18n();
  const { user } = useAuth();
  const { pathname } = useLocation();
  const id = useId();
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const item = useRef<HTMLAnchorElement>(null);

  // A click (or touch) outside closes the menu.
  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener('pointerdown', outside);
    return () => document.removeEventListener('pointerdown', outside);
  }, [open]);
  useEffect(() => {
    if (open) item.current?.focus();
  }, [open]);

  if (!user) return null;
  const name = user.name ?? user.email;
  const content = (
    <>
      <Avatar name={name} picture={user.picture} />
      <span className="sr-only">{t('auth.signedInAs')}</span>
      <span className="flex min-w-0 flex-col items-start leading-[1.35]">
        <span
          // The name's own direction: a Latin name in the Arabic page is cut at its end, not at its start.
          dir="auto"
          className="min-w-0 max-w-[9rem] truncate font-semibold text-heading sm:max-w-56"
          title={user.name ? `${user.name} (${user.email})` : user.email}
        >
          {name}
        </span>
        {user.role && (
          <>
            <span className="sr-only">, </span>
            <span className="flex-none text-xs leading-[1.35] font-semibold whitespace-nowrap text-primary">
              {t(`roles.${user.role}`)}
            </span>
          </>
        )}
      </span>
    </>
  );

  if (!user.role) {
    return (
      <p className="flex min-w-0 items-center gap-2 text-small" data-testid="user-identity">
        {content}
      </p>
    );
  }

  const profile = `${ROLE_HOME[user.role]}/profile`;
  const onProfile = pathname === profile;
  const close = (focusButton: boolean) => {
    setOpen(false);
    if (focusButton) button.current?.focus();
  };
  const onButtonKey = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      setOpen(true);
    }
  };
  const onMenuKey = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      close(true);
    } else if (event.key === 'Tab') {
      setOpen(false);
    } else if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
      event.preventDefault(); // one item: the focus stays on it
      item.current?.focus();
    }
  };

  return (
    <div ref={root} className="relative min-w-0">
      <button
        ref={button}
        type="button"
        id={`${id}-button`}
        className="flex min-w-0 max-w-full items-center gap-2 rounded-control text-small hover:bg-surface-subtle aria-expanded:bg-surface-subtle"
        data-testid="user-identity"
        data-active={onProfile || undefined}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? `${id}-menu` : undefined}
        onClick={() => setOpen((value) => !value)}
        onKeyDown={onButtonKey}
      >
        {content}
        <svg aria-hidden="true" viewBox="0 0 12 12" className="size-3 flex-none text-muted">
          <path d="M2.5 4.5 6 8l3.5-3.5" fill="none" stroke="currentColor" strokeWidth="1.5" />
        </svg>
      </button>
      {open && (
        <ul
          id={`${id}-menu`}
          role="menu"
          aria-labelledby={`${id}-button`}
          className="absolute start-0 top-full z-30 mt-1 min-w-44 rounded-card border border-border bg-surface p-1 shadow-raised"
          onKeyDown={onMenuKey}
        >
          <li role="none">
            <Link
              ref={item}
              to={profile}
              role="menuitem"
              aria-current={onProfile ? 'page' : undefined}
              className="block rounded-control px-3 py-2 text-start text-heading hover:bg-surface-subtle focus:bg-surface-subtle aria-[current=page]:font-semibold"
              onClick={() => close(false)}
            >
              {t('profile.nav')}
            </Link>
          </li>
        </ul>
      )}
    </div>
  );
}
