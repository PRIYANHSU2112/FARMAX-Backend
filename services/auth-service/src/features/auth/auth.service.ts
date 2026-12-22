import { createHash } from 'node:crypto';

import {
  BadRequestError,
  ConflictError,
  ForbiddenError,
  RateLimitError,
  UnauthorizedError,
} from '@farmx/common/errors';
import type { AuthUser } from '@farmx/common/types';
import type { Tx } from '@farmx/database';
import type { Cradle } from '@fastify/awilix';

import type { RotateOptions } from '../sessions/index.js';
import { ACCESS_TOKEN_TTL_SECONDS } from '../tokens/index.js';
import type { LoginUserRecord } from '../users/index.js';
import type { AuthEventInput } from './auth.repository.js';
import {
  type AdminLoginResult,
  type AuthTokens,
  type AuthUserSummary,
  type LoginApp,
  MFA_CHALLENGE_TTL_SECONDS,
  type MfaEnrollmentResponse,
  type OtpSendResult,
  type RequestMeta,
  STAFF_INVITE_TTL_SECONDS,
  type TotpConfirmResult,
  type TotpEnrollment,
} from './auth.types.js';

type Deps = Pick<
  Cradle,
  | 'config'
  | 'logger'
  | 'authRepository'
  | 'credentialsService'
  | 'otpService'
  | 'mfaService'
  | 'usersService'
  | 'accessService'
  | 'sessionsService'
  | 'tokensService'
  | 'smsSender'
  | 'emailSender'
  | 'runInTransaction'
>;

/** Generic messages: never reveal whether an account exists or which factor failed. */
const INVALID_CREDENTIALS = 'Invalid credentials';
const INVALID_CODE = 'Invalid or expired code';
const INVALID_REFRESH = 'Invalid or expired refresh token';
const PASSWORD_LOGIN_TYPES = new Set(['INTERNAL', 'VENDOR']);
const ENROLMENT_SESSION_SECONDS = 15 * 60;

const mask = (identifier: string): string =>
  identifier.includes('@')
    ? identifier.replace(/^(.).*(@.*)$/, '$1***$2')
    : identifier.replace(/^(.{3}).*(.{4})$/, '$1******$2');

const isUsable = (user: LoginUserRecord): boolean =>
  user.deletedAt === null && user.status === 'ACTIVE';

/** OTP login: one account type per app (D-67 driver, D-81 vet). */
const USER_TYPE_OF_APP = {
  CUSTOMER: 'CUSTOMER',
  DRIVER: 'LOGISTICS_PARTNER',
  VET: 'VET',
} as const satisfies Record<LoginApp, LoginUserRecord['userType']>;

const appMatches = (user: LoginUserRecord, app: LoginApp): boolean =>
  user.userType === USER_TYPE_OF_APP[app];

/** Apps that create the account on the first verified OTP (the driver app never does). */
const SELF_SIGNUP_APPS = new Set<LoginApp>(['CUSTOMER', 'VET']);

const SMS_APP_NAME: Record<LoginApp, string> = { CUSTOMER: '', DRIVER: 'Driver ', VET: 'Vet ' };

/** PENDING_DELETION gets its own reason: the app offers "Restore my account" (recovery flow). */
const inactiveError = (user: LoginUserRecord): ForbiddenError =>
  user.status === 'PENDING_DELETION'
    ? new ForbiddenError(
        'This account is scheduled for deletion. Restore it with account recovery.',
        {
          details: { reason: 'ACCOUNT_PENDING_DELETION' },
        },
      )
    : new ForbiddenError('This account is not active');

/**
 * Public API of the auth feature: customer OTP login, admin password + TOTP MFA login, refresh
 * rotation, logout, password reset/change and MFA enrolment. Every step writes an auth event.
 */
export class AuthService {
  private readonly deps: Deps;

  constructor(deps: Deps) {
    this.deps = deps;
  }

  // ── Customer: mobile + OTP ───────────────────────────────────────────────────────────────

