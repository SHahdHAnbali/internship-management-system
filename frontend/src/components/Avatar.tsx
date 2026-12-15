import { useState } from 'react';
import { API_BASE_URL } from '../lib/api';
import { initials } from './initials';

/**
 * The signed-in user's avatar, beside their name (so hidden from screen readers): the initials in a fixed 36px circle,
 * covered by their Google picture once it has loaded. A missing, blocked or broken picture leaves the initials, and
 * nothing moves. `picture` is the version the session answer gives; the API serves only the caller's own picture.
 */
export function Avatar({ name, picture }: { name: string; picture?: string }) {
  return (
    <span
      aria-hidden="true"
      className="relative grid size-9 flex-none place-items-center overflow-hidden rounded-full bg-primary-soft text-small leading-none font-semibold text-primary"
    >
      {initials(name)}
      {picture && <Picture key={picture} version={picture} />}
    </span>
  );
}

function Picture({ version }: { version: string }) {
  const [state, setState] = useState<'loading' | 'ready' | 'failed'>('loading');
  if (state === 'failed') return null;
  return (
    <img
      src={`${API_BASE_URL}/auth/me/picture?v=${encodeURIComponent(version)}`}
      alt=""
      width={36}
      height={36}
      className={`absolute inset-0 size-full object-cover ${state === 'ready' ? '' : 'opacity-0'}`}
      onLoad={() => setState('ready')}
      onError={() => setState('failed')}
    />
  );
}
