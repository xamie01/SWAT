'use client';

import React, { useState } from 'react';
import { api, ApiError } from '../lib/api.js';

export function VerificationBanner({ email }: { email?: string }) {
  const [sending, setSending] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);

  const handleResend = async () => {
    if (sending) return;
    setSending(true);
    setStatusMessage(null);
    try {
      const res = await api.post<{ alreadyVerified?: boolean }>('/v1/auth/resend-verification', {});
      setStatusMessage(
        res?.alreadyVerified
          ? 'Your email is already verified. Refreshing permissions…'
          : `Verification link sent${email ? ` to ${email}` : ''}. Check your inbox.`
      );
    } catch (caught) {
      setStatusMessage(
        caught instanceof ApiError
          ? caught.message
          : 'Unable to send verification email right now.'
      );
    } finally {
      setSending(false);
    }
  };

  return (
    <div
      role="status"
      data-testid="email-verification-banner"
      className="w-full bg-amber-500/15 border-b border-amber-500/40 text-amber-900 dark:text-amber-200 px-4 sm:px-6 py-2.5 text-xs sm:text-sm"
    >
      <div className="max-w-[1440px] mx-auto flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <span className="material-symbols-outlined text-base text-amber-600 dark:text-amber-400">mail</span>
          <span>
            <strong>Verify your email</strong> to unlock live trading, wallet linking, deposits, withdrawals, LP copy-trading, billing, and password recovery. Your account is currently in read-only sandbox mode.
          </span>
        </div>
        <div className="flex items-center gap-3">
          {statusMessage ? (
            <span className="text-xs font-medium">{statusMessage}</span>
          ) : null}
          <button
            type="button"
            disabled={sending}
            onClick={() => void handleResend()}
            className="px-3 py-1 rounded-md bg-amber-600 text-white text-xs font-semibold hover:bg-amber-700 disabled:opacity-50 transition-colors shrink-0"
          >
            {sending ? 'Sending…' : 'Resend verification email'}
          </button>
        </div>
      </div>
    </div>
  );
}
