'use client';

import { useState } from 'react';
import Link from 'next/link';
import { WakeLogo } from '../../components/WakeLogo.js';
import { ThemeToggle } from '../../components/ThemeToggle.js';
import { api, ApiError } from '../../lib/api.js';

export default function ForgotPasswordPage() {
  const [email, setEmail] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [submittedMessage, setSubmittedMessage] = useState<string | null>(null);
  const [error, setError] = useState('');

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    setError('');
    setSubmitting(true);
    try {
      const res = await api.post<{ message?: string }>('/v1/auth/forgot-password', { email });
      setSubmittedMessage(
        res?.message ?? 'If an eligible verified account matches this email, password reset instructions have been sent.'
      );
    } catch (caught) {
      setError(
        caught instanceof ApiError
          ? caught.message
          : 'Unable to submit password reset request.'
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

        <h1 className="font-headline-md text-2xl font-bold tracking-tight mb-2">Reset Password</h1>
        <p className="text-body-sm text-on-surface-variant mb-6">
          Enter your verified account email to receive password reset instructions.
        </p>

        {submittedMessage ? (
          <div role="status" className="bg-surface-container border border-border-subtle rounded-xl p-5 space-y-4">
            <p className="text-sm text-on-surface">{submittedMessage}</p>
            <Link
              href="/login"
              className="block w-full text-center bg-primary text-white rounded px-4 py-2 text-sm font-medium hover:opacity-90"
            >
              Back to Sign in
            </Link>
          </div>
        ) : (
          <form onSubmit={handleSubmit} className="flex flex-col gap-4">
            <label className="flex flex-col gap-2">
              <span className="text-label-caps text-on-surface-variant uppercase tracking-wide text-[11px] font-medium">
                Email
              </span>
              <input
                type="email"
                required
                autoComplete="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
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
              disabled={submitting || !email}
              className="mt-2 bg-primary text-on-primary rounded px-4 py-2 text-body-md font-medium disabled:opacity-50 hover:opacity-90 transition-opacity"
            >
              {submitting ? 'Sending…' : 'Send Reset Link'}
            </button>
          </form>
        )}

        <div className="mt-6 pt-6 border-t border-border-subtle text-center">
          <Link href="/login" className="text-body-sm text-primary hover:underline">
            Return to Sign in
          </Link>
        </div>
      </div>
    </div>
  );
}
