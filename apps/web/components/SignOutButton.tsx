'use client';

import { useState } from 'react';
import { createSupabaseBrowser } from '@/lib/supabase-browser';

export default function SignOutButton({ className = 'btn' }: { className?: string }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function signOut() {
    setBusy(true);
    setError(null);
    // This browser only: the default also ends the person's other sessions.
    const { error: failed } = await createSupabaseBrowser().auth.signOut({ scope: 'local' });
    if (failed) {
      setError('Could not sign out. Try again.');
      setBusy(false);
      return;
    }
    // A full load, so nothing the last user saw stays in memory.
    // eslint-disable-next-line @next/next/no-location-assign-relative-destination
    window.location.assign('/login');
  }

  return (
    <>
      <button type="button" className={className} onClick={signOut} disabled={busy}>
        {busy ? 'Signing out…' : 'Sign out'}
      </button>
      {error && <p className="text-xs" role="alert" style={{ color: 'var(--danger)', padding: '0.25rem 1.25rem' }}>{error}</p>}
    </>
  );
}
