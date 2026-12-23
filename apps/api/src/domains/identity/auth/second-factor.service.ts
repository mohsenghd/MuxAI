// Optional TOTP second factor with recovery codes. Off by default; once a user turns it on, signing
// in needs it, and sensitive operator actions need a recent proof in the same session. Where
// OPERATOR_SECOND_FACTOR requires it, a platform operator without one cannot do those actions.
import { randomBytes } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { operatorSecondFactorRequired, type Env } from '@muxai/config';
import {
  AppError,
  CLOCK,
  CREDENTIAL_VAULT_PORT,
  type Clock,
  type CredentialVaultPort,
  type DisableSecondFactor,
  type RecoveryCodesDto,
  type SecondFactorDto,
  type SecondFactorEnrolmentDto,
  type SessionPrincipal,
} from '@muxai/contracts';
import type { Prisma } from '@muxai/database';
import { PrismaService } from '../../../common/prisma.service.ts';
import { sha256Hex } from '../../../common/security/crypto.ts';
import { base32, matchTotp, newTotpSecret, otpauthUrl } from '../../../common/security/totp.ts';
import { ENV } from '../../../common/tokens.ts';
import { AuditService } from '../audit/audit.service.ts';
import { lockUser, shareWorkspacesOf } from '../database.ts';
import { AttemptLimiter } from './attempt-limiter.ts';
import type { ClientInfo } from './client-info.ts';
import { PasswordService } from './password.service.ts';
import { SessionService } from './session.service.ts';

type Tx = Prisma.TransactionClient;
const MINUTE = 60_000;
export const ENROLMENT_TTL_MS = 30 * MINUTE;
export const PROOF_TTL_MS = 15 * MINUTE;
export const RECOVERY_CODES = 10;
const ISSUER = 'MuxAI';

export const secondFactorBinding = (userId: string): string => `second-factor:${userId}`;