  /**
   * Always the same response (no account enumeration). Rate limits run in the route. The SMS is
   * only sent when the phone may sign in to that app (D-67): the farmer app for a new phone or a
   * customer, the driver app for an existing logistics partner; otherwise the cooldown still runs.
   */
  async sendLoginOtp(phone: string, app: LoginApp, meta: RequestMeta): Promise<OtpSendResult> {
    const existing = await this.deps.usersService.findByPhone(phone);
    const deliver = existing === null ? SELF_SIGNUP_APPS.has(app) : appMatches(existing, app);
    const result = await this.deps.otpService.issue('login', phone, (code) =>
      deliver
        ? this.deps.smsSender.send(
            phone,
            `${code} is your FarmX ${SMS_APP_NAME[app]}login code. Valid for 5 minutes. Do not share it.`,
          )
        : Promise.resolve(),
    );
    await this.event({
      type: 'OTP_SENT',
      success: true,
      identifier: mask(phone),
      ...this.metaOf(meta),
      metadata: { purpose: 'login', app, delivered: deliver },
    });
    return { sent: true, ...result };
  }

  async verifyLoginOtp(
    phone: string,
    code: string,
    app: LoginApp,
    meta: RequestMeta,
  ): Promise<AuthTokens> {
    const outcome = await this.deps.otpService.verify('login', phone, code);
    if (outcome !== 'ok') {
      await this.event({
        type: 'OTP_FAILED',
        success: false,
        identifier: mask(phone),
        reason: outcome,
        ...this.metaOf(meta),
      });
      throw new UnauthorizedError(INVALID_CODE);
    }
    // The account must belong to the app: the farmer app never logs in (or creates) on a phone of
    // another account type, the driver app never creates an account. Both get the same generic
    // error, so the account type is never revealed (D-67). Staff use password + MFA.
    const existing = await this.deps.usersService.findByPhone(phone);
    const mismatch = existing === null ? !SELF_SIGNUP_APPS.has(app) : !appMatches(existing, app);
    if (mismatch) await this.appMismatch(existing?.id ?? null, phone, app, meta);
    const { user, created } = await this.deps.usersService.findOrCreateByVerifiedPhone(
      phone,
      app === 'VET' ? 'VET' : 'CUSTOMER',
    );
    // A concurrent sign-up from the other app may have won the phone (unique): same generic error.
    if (!appMatches(user, app)) await this.appMismatch(user.id, phone, app, meta);
    if (!isUsable(user)) {
      await this.event({
        type: 'LOGIN_FAILED',
        success: false,
        userId: user.id,
        reason: 'inactive',
        ...this.metaOf(meta),
      });
      throw inactiveError(user);
    }
    await this.event({
      type: 'OTP_VERIFIED',
      success: true,
      userId: user.id,
      ...this.metaOf(meta),
    });
    const tokens = await this.startSession(user, meta, null);
    return created ? { ...tokens, isNewUser: true } : tokens;
  }

  /** Wrong app for this phone: the generic code error, so the account type is never revealed. */
  private async appMismatch(
    userId: string | null,
    phone: string,
    app: LoginApp,
    meta: RequestMeta,
  ): Promise<never> {
    await this.event({
      type: 'LOGIN_FAILED',
      success: false,
      userId,
      identifier: userId === null ? mask(phone) : null,
      reason: 'app_mismatch',
      ...this.metaOf(meta),
      metadata: { app },
    });
    throw new UnauthorizedError(INVALID_CODE);
  }

  // ── Admin: email/username + password (+ TOTP) ────────────────────────────────────────────

