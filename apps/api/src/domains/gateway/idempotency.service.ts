// `Idempotency-Key` of the synchronous API endpoints. The key is taken in the same transaction that
// opens the request record, so a stored key always has a record that says how its request went, also
// after a crash. Neither the key, the body nor the answer is stored: only hashes and the request ID.
import { createHash } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import type { FastifyReply } from 'fastify';
import {
  CLOCK,
  GatewayError,
  IDEMPOTENCY_HEADERS,
  principalActor,
  REQUEST_ID_HEADER,
} from '@muxai/contracts';
import type { Clock, Principal } from '@muxai/contracts';
import type { GatewayRequest, Prisma } from '@muxai/database';
import { IdempotencyError } from '@muxai/gateway';
import { PrismaService } from '../../common/prisma.service.ts';
import {
  optionalPort,
  REQUEST_CHARGE_PORT,
  type RequestChargePort,
} from '../billing/gateway-ports.ts';

const TTL_MS = 24 * 3_600_000;
/** The rule of `POST /v1/batches`. */
const KEY = /^[\x21-\x7e]{1,255}$/;

export interface IdempotencyKey {
  workspaceId: string;
  hash: string;
  fingerprint: string;
}

type Tx = Prisma.TransactionClient;
type FirstRequest = Pick<GatewayRequest, 'id' | 'status' | 'settlement' | 'charged'>;

/** `route`: the endpoint, with whatever outside the body changes the meaning of the request. */
export function idempotencyKeyOf(
  reply: FastifyReply,
  principal: Principal,
  route: string,
): { idempotency?: IdempotencyKey } {
  const { headers, body } = reply.request;
  const key = headers['idempotency-key'];
  if (key === undefined) return {};
  if (typeof key !== 'string' || !KEY.test(key)) {
    throw new GatewayError('invalid_request', 'Use 1 to 255 visible ASCII characters.', {
      param: 'Idempotency-Key',
    });
  }
  const { workspaceId } = principal;
  // The key itself is part of the fingerprint: without it nobody can test guesses about a body.
  const parts = [key, workspaceId, principalActor(principal).apiKeyId, route, canonical(body)];
  return {
    idempotency: {
      workspaceId,
      hash: sha256(`key\0${key}`),
      fingerprint: sha256(JSON.stringify(parts)),
    },
  };
}

const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');

/** The same for bodies that differ only in the order of their fields or in white space. */
export const canonical = (body: unknown): string =>
  JSON.stringify(body, (_name, value: unknown) =>
    typeof value === 'object' && value !== null && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : value,
  ) ?? '';

/** Another request holds the key. What to answer is found out after the transaction has ended. */
export class KeyTakenError extends Error {}

