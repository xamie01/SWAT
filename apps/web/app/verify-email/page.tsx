'use client';

import { Suspense, useEffect, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import Link from 'next/link';
import { WakeLogo } from '../../components/WakeLogo.js';
import { ThemeToggle } from '../../components/ThemeToggle.js';
import { api, ApiError } from '../../lib/api.js';

function VerifyEmailInner() {
  const searchParams = useSearchParams();
  const token = searchParams.get('token') ?? '';
  const [state, setState] = useState<'verifying' | 'verified' | 'error'>(() => (token ? 'verifying' : 'error'));
  const [message, setMessage] = useState<string>(() => (token ? 'Verifying your email address…' : 'Missing verification token.'));

  useEffect(() => {
    if (!token) return;
    let cancelled = false;
    api
      .post('/v1/auth/verify-email', { token })
      .then(() => {
        if (cancelled) return;
        setState('verified');
        setMessage('Your email has been verified. Full account capabilities are now unlocked.');
      })
      .catch((caught) => {
        if (cancelled) return;
        setState('error');
        setMessage(
          caught instanceof ApiError
            ? caught.message
            : 'Verification link is invalid or has expired.'
        );
      });
    return () => {
      cancelled = true;
    };
  }, [token]);

  return (
    <div className="bg-background text-on-background min-h-screen antialiased font-sans flex items-center justify-center px-6 relative">
      <div className="fixed top-4 right-4 z-50">
        <ThemeToggle />
      </div>
      <div className="w-full max-w-md bg-surface-container-lowest border border-border-subtle rounded-2xl p-8 shadow-xl text-center">
        <Link href="/" className="inline-block mb-6 hover:opacity-85 transition-opacity">
          <WakeLogo size="md" />
        </Link>
        <h1 className="font-headline-md text-2xl font-bold tracking-tight mb-3">Email Verification</h1>
        <p role={state === 'error' ? 'alert' : 'status'} className="text-sm text-on-surface-variant mb-6">
          {message}
        </p>
        <div className="flex flex-col gap-3">
          <Link
            href="/dashboard"
            className="bg-primary text-white rounded-xl px-5 py-2.5 text-sm font-semibold hover:opacity-90 transition-opacity"
          >
            Go to Dashboard
          </Link>
          <Link href="/login" className="text-sm text-primary hover:underline">
            Sign in
          </Link>
        </div>
      </div>
    </div>
  );
}

export default function VerifyEmailPage() {
  return (
    <Suspense fallback={<div className="bg-background min-h-screen" />}>
      <VerifyEmailInner />
    </Suspense>
  );
}
