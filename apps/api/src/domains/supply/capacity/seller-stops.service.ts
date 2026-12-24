// What an operator confirms about the seller's side, and what stands on file about it (D-P3-6).
// Append-only: a newer entry of a kind replaces the one before, a withdrawal is an entry too.
import { Inject, Injectable } from '@nestjs/common';
import { AppError, AUDIT_PORT, CLOCK, parseNanoUsd } from '@muxai/contracts';
import type {
  AccountOverageFacts,
  AuditPort,
  Clock,
  ConfirmSellerStop,
  Principal,
  SellerStopConfirmationDto,
  SellerStopKind,
  WithdrawSellerStop,
} from '@muxai/contracts';
import type { SupplyOverageControl } from '@muxai/database';
import { asSession } from '../../../common/auth/decorators.ts';
import { PrismaService } from '../../../common/prisma.service.ts';
import { AccountScopesService } from './account-scopes.service.ts';
import { AuthorsService } from './authors.service.ts';
import { confirmationDto } from './capacity.dto.ts';
import { inTransaction, type Tx } from './database.ts';

const HOUR = 3_600_000;

@Injectable()
export class SellerStopsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly scopes: AccountScopesService,
    private readonly authors: AuthorsService,
    @Inject(AUDIT_PORT) private readonly audit: AuditPort,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  async confirm(
    principal: Principal,
    accountId: string,
    input: ConfirmSellerStop,
  ): Promise<SellerStopConfirmationDto> {
    const facts = await this.factsOf(accountId);
    if (!facts) {
      throw AppError.conflict(
        'NO_SUPPLIER_PROFILE',
        'The connection of this account has no supplier profile',
      );
    }
    if (input.kind === 'HARD_STOP_ENABLED' && !facts.supplierHardStopAvailable) {
      throw AppError.conflict(
        'HARD_STOP_NOT_DOCUMENTED',
        'The supplier documents no setting that refuses use beyond the prepaid amount',
      );
    }
    const statement = input.kind === 'SELLER_BALANCE' ? balanceOf(input) : {};
    const asOf = new Date(input.asOf);
    const validUntil = new Date(asOf.getTime() + input.validForHours * HOUR);
    return this.append(
      principal,
      accountId,
      input.kind,
      'supply.seller_stop_confirmed',
      (at, last) => {
        if (asOf > at) throw AppError.badRequest('VALIDATION_ERROR', 'asOf is in the future');
        // What was read before the last entry says nothing against it.
        if (validUntil <= at || (last && asOf < last.asOf)) {
          throw AppError.badRequest('CONFIRMATION_EXPIRED', 'This was read too long ago');
        }
        return { ...statement, inForce: true, asOf, validUntil, reason: input.reason };
      },
    );
  }

  /** Works at once: a request that was admitted but not sent is not sent any more. */
  withdraw(
    principal: Principal,
    accountId: string,
    { kind, reason }: WithdrawSellerStop,
  ): Promise<SellerStopConfirmationDto> {
    return this.append(principal, accountId, kind, 'supply.seller_stop_withdrawn', (at, last) => {
      if (!last?.inForce) {
        throw AppError.conflict('NOTHING_TO_WITHDRAW', 'Nothing of this kind is confirmed');
      }
      return { inForce: false, asOf: at, validUntil: new Date(at.getTime() + 1), reason };
    });
  }

  private async append(
    principal: Principal,
    accountId: string,
    kind: SellerStopKind,
    action: string,
    entry: (at: Date, last: SupplyOverageControl | null) => Entry,
  ): Promise<SellerStopConfirmationDto> {
    await this.scopes.required(accountId);
    const { userId } = asSession(principal);
    const author = await this.authors.one(userId);
    return inTransaction(this.prisma.client, async (tx) => {
      await lockSellerSide(tx, accountId);
      const last = await tx.supplyOverageControl.findFirst({
        where: { accountId, kind },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      });
      const now = this.clock.now();
      const fields = entry(now, last);
      // The newest entry counts, so two never have the same time.
      const createdAt = new Date(Math.max(now.getTime(), (last?.createdAt.getTime() ?? 0) + 1));
      const created = await tx.supplyOverageControl.create({
        data: { accountId, kind, ...fields, createdByUserId: userId, createdAt },
      });
      const { exposureCost, noAutoRecharge, noCreditLine, balances } = created;
      await this.audit.record(
        {
          principal,
          workspaceId: null,
          action,
          targetType: 'supply_account',
          targetId: accountId,
          metadata: {
            confirmationId: created.id,
            kind,
            reason: created.reason,
            asOf: created.asOf.toISOString(),
            validUntil: created.validUntil.toISOString(),
            ...(created.inForce && kind === 'SELLER_BALANCE'
              ? {
                  balances,
                  exposureCost: exposureCost?.toString() ?? null,
                  noAutoRecharge,
                  noCreditLine,
                  noOtherUse: true,
                }
              : {}),
          },
        },
        { transaction: tx },
      );
      return confirmationDto(created, created.id, author, now);
    });
  }

  async factsOf(accountId: string): Promise<AccountOverageFacts | null> {
    await this.scopes.required(accountId);
    return (await this.scopes.directory().overageFacts([accountId])).get(accountId) ?? null;
  }
}

type Entry = Pick<SupplyOverageControl, 'inForce' | 'asOf' | 'validUntil' | 'reason'> &
  Partial<ReturnType<typeof balanceOf>>;

function balanceOf(input: Extract<ConfirmSellerStop, { kind: 'SELLER_BALANCE' }>) {
  const { balances, exposure, noAutoRecharge, noCreditLine } = input;
  const exposureCost = parseNanoUsd(exposure);
  // A debt is not zero either: the seller allowed it.
  const notZero = balances.find(({ total }) => /[1-9]/.test(total));
  if (exposureCost === 0n && notZero) {
    throw AppError.badRequest('BALANCE_NOT_ZERO', 'This balance is not zero', {
      currency: notZero.currency,
    });
  }
  return { balances, exposureCost, noAutoRecharge, noCreditLine };
}

/** Against `readSellerSide`: a withdrawal is seen by every request admitted after it. */
async function lockSellerSide(tx: Tx, accountId: string): Promise<void> {
  await tx.$executeRaw`
    SELECT pg_advisory_xact_lock(hashtextextended(${`supply.seller_side:${accountId}`}, 0))`;
}

/** The entries stay as they are until this transaction ends. Taken after every row lock. */
export async function holdSellerSide(tx: Tx, accountId: string): Promise<void> {
  await tx.$executeRaw`
    SELECT pg_advisory_xact_lock_shared(hashtextextended(${`supply.seller_side:${accountId}`}, 0))`;
}