  async adminLogin(
    identifier: string,
    password: string,
    meta: RequestMeta,
  ): Promise<AdminLoginResult> {
    const found = await this.deps.usersService.findLoginUser(identifier);
    const candidate = found !== null && PASSWORD_LOGIN_TYPES.has(found.userType) ? found : null;
    const check = await this.deps.credentialsService.verifyPassword(
      candidate?.id ?? null,
      password,
    );

    if (!check.ok || candidate === null) {
      const reason = check.ok ? 'bad_password' : check.reason;
      await this.event({
        type: reason === 'locked' ? 'ACCOUNT_LOCKED' : 'LOGIN_FAILED',
        success: false,
        userId: candidate?.id ?? null,
        identifier: candidate === null ? mask(identifier) : null,
        reason,
        ...this.metaOf(meta),
      });
      if (reason === 'locked')
        throw new ForbiddenError(
          'Account temporarily locked after repeated failures. Try again later.',
        );
      throw new UnauthorizedError(INVALID_CREDENTIALS);
    }
    if (!isUsable(candidate)) {
      await this.event({
        type: 'LOGIN_FAILED',
        success: false,
        userId: candidate.id,
        reason: 'inactive',
        ...this.metaOf(meta),
      });
      throw inactiveError(candidate);
    }

    const [access, hasTotp] = await Promise.all([
      this.deps.accessService.getUserAccess(candidate.id),
      this.deps.mfaService.hasActiveTotp(candidate.id),
    ]);
    if (hasTotp) {
      const challengeId = await this.deps.mfaService.createChallenge({
        userId: candidate.id,
        meta,
      });
      return {
        status: 'mfa_required',
        challengeId,
        // D-79 #6: vendor users with a phone may get the code by SMS instead.
        methods:
          candidate.userType === 'VENDOR' && candidate.phone !== null
            ? ['totp', 'sms', 'recovery_code']
            : ['totp', 'recovery_code'],
        expiresIn: MFA_CHALLENGE_TTL_SECONDS,
      };
    }
    // MFA is opt-in unless MFA_ENFORCED: without an authenticator, go straight to a full session.
    if (this.mfaMandatory(candidate.mfaRequired || access.mfaRequired))
      return this.enrolmentOnly(candidate, access.roles, meta);
    return this.startSession(candidate, meta, null);
  }

  async verifyMfa(
    challengeId: string,
    input: { code?: string; recoveryCode?: string; sms?: boolean },
    meta: RequestMeta,
  ): Promise<AuthTokens> {
    const { mfaService } = this.deps;
    const challenge = await mfaService.readChallenge(challengeId);
    if (challenge === null) throw new UnauthorizedError('MFA challenge expired; log in again');

    const passed =
      input.sms === true
        ? (await this.deps.otpService.verify('mfa_sms', challengeId, input.code ?? '')) === 'ok'
        : await mfaService.verify(challenge.userId, input);
    if (!passed) {
      await mfaService.failChallenge(challengeId);
      await this.event({
        type: 'MFA_FAILED',
        success: false,
        userId: challenge.userId,
        ...this.metaOf(meta),
      });
      throw new UnauthorizedError(INVALID_CODE);
    }
    if (!(await mfaService.consumeChallenge(challengeId)))
      throw new UnauthorizedError('MFA challenge already used');

    const user = await this.deps.usersService.findLoginUserById(challenge.userId);
    if (user === null || !isUsable(user)) throw new ForbiddenError('This account is not active');
    await this.event({
      type: 'MFA_SUCCESS',
      success: true,
      userId: user.id,
      ...this.metaOf(meta),
      metadata: {
        method:
          input.recoveryCode !== undefined ? 'recovery_code' : input.sms === true ? 'sms' : 'totp',
      },
    });
    // The device recorded at password time is the one completing MFA.
    return this.startSession(
      user,
      { ...challenge.meta, ip: meta.ip, userAgent: meta.userAgent },
      new Date(),
    );
  }

  /**
   * D-79 #6: SMS code for an open MFA challenge, VENDOR accounts with a mobile number only (field
   * staff without an authenticator). Staff keep the authenticator. 429 inside the 30 s cooldown.
   */
  async sendMfaSms(
    challengeId: string,
    meta: RequestMeta,
  ): Promise<{ sent: true; phone: string; expiresIn: number; resendAfter: number }> {
    const challenge = await this.deps.mfaService.readChallenge(challengeId);
    if (challenge === null) throw new UnauthorizedError('MFA challenge expired; log in again');
    const user = await this.deps.usersService.findLoginUserById(challenge.userId);
    if (user === null || user.userType !== 'VENDOR' || user.phone === null)
      throw new ForbiddenError(
        'SMS codes are available to vendor accounts with a mobile number only',
      );
    const phone = user.phone;
    const result = await this.deps.otpService.issue('mfa_sms', challengeId, (code) =>
      this.deps.smsSender.send(
        phone,
        `${code} is your FarmX vendor portal sign-in code. Valid for 5 minutes. Do not share it.`,
      ),
    );
    await this.event({
      type: 'OTP_SENT',
      success: true,
      userId: user.id,
      ...this.metaOf(meta),
      metadata: { purpose: 'mfa_sms' },
    });
    return { sent: true, phone: mask(phone), ...result };
  }

