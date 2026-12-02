'use client';

import { Suspense, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import Link from 'next/link';
import { WakeLogo } from '../../components/WakeLogo.js';
import { ThemeToggle } from '../../components/ThemeToggle.js';
import { api, ApiError } from '../../lib/api.js';

function ResetPasswordInner() {
  const searchParams = useSearchParams();
  const token = searchParams.get('token') ?? '';
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [completed, setCompleted] = useState(false);
  const [error, setError] = useState('');

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    setError('');
    if (!token) {
      setError('Missing password reset token.');
      return;
    }
    if (password.length < 12) {
      setError('Password must be at least 12 characters long.');
      return;
    }
    if (password !== confirmPassword) {
      setError('Passwords do not match.');
      return;
    }
    setSubmitting(true);
    try {
      await api.post('/v1/auth/reset-password', { token, password });
      setCompleted(true);
    } catch (caught) {
      setError(
        caught instanceof ApiError
          ? caught.message
          : 'Unable to reset password right now.'
      );
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="bg-background text-on-background min-h-screen antialiased font-sans flex items-center justify-center px-6 relative">
      <div className="fixed top-4 right-4 z-50">
        <ThemeToggle />
      </div>
      <div className="w-full max-w-sm">
        <Link href="/" className="inline-block mb-8 hover:opacity-85 transition-opacity">
          <WakeLogo size="md" />
        </Link>

        <h1 className="font-headline-md text-2xl font-bold tracking-tight mb-2">Choose New Password</h1>

        {completed ? (
          <div role="status" className="bg-surface-container border border-border-subtle rounded-xl p-5 space-y-4">
            <p className="text-sm text-on-surface">
              Your password has been updated and all prior sessions were revoked.
            </p>
            <Link
              href="/login"
              className="block w-full text-center bg-primary text-white rounded px-4 py-2 text-sm font-medium hover:opacity-90"
            >
              Sign in with New Password
            </Link>
          </div>
        ) : (
          <form onSubmit={handleSubmit} className="flex flex-col gap-4 mt-4">
            <label className="flex flex-col gap-2">
              <span className="text-label-caps text-on-surface-variant uppercase tracking-wide text-[11px] font-medium">
                New Password (min 12 characters)
              </span>
              <input
                type="password"
                required
                minLength={12}
                autoComplete="new-password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                className="bg-surface-container-lowest border border-border-subtle rounded px-3 py-2 text-body-md outline-none focus:border-primary"
              />
            </label>

            <label className="flex flex-col gap-2">
              <span className="text-label-caps text-on-surface-variant uppercase tracking-wide text-[11px] font-medium">
                Confirm New Password
              </span>
              <input
                type="password"
                required
                minLength={12}
                autoComplete="new-password"
                value={confirmPassword}
                onChange={(e) => setConfirmPassword(e.target.value)}
                className="bg-surface-container-lowest border border-border-subtle rounded px-3 py-2 text-body-md outline-none focus:border-primary"
              />
            </label>

            {error ? (
              <p role="alert" className="text-body-sm text-status-error">
                {error}
              </p>
            ) : null}

            <button
              type="submit"
              disabled={submitting || !password || !confirmPassword}
              className="mt-2 bg-primary text-on-primary rounded px-4 py-2 text-body-md font-medium disabled:opacity-50 hover:opacity-90 transition-opacity"
            >
              {submitting ? 'Updating…' : 'Reset Password'}
            </button>
          </form>
        )}
      </div>
    </div>
  );
}

export default function ResetPasswordPage() {
  return (
    <Suspense fallback={<div className="bg-background min-h-screen" />}>
      <ResetPasswordInner />
    </Suspense>
  );
}
