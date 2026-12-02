import Link from 'next/link';
import { WakeLogo } from '../../components/WakeLogo.js';

export default function TermsPage() {
  return (
    <div className="min-h-screen bg-background text-on-background flex flex-col">
      <header className="border-b border-outline-variant/20 bg-surface-container-lowest">
        <div className="max-w-4xl mx-auto px-6 py-4 flex items-center justify-between">
          <Link href="/" className="hover:opacity-85 transition-opacity">
            <WakeLogo size="sm" />
          </Link>
          <div className="flex items-center gap-4 text-xs font-medium">
            <Link href="/learn" className="text-on-surface-variant hover:text-primary transition-colors">
              Learn
            </Link>
            <Link href="/login" className="text-on-surface-variant hover:text-primary transition-colors">
              Sign in
            </Link>
            <Link
              href="/signup"
              className="px-3 py-1.5 rounded-lg bg-primary text-white font-semibold hover:opacity-90 transition-opacity"
            >
              Get Started
            </Link>
          </div>
        </div>
      </header>

      <main className="flex-1 max-w-4xl mx-auto w-full px-6 py-12 space-y-8">
        <div>
          <span className="text-[11px] font-mono uppercase tracking-widest text-secondary font-bold">
            Legal &amp; Risk Disclosure
          </span>
          <h1 className="font-headline-lg text-3xl font-bold text-primary mt-2">
            Terms of Service &amp; Non-Custodial Risk Disclosure
          </h1>
          <p className="text-xs text-on-surface-variant mt-2">
            Effective Date: December 2026 &middot; WAKE Protocol
          </p>
        </div>

        <section className="space-y-3 text-sm text-on-surface-variant leading-relaxed bg-surface-container-lowest border border-border-subtle rounded-2xl p-6">
          <h2 className="text-base font-bold text-primary">1. Non-Fiduciary Software Platform</h2>
          <p>
            WAKE provides automated market telemetry, portfolio analytics, and user-configured execution tooling across
            Solana, EVM networks, and supported decentralized liquidity venues. Nothing on this platform constitutes
            investment, tax, or legal advice, nor any guarantee of execution profitability.
          </p>
        </section>

        <section className="space-y-3 text-sm text-on-surface-variant leading-relaxed bg-surface-container-lowest border border-border-subtle rounded-2xl p-6">
          <h2 className="text-base font-bold text-primary">2. Email Verification &amp; Account Security</h2>
          <p>
            Accounts require verified email ownership before live order routing, wallet linking, delegated execution
            grants, billing settlement, LP copy subscriptions, or credential recovery are permitted. Users are
            responsible for securing credentials, Hardware/Web3 signing wallets, and execution kill-switch thresholds.
          </p>
        </section>

        <section className="space-y-3 text-sm text-on-surface-variant leading-relaxed bg-surface-container-lowest border border-border-subtle rounded-2xl p-6">
          <h2 className="text-base font-bold text-primary">3. Digital Asset, Liquidity &amp; Protocol Risk</h2>
          <p>
            On-chain execution and concentrated liquidity provisioning (CLMM/DLMM) involve significant risks including
            impermanent loss, price slippage, RPC or sequencer downtime, smart-contract bugs, and total loss of
            committed capital. Paper trading and historical backtests do not ensure future live performance.
          </p>
        </section>

        <section className="space-y-3 text-sm text-on-surface-variant leading-relaxed bg-surface-container-lowest border border-border-subtle rounded-2xl p-6">
          <h2 className="text-base font-bold text-primary">4. Acceptable Use &amp; Billing</h2>
          <p>
            Abuse of API rate limits, unauthorized automated credential probing, or bypassing subscription quotas is
            prohibited. On-chain USDC tier payments are final once settled on-chain and verified against the configured
            protocol treasury.
          </p>
        </section>
      </main>
    </div>
  );
}