  // ── Tokens ───────────────────────────────────────────────────────────────────────────────

  /** D-71 wallet-service referral check (internal route): latest device hashes of a user. */
  recentDeviceHashes(userId: string): Promise<string[]> {
    return this.deps.authRepository.recentDeviceHashes(userId);
  }

  /** Deletes credentials, password history, MFA factors / codes and devices (account purge). */
  purgeUserData(userId: string, tx: Tx): Promise<void> {
    return this.deps.authRepository.purgeUser(userId, tx);
  }

  async refresh(
    refreshToken: string,
    meta: RequestMeta,
    options: RotateOptions = {},
  ): Promise<AuthTokens> {
    const result = await this.deps.sessionsService.rotate(refreshToken, meta, options);
    if (!result.ok) {
      if (result.reason === 'reused') {
        this.deps.logger.warn(
          { userId: result.userId },
          'refresh token reuse detected; session family revoked',
        );
        await this.event({
          type: 'TOKEN_REUSE_DETECTED',
          success: false,
          userId: result.userId ?? null,
          sessionId: result.sessionId ?? null,
          ...this.metaOf(meta),
        });
      }
      throw new UnauthorizedError(INVALID_REFRESH);
    }
    const user = await this.deps.usersService.findLoginUserById(result.userId);
    if (user === null || !isUsable(user)) {
      await this.deps.sessionsService.revokeSession(result.sessionId, 'USER_SUSPENDED');
      throw new UnauthorizedError(INVALID_REFRESH);
    }
    const access = await this.deps.accessService.getUserAccess(user.id);
    const issued = this.deps.tokensService.issueAccessToken({
      userId: user.id,
      sessionId: result.sessionId,
      userType: user.userType,
      roles: access.roles,
      scope: 'full',
    });
    await this.event({
      type: 'TOKEN_REFRESHED',
      success: true,
      userId: user.id,
      sessionId: result.sessionId,
      ...this.metaOf(meta),
    });
    return {
      status: 'authenticated',
      tokenType: 'Bearer',
      accessToken: issued.accessToken,
      expiresIn: issued.expiresIn,
      refreshToken: result.refreshToken,
      refreshExpiresAt: result.absoluteExpiresAt.toISOString(),
      user: this.summary(user, access.roles),
    };
  }

  /** Ends this session: refresh token dead, this access token blacklisted at once. */
  async logout(user: AuthUser, meta: RequestMeta): Promise<void> {
    await Promise.all([
      this.deps.sessionsService.blacklistAccessToken(user.jti, user.expiresAt),
      this.deps.sessionsService.revokeSession(user.sessionId, 'LOGOUT'),
    ]);
    await this.event({
      type: 'LOGOUT',
      success: true,
      userId: user.id,
      sessionId: user.sessionId,
      ...this.metaOf(meta),
    });
  }

  async logoutAll(user: AuthUser, meta: RequestMeta): Promise<{ revokedSessions: number }> {
    const ids = await this.deps.sessionsService.revokeAllForUser(user.id, 'LOGOUT_ALL');
    await Promise.all([
      this.deps.sessionsService.publishRevocations(ids),
      this.deps.sessionsService.blacklistAccessToken(user.jti, user.expiresAt),
    ]);
    await this.event({
      type: 'LOGOUT_ALL',
      success: true,
      userId: user.id,
      ...this.metaOf(meta),
      metadata: { revokedSessions: ids.length },
    });
    return { revokedSessions: ids.length };
  }

  // ── Passwords ────────────────────────────────────────────────────────────────────────────

