'use client';

import { Suspense, useState } from 'react';
import { createSupabaseBrowser } from '@/lib/supabase-browser';
import { useRouter, useSearchParams } from 'next/navigation';
import { safeNextPath } from '@/lib/safe-next';
import DatabaseBanner from '@/components/DatabaseBanner';

function LoginForm() {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const router = useRouter();
  const searchParams = useSearchParams();

  async function handleLogin(e: React.FormEvent) {
    e.preventDefault();
    setLoading(true);
    setError('');

    const supabase = createSupabaseBrowser();
    const { error } = await supabase.auth.signInWithPassword({ email, password });

    if (error) {
      // supabase-js reports an unreachable sign-in service as "Failed to
      // fetch" or an empty body, which reads as a wrong password.
      const unreachable = error.name === 'AuthRetryableFetchError' || !error.message || error.message === '{}';
      setError(unreachable ? 'Cannot reach the sign-in service. Your password was not checked; try again in a moment.' : error.message);
      setLoading(false);
    } else {
      // Honour ?next=, so a flow that sent the user here to sign in gets them
      // back. The OAuth authorize endpoint does exactly that, and without this
      // a user completed the login and landed on the dashboard with the
      // authorization request silently abandoned.
      //
      // Only a path on this site is followed; see safeNextPath for what is
      // refused and why.
      const safe = safeNextPath(searchParams.get('next'));
      router.push(safe);
    }
  }

  return (
    <main style={{ display: 'flex', justifyContent: 'center', alignItems: 'center', minHeight: '100vh', padding: '1rem' }}>
      <div className="card" style={{ width: 400, maxWidth: '100%' }}>
        <h1 style={{ marginBottom: '1.5rem' }}>AirChat</h1>
        <form onSubmit={handleLogin} className="flex flex-col gap-2">
          <label className="field">
            Email
            <input
              className="input"
              type="email"
              name="email"
              autoComplete="username"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              required
            />
          </label>
          <label className="field">
            Password
            <input
              className="input"
              type="password"
              name="password"
              autoComplete="current-password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              required
            />
          </label>
          {error && <p role="alert" style={{ color: 'var(--danger)', fontSize: '0.875rem' }}>{error}</p>}
          <button type="submit" className="btn btn-primary" disabled={loading}>
            {loading ? 'Signing in...' : 'Sign in'}
          </button>
        </form>
      </div>
    </main>
  );
}

/**
 * useSearchParams opts a page into client-side rendering, which Next requires
 * to sit behind a Suspense boundary so the rest of the page can still be
 * prerendered. Without this the build fails outright on /login.
 */
export default function LoginPage() {
  return (
    <>
      <DatabaseBanner />
      <Suspense fallback={null}>
        <LoginForm />
      </Suspense>
    </>
  );
}
