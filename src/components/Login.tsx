'use client';
import { useState } from 'react';
import { signIn } from 'next-auth/react';
import { TagMark } from '@/components/AppHeader';
import { Spinner } from '@/components/Icons';

export default function Login() {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    setLoading(true);
    setError('');
    const result = await signIn('credentials', { email, password, redirect: false });
    if (result?.error) setError('That email and password don’t match. Check them and try again.');
    setLoading(false);
  };

  const field =
    'w-full rounded-md border border-line bg-raised px-3.5 py-2.5 text-sm text-ink outline-none transition-colors focus:border-kraft focus:shadow-[0_0_0_1px_var(--kraft)]';

  return (
    <div className="flex min-h-screen items-center justify-center bg-canvas p-6">
      <div className="w-full max-w-sm">
        <div className="mb-8 flex flex-col items-center text-center">
          <TagMark size={40} />
          <h1 className="type-wide mt-4 text-xl font-semibold tracking-tight text-ink">
            Glorious Treats &amp; Chews
          </h1>
          <p className="mt-1 text-sm text-ink-2">Stock across DEPO, Amazon, Shopify and eBay</p>
        </div>

        <div className="rounded-xl border border-line bg-surface p-6 shadow-lift">
          <form onSubmit={handleLogin} className="space-y-4">
            <div>
              <label htmlFor="login-email" className="mb-1.5 block text-sm font-semibold text-ink-2">Email</label>
              <input
                id="login-email"
                type="email"
                autoComplete="email"
                className={field}
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                required
              />
            </div>
            <div>
              <label htmlFor="login-password" className="mb-1.5 block text-sm font-semibold text-ink-2">Password</label>
              <input
                id="login-password"
                type="password"
                autoComplete="current-password"
                className={field}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                required
              />
            </div>
            {error && (
              <div role="alert" className="rounded-md border border-[color-mix(in_oklab,var(--out)_45%,var(--line))] bg-[color-mix(in_oklab,var(--out)_9%,var(--surface))] px-3 py-2 text-sm font-medium text-ink">
                {error}
              </div>
            )}
            <button
              disabled={loading}
              className="w-full rounded-md bg-kraft py-2.5 text-sm font-semibold text-kraft-ink transition-colors hover:bg-kraft-strong disabled:cursor-not-allowed disabled:opacity-50"
            >
              {loading ? (
                <span className="inline-flex items-center gap-2">
                  <Spinner size={14} />
                  Signing in…
                </span>
              ) : 'Sign in'}
            </button>
          </form>
        </div>
      </div>
    </div>
  );
}