  /** Same response whether or not the account exists. Code by SMS (phone) or email. */
  async forgotPassword(identifier: string, meta: RequestMeta): Promise<{ sent: true }> {
    const user = await this.deps.usersService.findLoginUser(identifier);
    if (user !== null && PASSWORD_LOGIN_TYPES.has(user.userType) && isUsable(user)) {
      const deliver = async (code: string) => {
        const text = `${code} is your FarmX password reset code. Valid for 5 minutes. If you did not ask for it, ignore this message.`;
        if (user.phone !== null) await this.deps.smsSender.send(user.phone, text);
        else if (user.email !== null)
          await this.deps.emailSender.send(user.email, 'FarmX password reset', text);
      };
      try {
        await this.deps.otpService.issue('pwd_reset', user.id, deliver);
      } catch (error) {
        // Cooldown hits are swallowed so the response stays identical for every identifier.
        this.deps.logger.info({ err: error, userId: user.id }, 'password reset code not sent');
      }
      await this.event({
        type: 'PASSWORD_RESET_REQUESTED',
        success: true,
        userId: user.id,
        ...this.metaOf(meta),
      });
    }
    return { sent: true };
  }

  async resetPassword(
    identifier: string,
    code: string,
    newPassword: string,
    meta: RequestMeta,
  ): Promise<void> {
    const user = await this.deps.usersService.findLoginUser(identifier);
    const outcome =
      user === null ? 'invalid' : await this.deps.otpService.verify('pwd_reset', user.id, code);
    if (
      user === null ||
      outcome !== 'ok' ||
      !PASSWORD_LOGIN_TYPES.has(user.userType) ||
      !isUsable(user)
    ) {
      await this.event({
        type: 'PASSWORD_RESET',
        success: false,
        userId: user?.id ?? null,
        reason: outcome,
        ...this.metaOf(meta),
      });
      throw new BadRequestError(INVALID_CODE);
    }
    await this.replacePassword(user, newPassword, 'PASSWORD_CHANGED', undefined);
    await this.event({
      type: 'PASSWORD_RESET',
      success: true,
      userId: user.id,
      ...this.metaOf(meta),
    });
  }

  // ── Warehouse staff invitations (D-56) ───────────────────────────────────────────────────

  /**
   * Emails a 48 h invitation code to a PENDING staff account. Returns false when delivery failed
   * (the account and its role stay; the inviter can resend). 429 inside the resend cooldown.
   */
  async sendStaffInvitation(
    user: {
      id: string;
      email: string | null;
      fullName: string;
    },
    portal: 'Warehouse' | 'Vendor' = 'Warehouse',
  ): Promise<boolean> {
    const { email } = user;
    if (email === null) return false;
    const deliver = async (code: string) => {
      const text = [
        `Hello ${user.fullName},`,
        `You have been invited to the FarmX ${portal} portal. Your invitation code is ${code}.`,
        'It is valid for 48 hours. Open the portal, choose "Accept invitation", enter this email and the code, and set your password.',
        'If you did not expect this invitation, ignore this message.',
      ].join('\n\n');
      await this.deps.emailSender.send(email, `Your FarmX ${portal} invitation`, text);
    };
    try {
      await this.deps.otpService.issue('staff_invite', user.id, deliver, STAFF_INVITE_TTL_SECONDS);
    } catch (error) {
      if (error instanceof RateLimitError) throw error;
      this.deps.logger.warn({ err: error, userId: user.id }, 'staff invitation not delivered');
      return false;
    }
    await this.event({ type: 'OTP_SENT', success: true, userId: user.id, reason: 'staff_invite' });
    return true;
  }

