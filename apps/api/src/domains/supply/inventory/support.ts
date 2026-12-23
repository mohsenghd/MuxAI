// Shared helpers of the supply inventory.
import { setTimeout } from 'node:timers/promises';
import { Inject, Injectable, Logger } from '@nestjs/common';
import {
  AppError,
  AUDIT_PORT,
  CLOCK,
  DIRECTORY_PORT,
  EVENT_BUS,
  type AuditEntry,
  type AuditPort,
  type Clock,
  type DirectoryPort,
  type DomainEvent,
  type EventBus,
  type Principal,
  type ReasonCode,
  type RowResult,
} from '@muxai/contracts';
import { Prisma } from '@muxai/database';
import { asDatabaseConflict } from '../../../common/database-conflict.ts';
import { describeError } from '../../../common/logging/redact.ts';
import { PrismaService } from '../../../common/prisma.service.ts';

export type Tx = Prisma.TransactionClient;

const FOLLOW_UP_ATTEMPTS = 5;

export interface Work {
  tx: Tx;
  /** Written in the same transaction: the change and its trail commit together. */
  note(
    action: string,
    targetType: string,
    targetId: string,
    metadata?: Record<string, unknown>,
  ): Promise<void>;
  /** Published only after the transaction has committed. */
  publish(event: DomainEvent): void;
}

@Injectable()
export class InventoryWork {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(AUDIT_PORT) private readonly audit: AuditPort,
    @Inject(EVENT_BUS) private readonly events: EventBus,
    @Inject(DIRECTORY_PORT) private readonly directory: DirectoryPort,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  get db(): PrismaService['client'] {
    return this.prisma.client;
  }

  now(): Date {
    return this.clock.now();
  }

  /** `principal` is `null` for jobs. A unique violation becomes 409 NAME_TAKEN. */
  async run<T>(principal: Principal | null, change: (work: Work) => Promise<T>): Promise<T> {
    const pending: DomainEvent[] = [];
    let result: T;
    try {
      result = await this.prisma.client.$transaction((tx) =>
        change({
          tx,
          note: (action, targetType, targetId, metadata = {}) => {
            const entry: AuditEntry = {
              principal,
              workspaceId: null,
              action,
              targetType,
              targetId,
              metadata,
            };
            return this.audit.record(entry, { transaction: tx });
          },
          publish: (event) => void pending.push(event),
        }),
      );
    } catch (error) {
      if (isUniqueViolation(error))
        throw AppError.conflict('NAME_TAKEN', 'This name is already in use.');
      const conflict = asDatabaseConflict(error);
      if (!conflict) throw error;
      logger.warn(describeError(error));
      throw conflict;
    }
    for (const event of pending) this.events.publish(event);
    return result;
  }

  /**
   * What belongs to a request whose main change is committed already. The answer of the request must
   * say what was stored, so this never fails it: a conflict is repeated, and what still cannot be
   * written is an error in the log.
   */
  async runAfter(
    principal: Principal,
    what: string,
    change: (work: Work) => Promise<void>,
  ): Promise<void> {
    for (let attempt = 1; ; attempt += 1)
      try {
        return await this.run(principal, change);
      } catch (error) {
        const conflict = error instanceof AppError && error.code === 'CONCURRENT_CHANGE';
        if (!conflict || attempt === FOLLOW_UP_ATTEMPTS) {
          logger.error(`${what} was not recorded: ${describeError(error)}`);
          return;
        }
        await setTimeout(attempt * 50);
      }
  }

  async assertWorkspaces(
    field: string,
    ids: readonly (string | null | undefined)[],
  ): Promise<void> {
    const wanted = [...new Set(ids.filter((id): id is string => typeof id === 'string'))];
    if (wanted.length === 0) return;
    const found = new Set((await this.directory.getWorkspaces(wanted)).map((w) => w.id));
    if (wanted.some((id) => !found.has(id))) throw unknownReference(field);
  }

  async workspaceNames(ids: string[]): Promise<Map<string, string>> {
    if (ids.length === 0) return new Map();
    return new Map((await this.directory.getWorkspaces(ids)).map((w) => [w.id, w.name]));
  }

  async userName(userId: string): Promise<string> {
    const [user] = await this.directory.getUsers([userId]);
    if (!user) throw AppError.forbidden();
    return user.name || user.email;
  }
}

export function operatorId(principal: Principal): string {
  if (principal.kind !== 'session') throw AppError.forbidden();
  return principal.userId;
}

export function unknownReference(field: string): AppError {
  return AppError.badRequest('UNKNOWN_REFERENCE', 'A referenced record does not exist here.', {
    field,
  });
}

export function refused(action: string, reason: ReasonCode): AppError {
  return AppError.conflict('SUPPLY_ACTION_REFUSED', 'This action is not possible now.', {
    action,
    reason,
  });
}

/** Another area registers this port; until it does the operator gets an honest answer. */
export function requirePort<T>(port: T | undefined, name: string): T {
  if (port === undefined)
    throw new AppError(
      503,
      'supply_port_unavailable',
      'This part of the supply module is not available.',
      {
        port: name,
      },
    );
  return port;
}

export function isUniqueViolation(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002';
}

const logger = new Logger('SupplyInventory');

/** One row of a bulk operation or import: a refusal is reported by its reason. */
export function rowFailure(
  error: unknown,
): Pick<RowResult, 'field' | 'accountId'> & { code: string } {
  if (!(error instanceof AppError)) {
    logger.error(`row failed: ${describeError(error)}`);
    return { code: 'INTERNAL_ERROR' };
  }
  const { reason, field, ...details } = (error.details ?? {}) as {
    reason?: ReasonCode;
    field?: unknown;
    accountId?: unknown;
  };
  const accountId = details.accountId ?? reason?.params?.accountId;
  return {
    code: error.code === 'SUPPLY_ACTION_REFUSED' && reason ? reason.code : error.code,
    ...(typeof field === 'string' ? { field } : {}),
    ...(typeof accountId === 'string' ? { accountId } : {}),
  };
}

export const iso = (value: Date | null): string | null => value?.toISOString() ?? null;
export const toDate = (value: string | null | undefined): Date | null | undefined =>
  typeof value === 'string' ? new Date(value) : value;

/** Drops keys that were not sent, so an update touches only what the operator changed. */
export function defined<T extends object>(value: T): { [K in keyof T]: Exclude<T[K], undefined> } {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as {
    [K in keyof T]: Exclude<T[K], undefined>;
  };
}