@Injectable()
export class SecondFactorService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly passwords: PasswordService,
    private readonly sessions: SessionService,
    private readonly limiter: AttemptLimiter,
    private readonly audit: AuditService,
    @Inject(CREDENTIAL_VAULT_PORT) private readonly vault: CredentialVaultPort,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(ENV) private readonly env: Env,
  ) {}

  async status(principal: SessionPrincipal): Promise<SecondFactorDto> {
    const { userId, sessionId } = principal;
    const db = this.prisma.client;
    const factor = await db.secondFactor.findUnique({ where: { userId }, select: { confirmedAt: true } });
    if (!factor?.confirmedAt)
      return { enabled: false, enabledAt: null, recoveryCodesLeft: 0, provenUntil: null };
    const session = await db.session.findUnique({ where: { id: sessionId }, select: { secondFactorAt: true } });
    const until = (session?.secondFactorAt?.getTime() ?? 0) + PROOF_TTL_MS;
    return {
      enabled: true,
      enabledAt: factor.confirmedAt.toISOString(),
      recoveryCodesLeft: await db.recoveryCode.count({ where: { userId, usedAt: null } }),
      provenUntil: until > this.clock.now().getTime() ? new Date(until).toISOString() : null,
    };
  }

  /** A platform operator without the second factor that operators must have here. */
  async mustEnrol(principal: SessionPrincipal): Promise<boolean> {
    return this.isMandatory(principal) && !(await this.status(principal)).enabled;
  }

  /**
   * Without a second factor true only for a user who needs none: it may have been reset since the
   * guard asked `mustEnrol`.
   */
  async isProven(principal: SessionPrincipal): Promise<boolean> {
    const { enabled, provenUntil } = await this.status(principal);
    return enabled ? provenUntil !== null : !this.isMandatory(principal);
  }

  /**
   * After a correct password. `open` runs in the transaction that uses up the code and learns
   * whether there was one. The locks come first, see the lock order in `database.ts`.
   */
  async signIn<T extends object>(
    userId: string,
    code: string | undefined,
    client: ClientInfo,
    open: (tx: Tx, secondFactor: boolean) => Promise<T>,
  ): Promise<T> {
    const { client: db } = this.prisma;
    const factor = await db.secondFactor.findUnique({ where: { userId } });
    if (!factor?.confirmedAt)
      return db.$transaction(async (tx) => {
        await shareWorkspacesOf(tx, userId);
        // Turned on since it was read above.
        if (await this.lock(tx, userId)) throw codeRequired();
        return open(tx, false);
      });
    if (code === undefined) throw codeRequired();
    await this.limiter.consume('second_factor', client.ip, userId);
    const opened = await db.$transaction(async (tx) => {
      await shareWorkspacesOf(tx, userId);
      await lockUser(tx, userId);
      return (await this.redeem(tx, userId, code, null)) ? open(tx, true) : null;
    });
    if (!opened) {
      await this.audit.record({
        principal: null,
        workspaceId: null,
        action: 'auth.login_failed',
        targetType: 'user',
        targetId: userId,
        metadata: { reason: 'invalid_second_factor' },
      });
      throw new AppError(401, 'SECOND_FACTOR_INVALID', 'The code is wrong or was already used');
    }
    await this.limiter.succeed('second_factor', client.ip, userId);
    return opened;
  }

  async begin(principal: SessionPrincipal, password: string, client: ClientInfo): Promise<SecondFactorEnrolmentDto> {
    const { userId } = principal;
    const user = await this.assertPassword(userId, password, client);
    const secret = newTotpSecret();
    const now = this.clock.now();
    const text = base32(secret);
    const data = {
      encryptedSecret: this.vault.seal(secondFactorBinding(userId), { secret: secret.toString('base64') }),
      createdAt: now,
      lastStep: 0,
    };
    await this.prisma.client.$transaction(async (tx) => {
      if (await this.lock(tx, userId)) throw AppError.conflict('SECOND_FACTOR_ENABLED', 'It is already on');
      await tx.secondFactor.upsert({ where: { userId }, create: { userId, ...data }, update: data });
      await this.note(tx, principal, 'second_factor.enrolment_started');
    });
    return {
      secret: text,
      otpauthUrl: otpauthUrl(ISSUER, user.email, text),
      expiresAt: new Date(now.getTime() + ENROLMENT_TTL_MS).toISOString(),
    };
  }

  /** The first correct code turns it on. The other sessions never proved it, so they end. */
  async confirm(principal: SessionPrincipal, code: string, client: ClientInfo): Promise<RecoveryCodesDto> {
    const { userId, sessionId } = principal;
    return this.withCode(principal, client, async (tx) => {
      if (await this.lock(tx, userId)) throw AppError.conflict('SECOND_FACTOR_ENABLED', 'It is already on');
      const now = this.clock.now();
      const pending = await tx.secondFactor.findUnique({ where: { userId } });
      if (!pending || now.getTime() - pending.createdAt.getTime() > ENROLMENT_TTL_MS)
        throw AppError.conflict('SECOND_FACTOR_NOT_STARTED', 'Start the enrolment again');
      const step = matchTotp(this.open(userId, pending.encryptedSecret), code, now, 0);
      if (step === null) return null;
      await tx.secondFactor.update({ where: { userId }, data: { confirmedAt: now, lastStep: step } });
      await tx.session.update({ where: { id: sessionId }, data: { secondFactorAt: now } });
      await this.sessions.revokeAllForUser(tx, userId, 'second_factor_enabled', sessionId);
      await this.note(tx, principal, 'second_factor.enabled');
      return this.issueRecoveryCodes(tx, userId);
    });
  }

  async verify(principal: SessionPrincipal, code: string, client: ClientInfo): Promise<SecondFactorDto> {
    await this.withRedeemed(principal, code, client, async (tx) => {
      await this.note(tx, principal, 'second_factor.verified');
      return true;
    });
    return this.status(principal);
  }

  replaceRecoveryCodes(principal: SessionPrincipal, code: string, client: ClientInfo): Promise<RecoveryCodesDto> {
    return this.withRedeemed(principal, code, client, async (tx) => {
      await this.note(tx, principal, 'second_factor.recovery_codes_replaced');
      return this.issueRecoveryCodes(tx, principal.userId);
    });
  }

  async disable(principal: SessionPrincipal, input: DisableSecondFactor, client: ClientInfo): Promise<SecondFactorDto> {
    if (this.isMandatory(principal))
      throw AppError.conflict('SECOND_FACTOR_MANDATORY', 'Platform operators cannot turn off two-step sign-in');
    await this.assertPassword(principal.userId, input.password, client);
    await this.withRedeemed(principal, input.code, client, async (tx) => {
      await this.remove(tx, principal.userId);
      await this.note(tx, principal, 'second_factor.disabled');
      return true;
    });
    return this.status(principal);
  }

  /** For somebody who lost the device and the recovery codes. Never for oneself. */
  async resetByOperator(principal: SessionPrincipal, userId: string): Promise<void> {
    if (userId === principal.userId)
      throw AppError.conflict('SECOND_FACTOR_OWN', 'Another operator has to reset it');
    await this.prisma.client.$transaction(async (tx) => {
      if (!(await tx.user.findUnique({ where: { id: userId }, select: { id: true } })))
        throw AppError.notFound('User not found');
      if (!(await this.lock(tx, userId))) throw notEnabled();
      await this.remove(tx, userId);
      await this.sessions.revokeAllForUser(tx, userId, 'second_factor_reset');
      await this.note(tx, principal, 'second_factor.reset', userId);
    });
  }

  // ---------- Helpers ----------

  private isMandatory({ isPlatformOperator }: SessionPrincipal): boolean {
    return isPlatformOperator && operatorSecondFactorRequired(this.env);
  }

  /** Runs `change` in one transaction with using up the code, which also proves the session. */
  private withRedeemed<T extends object | true>(
    principal: SessionPrincipal,
    code: string,
    client: ClientInfo,
    change: (tx: Tx) => Promise<T>,
  ): Promise<T> {
    return this.withCode(principal, client, async (tx) => {
      if (!(await this.lock(tx, principal.userId))) throw notEnabled();
      if (!(await this.redeem(tx, principal.userId, code, principal))) return null;
      await tx.session.update({
        where: { id: principal.sessionId },
        data: { secondFactorAt: this.clock.now() },
      });
      return change(tx);
    });
  }

  /** `null` = the code was wrong. 403 and not 401: the session itself is fine. */
  private async withCode<T extends object | true>(
    { userId }: SessionPrincipal,
    client: ClientInfo,
    change: (tx: Tx) => Promise<T | null>,
  ): Promise<T> {
    await this.limiter.consume('second_factor', client.ip, userId);
    const result = await this.prisma.client.$transaction(change);
    if (result === null)
      throw new AppError(403, 'SECOND_FACTOR_INVALID', 'The code is wrong or was already used');
    await this.limiter.succeed('second_factor', client.ip, userId);
    return result;
  }

  /** Uses up a code: a time step only once, a recovery code only once, whoever comes first. */
  private async redeem(tx: Tx, userId: string, code: string, principal: SessionPrincipal | null): Promise<boolean> {
    const factor = await tx.secondFactor.findUnique({ where: { userId } });
    if (!factor?.confirmedAt) return false;
    const now = this.clock.now();
    if (/^\d{6}$/.test(code)) {
      const step = matchTotp(this.open(userId, factor.encryptedSecret), code, now, factor.lastStep);
      if (step === null) return false;
      const { count } = await tx.secondFactor.updateMany({
        where: { userId, lastStep: { lt: step } },
        data: { lastStep: step },
      });
      return count === 1;
    }
    const { count } = await tx.recoveryCode.updateMany({
      where: { userId, usedAt: null, codeHash: recoveryHash(userId, code) },
      data: { usedAt: now },
    });
    if (count !== 1) return false;
    await this.audit.recordIn(
      tx,
      {
        principal,
        workspaceId: null,
        action: 'second_factor.recovery_code_used',
        targetType: 'user',
        targetId: userId,
        metadata: { left: await tx.recoveryCode.count({ where: { userId, usedAt: null } }) },
      },
      { actorType: 'USER', actorId: userId },
    );
    return true;
  }

  private async issueRecoveryCodes(tx: Tx, userId: string): Promise<RecoveryCodesDto> {
    // 80 bits each: also out of reach for somebody who has the hashes.
    const recoveryCodes = Array.from({ length: RECOVERY_CODES }, () =>
      (base32(randomBytes(10)).toLowerCase().match(/.{4}/g) ?? []).join('-'),
    );
    await tx.recoveryCode.deleteMany({ where: { userId } });
    await tx.recoveryCode.createMany({
      data: recoveryCodes.map((code) => ({
        userId,
        codeHash: recoveryHash(userId, code),
        createdAt: this.clock.now(),
      })),
    });
    return { recoveryCodes };
  }

  private async remove(tx: Tx, userId: string): Promise<void> {
    await tx.secondFactor.deleteMany({ where: { userId } });
    await tx.recoveryCode.deleteMany({ where: { userId } });
    await tx.session.updateMany({ where: { userId }, data: { secondFactorAt: null } });
  }

  /** Serializes changes of one user's factor; returns whether it is on. */
  private async lock(tx: Tx, userId: string): Promise<boolean> {
    await lockUser(tx, userId);
    const factor = await tx.secondFactor.findUnique({ where: { userId }, select: { confirmedAt: true } });
    return Boolean(factor?.confirmedAt);
  }

  private open(userId: string, blob: Uint8Array): Buffer {
    return Buffer.from(this.vault.open(secondFactorBinding(userId), blob).secret ?? '', 'base64');
  }

  private async assertPassword(userId: string, password: string, client: ClientInfo): Promise<{ email: string }> {
    await this.limiter.consume('password_change', client.ip, userId);
    const user = await this.prisma.client.user.findUniqueOrThrow({ where: { id: userId } });
    if (!(await this.passwords.verify(user.passwordHash, password)))
      throw new AppError(403, 'WRONG_PASSWORD', 'The current password is incorrect');
    await this.limiter.succeed('password_change', client.ip, userId);
    return user;
  }

  private note(tx: Tx, principal: SessionPrincipal, action: string, targetId = principal.userId): Promise<void> {
    return this.audit.recordIn(tx, { principal, workspaceId: null, action, targetType: 'user', targetId });
  }
}

const codeRequired = () =>
  new AppError(401, 'SECOND_FACTOR_REQUIRED', 'The code of the second factor is needed');
const notEnabled = () => AppError.conflict('SECOND_FACTOR_NOT_ENABLED', 'There is no second factor');

/** Dashes, spaces and capitals do not matter. */
function recoveryHash(userId: string, code: string): string {
  return sha256Hex(`${userId}:${code.toLowerCase().replace(/[^a-z0-9]/g, '')}`);
}
