import type { FastifyInstance, FastifyReply } from 'fastify';
import '@fastify/cookie';
import { z } from 'zod';
import {
  EmailAlreadyRegisteredError,
  WalletAlreadyLinkedError,
  AuthSessionRequiredError,
  type OwnedAuthStore,
  type AuthAdmission
} from '@swat/db/dist/auth-owned.js';
import {
  Argon2OverloadedError,
  verifyPasswordAgainstDummy
} from '@swat/db/dist/credentials.js';
import type {
  findUserByCanonicalEmail,
  getEmailVerificationTimestamp,
  issueEmailVerificationToken,
  issuePasswordResetToken,
  resetPasswordWithToken,
  verifyEmailWithToken
} from '@swat/db/dist/auth-identity.js';
import type { UserRecord, IssuedSession } from '@swat/db/dist/users.js';
import { canonicalizeEmail, InvalidIdentityEmailError, sanitizeDisplayName } from '@swat/shared/dist/identity-normalization.js';
import { buildSignInMessage, generateNonce, normaliseAddress, NONCE_TTL_SECONDS, verifySignInSignature } from './wallet-signature.js';
import { CSRF_COOKIE, SESSION_COOKIE, isUserEmailVerified, issueCsrfToken, requireUser } from './plugin.js';

const email = z.string().trim().min(3).max(254);
const password = z.string().min(12).max(200);
const signup = z.object({ email, password, displayName: z.string().max(120).optional() });
const login = z.object({ email, password: z.string().min(1).max(200) });
const forgotPasswordSchema = z.object({ email });
const resetPasswordSchema = z.object({ token: z.string().trim().min(16).max(256), password });
const verifyEmailSchema = z.object({ token: z.string().trim().min(16).max(256) });
const wallet = z.object({ chainKind: z.enum(['evm','solana']), address: z.string().trim().min(32).max(100) });
const verify = wallet.extend({ message: z.string().min(1).max(2000), signature: z.string().min(1).max(500) });
export interface AuthNonceStore {
  set(key: string,value: string,mode: 'EX',seconds: number): Promise<unknown>;
  getdel(key: string): Promise<string | null>;
}
export interface AuthIdentityService {
  readonly findByCanonical: typeof findUserByCanonicalEmail;
  readonly getVerificationTimestamp: typeof getEmailVerificationTimestamp;
  readonly issueVerification: typeof issueEmailVerificationToken;
  readonly verifyEmail: typeof verifyEmailWithToken;
  readonly issuePasswordReset: typeof issuePasswordResetToken;
  readonly resetPassword: typeof resetPasswordWithToken;
  readonly burnDummyTiming?: (password: string) => Promise<boolean>;
}
export type AuthMailSender = (message: {
  readonly to: string;
  readonly subject: string;
  readonly html?: string;
  readonly text?: string;
  readonly idempotencyKey?: string;
}) => Promise<unknown>;

export interface AuthRouteOptions {
  readonly store: OwnedAuthStore;
  readonly redis: AuthNonceStore;
  readonly sessionCache?: {
    invalidateToken(token: string): Promise<void>;
    invalidateUser(userId: string): Promise<void>;
  };
  readonly identity?: AuthIdentityService;
  readonly sendEmail?: AuthMailSender;
  readonly appUrl?: string;
  readonly isProduction: boolean;
  readonly domain: string;
  readonly uri: string;
  readonly allowedOrigins?: readonly string[];
}
function isNamedError(error: unknown, ctor: Function, name: string): boolean {
  return error instanceof ctor || (error instanceof Error && error.name === name);
}
function publicUser(u: UserRecord) {
  return {
    id: u.id,
    email: u.email,
    displayName: u.displayName,
    role: u.role,
    tier: u.tier,
    tierExpiresAt: u.tierExpiresAt,
    emailVerified: isUserEmailVerified(u),
    emailVerifiedAt: u.emailVerifiedAt ? new Date(u.emailVerifiedAt).toISOString() : null
  };
}
const UNIFORM_SIGNUP_ACCEPTED = {
  status: 'accepted',
  message: 'Check your email for verification instructions or next steps to access your account.'
} as const;