  /**
   * Accept a warehouse invitation: the emailed code proves the address; the account gets its
   * first password and becomes ACTIVE. Same 400 for an unknown email, a wrong code or an account
   * that is not a pending invitation (never reveals which).
   */
  async acceptStaffInvitation(
    email: string,
    code: string,
    newPassword: string,
    meta: RequestMeta,
  ): Promise<void> {
    const user = await this.deps.usersService.findLoginUser(email);
    const pending =
      user !== null &&
      (user.userType === 'INTERNAL' || user.userType === 'VENDOR') &&
      user.deletedAt === null &&
      user.status === 'PENDING_VERIFICATION';
    const outcome = pending
      ? await this.deps.otpService.verify('staff_invite', user.id, code)
      : 'invalid';
    if (!pending || outcome !== 'ok') {
      await this.event({
        type: 'OTP_FAILED',
        success: false,
        userId: user?.id ?? null,
        identifier: user === null ? mask(email) : null,
        reason: `staff_invite_${outcome}`,
        ...this.metaOf(meta),
      });
      throw new BadRequestError(INVALID_CODE);
    }
    const lowered = email.trim().toLowerCase();
    const hash = await this.deps.credentialsService.hashNewPassword(
      newPassword,
      [lowered, lowered.split('@')[0] ?? '', user.fullName].filter((v) => v !== ''),
      'newPassword',
    );
    await this.deps.runInTransaction(async (tx) => {
      await this.deps.credentialsService.setInvitedPassword(user.id, hash, tx);
      await this.deps.usersService.activateInvitedStaff(user.id, tx);
    });
    await this.event({
      type: 'PASSWORD_CHANGED',
      success: true,
      userId: user.id,
      reason: 'invitation_accepted',
      ...this.metaOf(meta),
    });
  }

  /** Needs the current password; ends every OTHER session of the user. */
  async changePassword(
    caller: AuthUser,
    currentPassword: string,
    newPassword: string,
    meta: RequestMeta,
  ): Promise<void> {
    const user = await this.deps.usersService.findLoginUserById(caller.id);
    if (user === null) throw new UnauthorizedError();
    const check = await this.deps.credentialsService.verifyPassword(user.id, currentPassword);
    if (!check.ok) {
      await this.event({
        type: 'PASSWORD_CHANGED',
        success: false,
        userId: user.id,
        reason: check.reason,
        ...this.metaOf(meta),
      });
      if (check.reason === 'no_credential')
        throw new BadRequestError('This account signs in with a one-time code and has no password');
      throw new UnauthorizedError('Current password is incorrect');
    }
    if (currentPassword === newPassword)
      throw new BadRequestError('The new password must differ from the current one');
    await this.replacePassword(user, newPassword, 'PASSWORD_CHANGED', caller.sessionId);
    await this.event({
      type: 'PASSWORD_CHANGED',
      success: true,
      userId: user.id,
      ...this.metaOf(meta),
    });
  }

  // ── MFA enrolment (self-service) ─────────────────────────────────────────────────────────

  async startTotpEnrollment(caller: AuthUser): Promise<TotpEnrollment> {
    const user = await this.deps.usersService.findLoginUserById(caller.id);
    if (user === null) throw new UnauthorizedError();
    return this.deps.mfaService.startEnrollment(
      user.id,
      user.email ?? user.username ?? user.phone ?? user.id,
    );
  }

  /** Confirms the authenticator; an enrolment-only caller gets a full session in exchange. */
  async confirmTotpEnrollment(
    caller: AuthUser,
    code: string,
    meta: RequestMeta,
  ): Promise<TotpConfirmResult> {
    const recoveryCodes = await this.deps.mfaService.confirmEnrollment(caller.id, code);
    if (recoveryCodes === null) {
      await this.event({
        type: 'MFA_FAILED',
        success: false,
        userId: caller.id,
        reason: 'enrolment_code',
        ...this.metaOf(meta),
      });
      throw new BadRequestError(INVALID_CODE);
    }
    await this.event({
      type: 'MFA_ENROLLED',
      success: true,
      userId: caller.id,
      ...this.metaOf(meta),
    });
    if (caller.scope === 'full') return { recoveryCodes };

    await this.deps.sessionsService.revokeSession(caller.sessionId, 'LOGOUT');
    const user = await this.deps.usersService.findLoginUserById(caller.id);
    if (user === null || !isUsable(user)) throw new ForbiddenError('This account is not active');
    return { recoveryCodes, tokens: await this.startSession(user, meta, new Date()) };
  }

