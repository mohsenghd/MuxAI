// SYNTHETIC contracted mode: prepaid bundles that deplete and never reset, a shared group cap,
// automatic overflow, and the fixture's own counters as the witness of the tests. In memory,
// deliberately independent of MuxAI. Every admission and counter update is synchronous, so
// parallel requests can never pass a limit. Wire: README.md, "Contracted mode".
import { randomBytes } from 'node:crypto';
import { ControlError } from './engine.ts';
import type {
  BalanceLineSpec,
  BundleSpec,
  BundleUnit,
  ContractedAccountSpec,
  ContractedAccountsRequest,
  ContractedFaultSpec,
  ContractedRefusalsWire,
  ContractedStateWire,
  CreatedContractedAccount,
} from './types.ts';

const UNITS = new Set(['TOKENS_TOTAL', 'TOKENS_INPUT', 'TOKENS_OUTPUT', 'REQUESTS']);
const DEFAULT_BALANCE: BalanceLineSpec[] = [
  { currency: 'USD', total: '100.00', granted: '0.00', toppedUp: '100.00' },
];

interface Group {
  id: string;
  unit: BundleUnit;
  amount: number;
  used: number;
  accepted: number;
  refused: number;
}

export interface ContractedAccount {
  id: string;
  spec: ContractedAccountSpec;
  secrets: string[];
  used: number;
  overflowUnits: number;
  overflowCost: bigint;
  accepted: number;
  acceptedByKey: number[];
  inFlight: number;
  peakInFlight: number;
  refusals: ContractedRefusalsWire;
}

export interface ContractedTicket {
  /** Output tokens that were charged but never sent. */
  refundOutput(tokens: number): void;
  release(): void;
}

export type ContractedAdmission =
  | { ok: true; ticket: ContractedTicket }
  | { ok: false; code: 'bundle_exhausted' | 'shared_quota_exhausted' };

export type FaultKind =
  | 'invalidKey'
  | 'regionMismatch'
  | 'policyRestriction'
  | 'rateLimit'
  | 'sharedQuotaExhausted'
  | 'serverError'
  | 'malformedBody'
  | 'timeout'
  | 'streamCut';

const CHAT_ONLY: readonly FaultKind[] = ['sharedQuotaExhausted', 'streamCut'];

function require_(condition: unknown, message: string): asserts condition {
  if (!condition) throw new ControlError(message);
}

const whole = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

const amountOf = (unit: BundleUnit, input: number, output: number): number =>
  ({ REQUESTS: 1, TOKENS_TOTAL: input + output, TOKENS_INPUT: input, TOKENS_OUTPUT: output })[unit];

const countsOutput = (unit: BundleUnit): boolean =>
  unit === 'TOKENS_TOTAL' || unit === 'TOKENS_OUTPUT';

function validateBundle(bundle: BundleSpec | undefined, name: string): void {
  require_(bundle && UNITS.has(bundle.unit), `${name} needs a supported unit`);
  require_(whole(bundle.amount), `${name} amount must be a non-negative integer`);
}

export class ContractedState {
  private readonly accounts = new Map<string, ContractedAccount>();
  private readonly groups = new Map<string, Group>();
  private faults = new Map<string, ContractedFaultSpec>();
  private hits = new Map<string, number>();
  unknownKeyRefusals = 0;

  reset(): void {
    this.accounts.clear();
    this.groups.clear();
    this.faults.clear();
    this.hits.clear();
    this.unknownKeyRefusals = 0;
  }