const UNIFORM_FORGOT_PASSWORD_ACCEPTED = {
  status: 'accepted',
  message: 'If an eligible verified account matches this email, password reset instructions have been sent.'
} as const;

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (ch) => (
    ch === '&' ? '&amp;' : ch === '<' ? '&lt;' : ch === '>' ? '&gt;' : ch === '"' ? '&quot;' : '&#39;'
  ));
}
export async function registerAuthRoutes(app: FastifyInstance, options: AuthRouteOptions): Promise<void> {
  const { store,redis } = options;
  if (!store || typeof store.signup!=='function' || typeof store.resolveSession!=='function') throw new Error('Protected owned auth store required');
  const originSet = new Set(options.allowedOrigins?.length ? options.allowedOrigins : [options.uri]);
  for (const origin of originSet) {
    const u=new URL(origin);
    if (u.origin!==origin || options.isProduction && u.protocol!=='https:') throw new Error('Exact auth origin required');
  }
  if (new URL(options.uri).host!==options.domain || !originSet.has(options.uri)) throw new Error('Auth domain/URI configuration mismatch');
  function establish(reply: FastifyReply, session: IssuedSession) {
    // Store promises resolve only AFTER checked successful COMMIT. No cookie on rejection.
    const secure=options.isProduction || process.env.COOKIE_SECURE==='true';
    reply.setCookie(SESSION_COOKIE,session.token,{httpOnly:true,secure,sameSite:'lax',path:'/',expires:session.expiresAt});
    reply.setCookie(CSRF_COOKIE,issueCsrfToken(),{httpOnly:false,secure,sameSite:'lax',path:'/',expires:session.expiresAt});
  }
  function admission(reply: FastifyReply,a: AuthAdmission,status=200,walletLogin=false) {
    if (a.kind==='invalid') return reply.code(401).send({error:walletLogin ? 'Wallet not linked to any account' : 'Invalid credentials'});
    if (a.kind==='inactive') return reply.code(403).send({error:'Account suspended'});
    establish(reply,a.session);
    return reply.code(status).send({user:publicUser(a.user)});
  }
  const baseAppUrl = (options.appUrl ?? options.uri).replace(/\/+$/, '');
  const burnTiming = options.identity?.burnDummyTiming ?? verifyPasswordAgainstDummy;
  function sendAsyncEmail(msg: Parameters<AuthMailSender>[0]): void {
    if (!options.sendEmail) return;
    void options.sendEmail(msg).catch((err) => {
      app.log.warn({ err }, '[auth] async email dispatch failed');
    });
  }
  async function handleExistingAccountSignup(targetEmail: string, rawPassword: string) {
    sendAsyncEmail({
      to: targetEmail,
      subject: 'Wake Protocol — Sign-up attempt noticed',
      text: `Someone attempted to sign up with this email—log in or reset your password at ${baseAppUrl}/login`,
      html: `<p>Someone attempted to sign up with this email—<a href="${escapeHtml(baseAppUrl)}/login">log in</a> or <a href="${escapeHtml(baseAppUrl)}/forgot-password">reset your password</a>.</p>`
    });
    await burnTiming(rawPassword);
  }

  app.post('/v1/auth/signup',async(request,reply)=>{
    const p=signup.safeParse(request.body);
    if(!p.success) return reply.code(400).send({error:'Bad Request',message:'Invalid signup payload'});
    let canon;
    try { canon=canonicalizeEmail(p.data.email); }
    catch(e) {
      if(e instanceof InvalidIdentityEmailError) return reply.code(400).send({error:'Bad Request',message:e.message});
      throw e;
    }
    const cleanDisplayName = sanitizeDisplayName(p.data.displayName);

    try {
      const existing = options.identity ? await options.identity.findByCanonical(canon.canonical) : null;
      if (existing) {
        await handleExistingAccountSignup(existing.rawEmail || canon.normalized, p.data.password);
        return reply.code(202).send(UNIFORM_SIGNUP_ACCEPTED);
      }

      const created = await store.signup(
        { email: canon.normalized, password: p.data.password, displayName: cleanDisplayName },
        { ip: request.ip, userAgent: request.headers['user-agent'] }
      );
      if (created.kind === 'issued') {
        if (options.identity) {
          const issued = await options.identity.issueVerification({
            userId: created.user.id,
            rawEmail: canon.normalized,
            canonicalEmail: canon.canonical
          });
          const verifyUrl = `${baseAppUrl}/verify-email?token=${encodeURIComponent(issued.token)}`;
          sendAsyncEmail({
            to: canon.normalized,
            subject: 'Verify your Wake Protocol email',
            text: `Confirm your email to unlock wallet linking, trading, billing, and password recovery: ${verifyUrl}`,
            html: `<p>Confirm your email to unlock trading, billing, and wallet features:</p><p><a href="${escapeHtml(verifyUrl)}">Verify Email</a></p>`,
            idempotencyKey: `verify-${created.user.id}-${issued.expiresAt.getTime()}`
          });
        }
      }
      return reply.code(202).send(UNIFORM_SIGNUP_ACCEPTED);
    } catch(e) {
      if (isNamedError(e, Argon2OverloadedError, 'Argon2OverloadedError')) {
        reply.header('Retry-After', 2);
        return reply.code(503).send({ error: 'Service Busy', code: 'auth_overloaded' });
      }
      if(isNamedError(e,EmailAlreadyRegisteredError,'EmailAlreadyRegisteredError')) {
        await handleExistingAccountSignup(canon.normalized, p.data.password);
        return reply.code(202).send(UNIFORM_SIGNUP_ACCEPTED);
      }
      throw e;
    }
  });
  app.post('/v1/auth/login',async(request,reply)=>{
    const p=login.safeParse(request.body);
    if(!p.success) return reply.code(400).send({error:'Bad Request',message:'Invalid login payload'});
    let canon;
    try { canon=canonicalizeEmail(p.data.email); }
    catch { return reply.code(400).send({error:'Bad Request',message:'Invalid email format'}); }

    try {
      const matched = options.identity ? await options.identity.findByCanonical(canon.canonical) : null;
      const loginEmail = matched?.rawEmail ?? canon.normalized;
      const result = await store.login(loginEmail,p.data.password,{ip:request.ip,userAgent:request.headers['user-agent']});
      if (result.kind === 'issued' && options.identity) {
        const verifiedAt = matched?.emailVerifiedAt ?? await options.identity.getVerificationTimestamp(result.user.id);
        return admission(reply, { ...result, user: { ...result.user, emailVerifiedAt: verifiedAt } });
      }
      return admission(reply, result);
    } catch (e) {
      if (isNamedError(e, Argon2OverloadedError, 'Argon2OverloadedError')) {
        reply.header('Retry-After', 2);
        return reply.code(503).send({ error: 'Service Busy', code: 'auth_overloaded' });
      }
      throw e;
    }
  });
  app.post('/v1/auth/verify-email', async (request, reply) => {
    const p = verifyEmailSchema.safeParse(request.body);
    if (!p.success) return reply.code(400).send({ error: 'Bad Request', message: 'Invalid verification token' });
    if (!options.identity) return reply.code(503).send({ error: 'Email verification service unavailable' });
    const verified = await options.identity.verifyEmail(p.data.token);
    if (!verified.verified || !verified.userId) {
      return reply.code(400).send({ error: 'Invalid or expired verification token', code: 'verification_token_invalid' });
    }
    await options.sessionCache?.invalidateUser(verified.userId);
    return reply.send({ ok: true, verified: true });
  });
  app.post('/v1/auth/resend-verification', async (request, reply) => {
    const scope = requireUser(request, reply);
    if (!scope || request.principal?.kind !== 'user') return;
    if (!options.identity) return reply.code(503).send({ error: 'Email verification service unavailable' });
    if (isUserEmailVerified(request.principal.user)) {
      return reply.send({ ok: true, alreadyVerified: true });
    }
    let canon;
    try { canon = canonicalizeEmail(request.principal.user.email); }
    catch { return reply.code(400).send({ error: 'Invalid account email' }); }
    const issued = await options.identity.issueVerification({
      userId: scope.userId,
      rawEmail: canon.normalized,
      canonicalEmail: canon.canonical
    });
    const verifyUrl = `${baseAppUrl}/verify-email?token=${encodeURIComponent(issued.token)}`;
    sendAsyncEmail({
      to: canon.normalized,
      subject: 'Verify your Wake Protocol email',
      text: `Confirm your email to unlock wallet linking, trading, billing, and password recovery: ${verifyUrl}`,
      html: `<p>Confirm your email to unlock trading, billing, and wallet features:</p><p><a href="${escapeHtml(verifyUrl)}">Verify Email</a></p>`,
      idempotencyKey: `verify-${scope.userId}-${issued.expiresAt.getTime()}`
    });
    return reply.send({ ok: true, sent: true });
  });
  app.post('/v1/auth/forgot-password', async (request, reply) => {
    const p = forgotPasswordSchema.safeParse(request.body);
    if (!p.success) return reply.code(400).send({ error: 'Bad Request', message: 'Invalid email payload' });
    let canon;
    try { canon = canonicalizeEmail(p.data.email); }
    catch { return reply.code(400).send({ error: 'Bad Request', message: 'Invalid email format' }); }

    if (options.identity) {
      const reset = await options.identity.issuePasswordReset({
        canonicalOrRawEmail: canon.canonical,
        ip: request.ip
      });
      if (reset.eligible && reset.email && reset.token) {
        const resetUrl = `${baseAppUrl}/reset-password?token=${encodeURIComponent(reset.token)}`;
        sendAsyncEmail({
          to: reset.email,
          subject: 'Wake Protocol — Password Reset Request',
          text: `Reset your password within 30 minutes using this link: ${resetUrl}`,
          html: `<p>You requested a password reset. This link expires in 30 minutes:</p><p><a href="${escapeHtml(resetUrl)}">Reset Password</a></p>`,
          idempotencyKey: `pwreset-${reset.userId}-${Date.now()}`
        });
      }
    }
    return reply.code(202).send(UNIFORM_FORGOT_PASSWORD_ACCEPTED);
  });
  app.post('/v1/auth/reset-password', async (request, reply) => {
    const p = resetPasswordSchema.safeParse(request.body);
    if (!p.success) return reply.code(400).send({ error: 'Bad Request', message: 'Invalid password reset payload' });
    if (!options.identity) return reply.code(503).send({ error: 'Password reset service unavailable' });
    try {
      const res = await options.identity.resetPassword({
        token: p.data.token,
        newPassword: p.data.password,
        ip: request.ip
      });
      if (!res.succeeded || !res.userId) {
        return reply.code(400).send({ error: 'Invalid, expired, or ineligible reset token', code: 'reset_token_invalid' });
      }
      await options.sessionCache?.invalidateUser(res.userId);
      reply.clearCookie(SESSION_COOKIE, { path: '/' });
      reply.clearCookie(CSRF_COOKIE, { path: '/' });
      return reply.send({ ok: true, message: 'Password updated. Sign in with your new password.' });
    } catch (e) {
      if (isNamedError(e, Argon2OverloadedError, 'Argon2OverloadedError')) {
        reply.header('Retry-After', 2);
        return reply.code(503).send({ error: 'Service Busy', code: 'auth_overloaded' });
      }
      throw e;
    }
  });
  app.post('/v1/auth/logout',async(request,reply)=>{
    const token=request.cookies[SESSION_COOKIE];
    if(token) {
      await store.revokeSession(token,{ip:request.ip});
      await options.sessionCache?.invalidateToken(token);
    }
    reply.clearCookie(SESSION_COOKIE,{path:'/'}); reply.clearCookie(CSRF_COOKIE,{path:'/'});
    return reply.send({ok:true});
  });
  app.post('/v1/auth/logout-all',async(request,reply)=>{
    const scope=requireUser(request,reply);
    if(!scope) return;
    const token=request.cookies[SESSION_COOKIE];
    if(!token) return reply.code(401).send({error:'Unauthorized'});
    try { await store.revokeAllSessions(token); }
    catch(e) { if(isNamedError(e,AuthSessionRequiredError,'AuthSessionRequiredError')) return reply.code(401).send({error:'Unauthorized'}); throw e; }
    await options.sessionCache?.invalidateUser(scope.userId);
    reply.clearCookie(SESSION_COOKIE,{path:'/'}); reply.clearCookie(CSRF_COOKIE,{path:'/'});
    return reply.send({ok:true});
  });
  app.post('/v1/auth/password',async(request,reply)=>{
    const scope=requireUser(request,reply);
    if(!scope) return;
    const p=z.object({password}).safeParse(request.body),token=request.cookies[SESSION_COOKIE];
    if(!p.success) return reply.code(400).send({error:'Bad Request'});
    if(!token) return reply.code(401).send({error:'Unauthorized'});
    try { await store.changePassword(token,p.data.password); }
    catch(e) { if(isNamedError(e,AuthSessionRequiredError,'AuthSessionRequiredError')) return reply.code(401).send({error:'Unauthorized'}); throw e; }
    await options.sessionCache?.invalidateUser(scope.userId);
    reply.clearCookie(SESSION_COOKIE,{path:'/'}); reply.clearCookie(CSRF_COOKIE,{path:'/'});
    return reply.send({ok:true});
  });
  app.get('/v1/auth/me',async(request,reply)=>{
    if(!requireUser(request,reply)) return;
    const token=request.cookies[SESSION_COOKIE];
    const p=token ? await store.profile(token) : null;
    if(!p) return reply.code(401).send({error:'Unauthorized'});
    return reply.send({user:publicUser(p.user),wallets:p.wallets.map(w=>({chainKind:w.chainKind,address:w.address,verifiedAt:w.verifiedAt}))});
  });
  app.delete('/v1/auth/wallet',async(request,reply)=>{
    const scope=requireUser(request,reply);
    if(!scope) return;
    if (request.principal?.kind !== 'user' || !isUserEmailVerified(request.principal.user)) {
      return reply.code(403).send({ error: 'Email verification required', code: 'email_verification_required' });
    }
    const p=wallet.safeParse(request.body),token=request.cookies[SESSION_COOKIE];
    if(!p.success) return reply.code(400).send({error:'Bad Request'});
    if(!token) return reply.code(401).send({error:'Unauthorized'});
    try {
      const removed=await store.unlinkWallet(token,{...p.data,address:normaliseAddress(p.data.chainKind,p.data.address)});
      await options.sessionCache?.invalidateUser(scope.userId);
      return reply.send({removed});
    }
    catch(e) { if((e as {code?:string}).code==='28000') return reply.code(401).send({error:'Unauthorized'}); throw e; }
  });
  app.post('/v1/auth/wallet/nonce',async(request,reply)=>{
    const p=wallet.safeParse(request.body);
    if(!p.success) return reply.code(400).send({error:'Bad Request',message:'Invalid nonce payload'});
    const origin=typeof request.headers.origin==='string' ? request.headers.origin : options.uri;
    if(!originSet.has(origin)) return reply.code(403).send({error:'Forbidden origin'});
    const uri=origin,domain=new URL(uri).host,address=normaliseAddress(p.data.chainKind,p.data.address),nonce=generateNonce();
    const message=buildSignInMessage({domain,uri,address,nonce,issuedAt:new Date().toISOString(),chainKind:p.data.chainKind});
    // Bind full issued message and session/link intent. A challenge minted under one
    // session cannot later be spent linking to another account or logging in anonymously.
    await redis.set(`swat:siwe:${nonce}`,JSON.stringify({chainKind:p.data.chainKind,address,domain,uri,message,
      sessionId:request.principal?.kind==='user' ? request.principal.sessionId : null}),'EX',NONCE_TTL_SECONDS);
    return reply.send({nonce,message,expiresAt:new Date(Date.now()+NONCE_TTL_SECONDS*1000).toISOString()});
  });
  app.post('/v1/auth/wallet/verify',async(request,reply)=>{
    const p=verify.safeParse(request.body);
    if(!p.success) return reply.code(400).send({error:'Bad Request',message:'Invalid verify payload'});
    const address=normaliseAddress(p.data.chainKind,p.data.address);
    const nonce=p.data.message.split('\n').find(l=>l.startsWith('Nonce: '))?.slice(7).trim();
    if(!nonce || !/^[a-f0-9]{32}$/.test(nonce)) return reply.code(400).send({error:'Bad Request',message:'Missing nonce'});
    const raw=await redis.getdel(`swat:siwe:${nonce}`);
    if(!raw) return reply.code(410).send({error:'Nonce expired or already used'});
    let b: {chainKind:string;address:string;domain:string;uri:string;message:string;sessionId:string|null};
    try { b=JSON.parse(raw); } catch { return reply.code(401).send({error:'Invalid signature'}); }
    const currentSession=request.principal?.kind==='user' ? request.principal.sessionId : null;
    if(!b || b.chainKind!==p.data.chainKind || b.address!==address || b.message!==p.data.message
      || !originSet.has(b.uri) || new URL(b.uri).host!==b.domain || b.sessionId!==currentSession
      || request.headers.origin!==undefined && request.headers.origin!==b.uri)
      return reply.code(401).send({error:'Invalid signature'});
    const result=await verifySignInSignature({...p.data,address,expectedNonce:nonce,expectedDomain:b.domain,expectedUri:b.uri});
    if(!result.ok) {
      await store.walletFailure({chainKind:p.data.chainKind,address},{ip:request.ip});
      return reply.code(401).send({error:'Invalid signature'});
    }
    if(request.principal?.kind==='user') {
      if (!isUserEmailVerified(request.principal.user)) {
        return reply.code(403).send({ error: 'Email verification required before linking a wallet', code: 'email_verification_required' });
      }
      const token=request.cookies[SESSION_COOKIE];
      if(!token) return reply.code(401).send({error:'Unauthorized'});
      try {
        const w=await store.linkWallet(token,{chainKind:p.data.chainKind,address},{ip:request.ip});
        await options.sessionCache?.invalidateUser(request.principal.user.id);
        return reply.send({wallet:{chainKind:w.chainKind,address:w.address,verifiedAt:w.verifiedAt}});
      } catch(e) {
        if(isNamedError(e,WalletAlreadyLinkedError,'WalletAlreadyLinkedError')) return reply.code(409).send({error:'Wallet already linked to another account'});
        if((e as {code?:string}).code==='28000') return reply.code(401).send({error:'Unauthorized'});
        throw e;
      }
    }
    return admission(reply,await store.walletLogin({chainKind:p.data.chainKind,address},{ip:request.ip,userAgent:request.headers['user-agent']}),200,true);
  });
}
