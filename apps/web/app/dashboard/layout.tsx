import { createSupabaseServer } from '@/lib/supabase-server';
import { redirect } from 'next/navigation';
import { grantAdminSql, resolveAccess } from '@/lib/dashboard-access';
import DatabaseBanner from '@/components/DatabaseBanner';
import SignOutButton from '@/components/SignOutButton';

export default async function DashboardLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const supabase = await createSupabaseServer();
  const { data: { user } } = await supabase.auth.getUser();

  if (!user) {
    redirect('/login');
  }

  // Row-level security hides everything from a user who is not in admin_users,
  // so without this check they would see a dashboard with nothing in it. When
  // the lookup itself fails the page is shown as usual: the banner and the
  // pages' own errors say what is wrong, and no data is exposed either way.
  const access = await resolveAccess(
    supabase.from('admin_users').select('user_id').eq('user_id', user.id).maybeSingle(),
  );

  return (
    <div className="dash-shell">
      <DatabaseBanner />
      {access === 'not-admin' ? <NotAdmin userId={user.id} email={user.email ?? user.id} /> : children}
    </div>
  );
}

function NotAdmin({ userId, email }: { userId: string; email: string }) {
  return (
    <main className="container" style={{ maxWidth: 720 }}>
      <h1 style={{ fontSize: '1.5rem' }} className="mb-2">You are not an admin on this instance</h1>
      <p className="mb-2">
        You are signed in as <strong>{email}</strong>, but the dashboard is only for admins, and this
        account is not on the list.
      </p>
      <h2 style={{ fontSize: '1.05rem' }} className="mb-2">If you run this instance</h2>
      <p className="mb-2">
        Run this in the Supabase dashboard, under SQL Editor, then reload this page:
      </p>
      <pre className="code-block mb-2"><code>{grantAdminSql(userId)}</code></pre>
      <p className="text-dim mb-3">
        If you do not, send that statement to the person who does.
      </p>
      <SignOutButton />
    </main>
  );
}