  /** Creates or replaces. Keys and counters of an existing ID are kept. */
  upsert(request: ContractedAccountsRequest): CreatedContractedAccount[] {
    const { groups = [], accounts = [] } = request;
    require_(Array.isArray(groups) && Array.isArray(accounts), 'groups and accounts are arrays');
    const id = (value: unknown, name: string): void =>
      require_(typeof value === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(value), `invalid ${name}`);
    // Validate everything before changing anything.
    for (const group of groups) {
      id(group.id, 'group id');
      validateBundle(group.cap, 'cap');
    }
    for (const spec of accounts) {
      id(spec.id, 'account id');
      validateBundle(spec.bundle, 'bundle');
      require_(
        spec.groupId === undefined ||
          this.groups.has(spec.groupId) ||
          groups.some((g) => g.id === spec.groupId),
        `unknown group ${spec.groupId}`,
      );
      require_(
        spec.overflow === undefined ||
          (typeof spec.overflow.enabled === 'boolean' &&
            /^\d{1,18}$/.test(spec.overflow.pricePerUnitNanoUsd)),
        'overflow needs enabled and pricePerUnitNanoUsd (decimal string)',
      );
      require_(
        spec.keys === undefined || (whole(spec.keys) && spec.keys >= 1 && spec.keys <= 5),
        'keys is 1 to 5',
      );
      for (const secret of spec.secrets ?? []) {
        require_(
          /^[A-Za-z0-9-]{4,128}$/.test(secret),
          'secrets are 4 to 128 letters, digits or "-"',
        );
      }
      require_(
        spec.expiresAt === undefined || Number.isFinite(Date.parse(spec.expiresAt)),
        'expiresAt must be an ISO time',
      );
      require_(
        spec.responseTokens === undefined ||
          (whole(spec.responseTokens) && spec.responseTokens >= 1),
        'responseTokens',
      );
      for (const model of spec.models ?? []) {
        require_(model.startsWith('synthetic-'), 'model IDs start with "synthetic-"');
      }
    }

    for (const group of groups) {
      const previous = this.groups.get(group.id);
      this.groups.set(group.id, {
        id: group.id,
        unit: group.cap.unit,
        amount: group.cap.amount,
        used: previous?.used ?? 0,
        accepted: previous?.accepted ?? 0,
        refused: previous?.refused ?? 0,
      });
    }
    return accounts.map((spec) => {
      const previous = this.accounts.get(spec.id);
      const secrets = [...(spec.secrets ?? previous?.secrets ?? [])];
      while (secrets.length < (spec.keys ?? 1)) secrets.push(randomBytes(16).toString('hex'));
      this.accounts.set(spec.id, {
        id: spec.id,
        spec,
        secrets,
        used: previous?.used ?? 0,
        overflowUnits: previous?.overflowUnits ?? 0,
        overflowCost: previous?.overflowCost ?? 0n,
        accepted: previous?.accepted ?? 0,
        acceptedByKey: secrets.map((_, i) => previous?.acceptedByKey[i] ?? 0),
        inFlight: previous?.inFlight ?? 0,
        peakInFlight: previous?.peakInFlight ?? 0,
        refusals: previous?.refusals ?? {
          invalidKey: 0,
          expired: 0,
          bundleExhausted: 0,
          sharedQuota: 0,
          rateLimit: 0,
        },
      });
      const apiKeys = secrets.map((secret) => `synk_${spec.id}_${secret}`);
      return {
        id: spec.id,
        apiKey: apiKeys[0]!,
        apiKeys,
        groupId: spec.groupId ?? null,
        expiresAt: spec.expiresAt ?? null,
      };
    });
  }

  find(apiKey: string): { account: ContractedAccount; keyIndex: number } | null {
    if (!apiKey.startsWith('synk_')) return null;
    const split = apiKey.lastIndexOf('_');
    const account = this.accounts.get(apiKey.slice(5, split));
    const keyIndex = account?.secrets.indexOf(apiKey.slice(split + 1)) ?? -1;
    return account && keyIndex >= 0 ? { account, keyIndex } : null;
  }

  expire(accountId: string, now: number): string {
    const account = this.accounts.get(accountId);
    require_(account, `unknown account ${accountId}`);
    const at = new Date(now).toISOString();
    account.spec = { ...account.spec, expiresAt: at };
    return at;
  }

  setFault(fault: ContractedFaultSpec): void {
    const { accountId, ...rest } = fault;
    require_(
      accountId === undefined || this.accounts.has(accountId),
      `unknown account ${accountId}`,
    );
    require_(
      rest.serverError === undefined || (rest.serverError >= 500 && rest.serverError <= 599),
      'serverError must be 5xx',
    );
    require_(rest.times === undefined || (whole(rest.times) && rest.times >= 1), 'times');
    const target = accountId ?? '';
    this.hits.delete(target);
    if (Object.keys(rest).length === 0) this.faults.delete(target);
    else this.faults.set(target, fault);
  }

  /**
   * The fault of this request, if any: the account's set, else the global one. Consumes `times`.
   * One kind per request, in the order of the list.
   */
  takeFault(
    account: ContractedAccount,
    chat: boolean,
  ): { kind: FaultKind | null; fault: ContractedFaultSpec } {
    const target = this.faults.has(account.id) ? account.id : '';
    const fault = this.faults.get(target) ?? {};
    const used = this.hits.get(target) ?? 0;
    const order: FaultKind[] = [
      'invalidKey',
      'regionMismatch',
      'policyRestriction',
      'rateLimit',
      'serverError',
      'sharedQuotaExhausted',
      'timeout',
      'malformedBody',
      'streamCut',
    ];
    const kind = order.find((k) => fault[k] && (chat || !CHAT_ONLY.includes(k))) ?? null;
    if (kind === null || (fault.times !== undefined && used >= fault.times)) {
      return { kind: null, fault };
    }
    this.hits.set(target, used + 1);
    return { kind, fault };
  }