  /** Removes the authenticator after a valid code. Refused when MFA is mandatory. */
  async disableTotp(caller: AuthUser, code: string, meta: RequestMeta): Promise<void> {
    const [user, access] = await Promise.all([
      this.deps.usersService.findLoginUserById(caller.id),
      this.deps.accessService.getUserAccess(caller.id),
    ]);
    if (user === null) throw new UnauthorizedError();
    if (this.mfaMandatory(user.mfaRequired || access.mfaRequired))
      throw new ConflictError('MFA is mandatory for this account');
    if (!(await this.deps.mfaService.verify(user.id, { code })))
      throw new BadRequestError(INVALID_CODE);
    await this.deps.mfaService.disable(user.id);
    await this.event({ type: 'MFA_REMOVED', success: true, userId: user.id, ...this.metaOf(meta) });
  }

  // ── Internals ────────────────────────────────────────────────────────────────────────────

  /** The account/role `mfaRequired` flags only bite when MFA_ENFORCED is on (opt-in otherwise). */
  private mfaMandatory(flagged: boolean): boolean {
    return this.deps.config.MFA_ENFORCED && flagged;
  }

  /** Hash outside the transaction (slow), then swap the password and end sessions atomically. */
  private async replacePassword(
    user: LoginUserRecord,
    newPassword: string,
    reason: 'PASSWORD_CHANGED',
    keepSessionId: string | undefined,
  ): Promise<void> {
    const { credentialsService, sessionsService, usersService } = this.deps;
    const personal = [user.email, user.email?.split('@')[0], user.phone, user.username].filter(
      (v): v is string => typeof v === 'string' && v !== '',
    );
    const [hash] = await Promise.all([
      credentialsService.hashNewPassword(newPassword, personal, 'newPassword'),
      credentialsService.assertNotReused(user.id, newPassword),
    ]);
    const revoked = await this.deps.runInTransaction(async (tx) => {
      await credentialsService.setPassword(user.id, hash, tx);
      await usersService.clearMustChangePassword(user.id, tx);
      return sessionsService.revokeAllForUser(user.id, reason, tx, keepSessionId);
    });
    await sessionsService.publishRevocations(revoked);
  }

  /** Device registry + session + access token. */
  private async startSession(
    user: LoginUserRecord,
    meta: RequestMeta,
    mfaVerifiedAt: Date | null,
  ): Promise<AuthTokens> {
    const { config, accessService, sessionsService, tokensService, usersService } = this.deps;
    const [access, deviceId] = await Promise.all([
      accessService.getUserAccess(user.id),
      this.registerDevice(user, meta),
    ]);

    const isCustomer = user.userType === 'CUSTOMER';
    // D-67: a driver's session lasts one shift (PRD 2.3), then a fresh OTP on the bound device.
    const isDriver = user.userType === 'LOGISTICS_PARTNER';
    // D-81: a vet stays signed in on the device for VET_SESSION_DAYS (refresh rotation).
    const isVet = user.userType === 'VET';
    const idleMinutes = isCustomer
      ? config.CUSTOMER_SESSION_IDLE_DAYS * 24 * 60
      : isDriver
        ? config.DRIVER_SESSION_HOURS * 60
        : isVet
          ? config.VET_SESSION_DAYS * 24 * 60
          : Math.min(
              access.sessionIdleMinutes ?? config.ADMIN_SESSION_IDLE_MINUTES,
              config.ADMIN_SESSION_IDLE_MINUTES,
            );
    const absoluteSeconds = isCustomer
      ? config.CUSTOMER_SESSION_MAX_DAYS * 86_400
      : isDriver
        ? config.DRIVER_SESSION_HOURS * 3_600
        : isVet
          ? config.VET_SESSION_DAYS * 86_400
          : config.ADMIN_SESSION_MAX_HOURS * 3_600;

    const session = await sessionsService.createSession({
      userId: user.id,
      deviceId,
      ip: meta.ip,
      userAgent: meta.userAgent,
      // Activity is only seen at a refresh, and the panel refreshes after its access token ended. So
      // the idle clock of staff starts there: an idle limit as short as the token lifetime must not
      // make every refresh fail (D-65).
      idleSeconds:
        idleMinutes * 60 + (isCustomer || isDriver || isVet ? 0 : ACCESS_TOKEN_TTL_SECONDS),
      absoluteSeconds,
      mfaVerifiedAt,
    });
    const issued = tokensService.issueAccessToken({
      userId: user.id,
      sessionId: session.sessionId,
      userType: user.userType,
      roles: access.roles,
      scope: 'full',
    });
    await Promise.all([
      usersService.recordLogin(user.id, meta.ip, deviceId),
      this.event({
        type: 'LOGIN_SUCCESS',
        success: true,
        userId: user.id,
        sessionId: session.sessionId,
        deviceId,
        ...this.metaOf(meta),
      }),
    ]);
    return {
      status: 'authenticated',
      tokenType: 'Bearer',
      accessToken: issued.accessToken,
      expiresIn: issued.expiresIn,
      refreshToken: session.refreshToken,
      refreshExpiresAt: session.absoluteExpiresAt.toISOString(),
      user: this.summary(user, access.roles),
    };
  }