@Injectable()
export class IdempotencyService {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(CLOCK) private readonly clock: Clock,
    private readonly modules: ModuleRef,
  ) {}

  /** Answers a duplicate before it costs anything. Passing is no promise: `claim` decides. */
  async refuseDuplicate(key: IdempotencyKey): Promise<void> {
    const refusal = await this.refusalOf(key);
    if (refusal) throw refusal;
  }

  /** After a `KeyTakenError`, outside its transaction. */
  async refuseTaken(key: IdempotencyKey): Promise<never> {
    throw (await this.refusalOf(key)) ?? inProgress(null);
  }

  /**
   * Takes the key for `requestId`, in the transaction that opens its record. Of any number of
   * requests at the same time one gets it; the others wait for it here and get `KeyTakenError`.
   *
   * A key is free again when it has expired, or when the first request ended without delivering
   * anything and without costing anything, now or later: then repeating it is what the caller wants.
   */
  async claim(tx: Tx, key: IdempotencyKey, requestId: string): Promise<void> {
    const now = this.clock.now();
    const taken = await tx.$executeRaw`
      INSERT INTO gateway_idempotency_keys AS k
             (workspace_id, key_hash, fingerprint, request_id, created_at, expires_at)
      VALUES (${key.workspaceId}, ${key.hash}, ${key.fingerprint}, ${requestId}, ${now},
              ${new Date(now.getTime() + TTL_MS)})
      ON CONFLICT (workspace_id, key_hash) DO UPDATE
         SET fingerprint = EXCLUDED.fingerprint, request_id = EXCLUDED.request_id,
             created_at = EXCLUDED.created_at, expires_at = EXCLUDED.expires_at
       WHERE k.expires_at <= EXCLUDED.created_at
          OR (k.fingerprint = EXCLUDED.fingerprint
              AND EXISTS (SELECT 1 FROM gateway_requests r
                           WHERE r.id = k.request_id
                             AND (r.status = 'REJECTED'
                                  OR (r.status = 'FAILED'
                                      AND (r.settlement IN ('NONE', 'RELEASED')
                                           OR (r.settlement = 'SETTLED' AND r.charged = 0))))))`;
    if (taken !== 1) throw new KeyTakenError();
  }

  private async refusalOf({
    workspaceId,
    hash,
    fingerprint,
  }: IdempotencyKey): Promise<IdempotencyError | null> {
    const db = this.prisma.client;
    const stored = await db.gatewayIdempotencyKey.findUnique({
      where: { workspaceId_keyHash: { workspaceId, keyHash: hash } },
    });
    if (!stored || stored.expiresAt <= this.clock.now()) return null;
    if (stored.fingerprint !== fingerprint) {
      return new IdempotencyError(
        'idempotency_key_reused',
        'This key was already used for a different request. Use a new key for new content.',
      );
    }
    const first = await db.gatewayRequest.findUnique({
      where: { id: stored.requestId },
      select: { id: true, status: true, settlement: true, charged: true },
    });
    if (!first) return inProgress(null);
    if (isFree(first)) return null;
    // Its charge is confirmed within moments, or repeated by a job when billing was not reachable.
    if (first.status === 'PENDING' || first.settlement === 'HELD') return inProgress(first.id);
    // Billing knows more than the copy made at settlement: an operator may have decided since.
    const charges = optionalPort<RequestChargePort>(this.modules, REQUEST_CHARGE_PORT);
    const charge = await charges?.find(workspaceId, first.id);
    if (!charge) return finished(first);
    if (charge.state === 'OPEN') return inProgress(first.id);
    const { state, charged } = charge;
    return finished({ ...first, charged: state === 'UNDER_RECONCILIATION' ? null : charged });
  }
}

/** The condition of `claim`. */
const isFree = ({ status, settlement, charged }: FirstRequest): boolean =>
  status === 'REJECTED' ||
  (status === 'FAILED' &&
    (settlement === 'NONE' ||
      settlement === 'RELEASED' ||
      (settlement === 'SETTLED' && charged === 0n)));

const inProgress = (requestId: string | null): IdempotencyError =>
  new IdempotencyError(
    'idempotency_request_in_progress',
    'A request with this key is still running. Nothing was started for this one.',
    requestId ? { [IDEMPOTENCY_HEADERS.requestId]: requestId } : {},
  );

const OUTCOMES: Partial<Record<GatewayRequest['status'], string>> = {
  COMPLETED: 'was completed',
  PARTIAL: 'ended after a part of the answer',
  FAILED: 'ended without an answer, and it is not known whether the model did the work',
  INTERRUPTED: 'was cut off, and it is not known what the model did',
};

function finished({ id, status, charged }: FirstRequest): IdempotencyError {
  const charge =
    charged === null ? 'its charge is not final yet' : `it was charged ${charged} nano-USD`;
  return new IdempotencyError(
    'idempotency_request_completed',
    `The request with this key ${OUTCOMES[status] ?? 'has ended'}; ${charge}. ` +
      `It is not run again and nothing was charged for this one. Answers are not stored. Request ID: ${id}.`,
    {
      [REQUEST_ID_HEADER]: id,
      [IDEMPOTENCY_HEADERS.requestId]: id,
      [IDEMPOTENCY_HEADERS.status]: status.toLowerCase(),
      ...(charged === null ? {} : { [IDEMPOTENCY_HEADERS.chargeNanoUsd]: String(charged) }),
    },
  );
}