  isExpired(account: ContractedAccount, now: number): boolean {
    return account.spec.expiresAt !== undefined && Date.parse(account.spec.expiresAt) <= now;
  }

  admit(
    account: ContractedAccount,
    keyIndex: number,
    inputTokens: number,
    outputTokens: number,
  ): ContractedAdmission {
    const group = account.spec.groupId ? this.groups.get(account.spec.groupId) : undefined;
    const groupAmount = group ? amountOf(group.unit, inputTokens, outputTokens) : 0;
    if (group && group.used + groupAmount > group.amount) {
      group.refused += 1;
      account.refusals.sharedQuota += 1;
      return { ok: false, code: 'shared_quota_exhausted' };
    }
    const unit = account.spec.bundle.unit;
    const amount = amountOf(unit, inputTokens, outputTokens);
    const room = Math.max(0, account.spec.bundle.amount - account.used);
    const overflow = account.spec.overflow;
    if (amount > room && !overflow?.enabled) {
      account.refusals.bundleExhausted += 1;
      return { ok: false, code: 'bundle_exhausted' };
    }
    const prepaid = Math.min(amount, room);
    const beyond = amount - prepaid;
    const price = BigInt(overflow?.pricePerUnitNanoUsd ?? '0');
    account.used += prepaid;
    account.overflowUnits += beyond;
    account.overflowCost += BigInt(beyond) * price;
    account.accepted += 1;
    account.acceptedByKey[keyIndex] = (account.acceptedByKey[keyIndex] ?? 0) + 1;
    account.inFlight += 1;
    account.peakInFlight = Math.max(account.peakInFlight, account.inFlight);
    if (group) {
      group.used += groupAmount;
      group.accepted += 1;
    }

    let released = false;
    let refunded = 0;
    return {
      ok: true,
      ticket: {
        refundOutput: (tokens) => {
          const back = Math.max(0, Math.min(tokens, outputTokens - refunded));
          refunded += back;
          if (group && countsOutput(group.unit)) group.used -= back;
          if (!countsOutput(unit)) return;
          // Overflow first: the last units used are the ones that were never sent.
          const fromOverflow = Math.min(back, account.overflowUnits);
          account.overflowUnits -= fromOverflow;
          account.overflowCost -= BigInt(fromOverflow) * price;
          account.used -= Math.min(back - fromOverflow, account.used);
        },
        release: () => {
          if (released) return;
          released = true;
          account.inFlight -= 1;
        },
      },
    };
  }

  usageWindows(account: ContractedAccount) {
    const group = account.spec.groupId ? this.groups.get(account.spec.groupId) : undefined;
    const window = (
      key: string,
      unit: BundleUnit,
      amount: number,
      used: number,
      shared: boolean,
    ) => ({
      key,
      unit,
      allowance: String(amount),
      consumed: String(used),
      resetsAt: null,
      shared,
    });
    return [
      window('bundle', account.spec.bundle.unit, account.spec.bundle.amount, account.used, false),
      ...(group ? [window('group-bundle', group.unit, group.amount, group.used, true)] : []),
    ];
  }

  balance(account: ContractedAccount) {
    const lines = account.spec.balance === undefined ? DEFAULT_BALANCE : account.spec.balance;
    if (lines === null) return null;
    return {
      is_available: account.spec.balanceAvailable ?? true,
      balance_infos: lines.map((line) => ({
        currency: line.currency,
        total_balance: line.total,
        granted_balance: line.granted,
        topped_up_balance: line.toppedUp,
      })),
    };
  }

  snapshot(now: number): ContractedStateWire {
    return {
      synthetic: true,
      now: new Date(now).toISOString(),
      unknownKeyRefusals: this.unknownKeyRefusals,
      accounts: [...this.accounts.values()].map((a) => ({
        id: a.id,
        groupId: a.spec.groupId ?? null,
        expiresAt: a.spec.expiresAt ?? null,
        keys: a.secrets.length,
        acceptedByKey: [...a.acceptedByKey],
        bundle: { unit: a.spec.bundle.unit, amount: a.spec.bundle.amount, used: a.used },
        overflow: {
          enabled: a.spec.overflow?.enabled ?? false,
          pricePerUnitNanoUsd: a.spec.overflow?.pricePerUnitNanoUsd ?? '0',
          units: a.overflowUnits,
          costNanoUsd: a.overflowCost.toString(),
        },
        accepted: a.accepted,
        inFlight: a.inFlight,
        peakInFlight: a.peakInFlight,
        refusals: { ...a.refusals },
      })),
      groups: [...this.groups.values()].map((g) => ({
        id: g.id,
        cap: { unit: g.unit, amount: g.amount, used: g.used },
        accepted: g.accepted,
        refused: g.refused,
      })),
      faults: [...this.faults.values()],
    };
  }
}