  /** MFA mandatory but not enrolled: short session, enrolment-only access token, no refresh. */
  private async enrolmentOnly(
    user: LoginUserRecord,
    roles: string[],
    meta: RequestMeta,
  ): Promise<MfaEnrollmentResponse> {
    const session = await this.deps.sessionsService.createSession({
      userId: user.id,
      ip: meta.ip,
      userAgent: meta.userAgent,
      idleSeconds: ENROLMENT_SESSION_SECONDS,
      absoluteSeconds: ENROLMENT_SESSION_SECONDS,
    });
    const issued = this.deps.tokensService.issueAccessToken({
      userId: user.id,
      sessionId: session.sessionId,
      userType: user.userType,
      roles,
      scope: 'mfa_enroll',
    });
    await this.event({
      type: 'LOGIN_SUCCESS',
      success: true,
      userId: user.id,
      sessionId: session.sessionId,
      reason: 'mfa_enrollment_required',
      ...this.metaOf(meta),
    });
    return {
      status: 'mfa_enrollment_required',
      tokenType: 'Bearer',
      accessToken: issued.accessToken,
      expiresIn: issued.expiresIn,
      user: this.summary(user, roles),
    };
  }

  /** Records the device (hash of the client id) and refuses blocked devices. */
  private async registerDevice(user: LoginUserRecord, meta: RequestMeta): Promise<string | null> {
    if (meta.deviceId === undefined) return null;
    const device = await this.deps.authRepository.upsertDevice({
      userId: user.id,
      deviceHash: createHash('sha256').update(meta.deviceId).digest('hex'),
      platform: meta.platform ?? 'OTHER',
      name: meta.deviceName ?? null,
      ip: meta.ip,
    });
    if (device.status === 'BLOCKED') {
      await this.event({
        type: 'DEVICE_LOGIN_BLOCKED',
        success: false,
        userId: user.id,
        deviceId: device.id,
        ...this.metaOf(meta),
      });
      throw new ForbiddenError('This device is blocked for your account');
    }
    if (device.isNew)
      await this.event({
        type: 'NEW_DEVICE',
        success: true,
        userId: user.id,
        deviceId: device.id,
        ...this.metaOf(meta),
      });
    return device.id;
  }

  private summary(user: LoginUserRecord, roles: string[]): AuthUserSummary {
    return {
      id: user.id,
      userType: user.userType,
      fullName: user.fullName,
      roles,
      mustChangePassword: user.mustChangePassword,
    };
  }

  private metaOf(meta: RequestMeta): Pick<AuthEventInput, 'ip' | 'userAgent'> {
    return { ip: meta.ip, userAgent: meta.userAgent };
  }

  /** Auth events are security records; a failure to write one is logged, never fatal. */
  private async event(event: AuthEventInput): Promise<void> {
    try {
      await this.deps.authRepository.recordEvent(event);
    } catch (err) {
      this.deps.logger.error({ err, type: event.type }, 'failed to record auth event');
    }
  }
}
