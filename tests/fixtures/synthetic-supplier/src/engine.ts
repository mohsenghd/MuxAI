// In-memory state of the SYNTHETIC supplier: accounts, shared groups, its own quota windows,
// clock and faults. Every admission check and counter update is synchronous, so parallel
// requests can never pass a limit. It is deliberately independent of MuxAI's capacity engine.
import { randomBytes } from 'node:crypto';
import type {
  AccountSpec,
  AccountStateWire,
  ClockRequest,
  CountersWire,
  CreatedAccount,
  FaultSpec,
  GroupSpec,
  OwnerStateWire,
  UsageWindowWire,
  WindowSpec,
  WindowStateWire,
} from './types.ts';

export class ControlError extends Error {}

const UNITS = new Set(['REQUESTS', 'TOKENS_TOTAL', 'TOKENS_INPUT', 'TOKENS_OUTPUT']);
const MAX_DELAY_KEPT_MS = 24 * 3600 * 1000;

interface Entry {
  at: number;
  amount: number;
}

interface Window {
  spec: WindowSpec;
  anchorMs: number;
  entries: Entry[];
  peak: number;
}

interface Owner {
  id: string;
  concurrency: number | null;
  windows: Map<string, Window>;
  counters: CountersWire;
}

export interface Account extends Owner {
  spec: AccountSpec;
  secret: string;
}

export interface Ticket {
  /** Output tokens that were charged but never sent (cut or abandoned stream). */
  refundOutput(tokens: number): void;
  /** Ends the request: frees the concurrency slot. Safe to call twice. */
  release(): void;
}

export type Admission =
  | { ok: true; ticket: Ticket }
  | {
      ok: false;
      cause: 'quota' | 'concurrency';
      scope: 'account' | 'group';
      resetsAt: number;
      key: string | null;
    };

const emptyCounters = (): CountersWire => ({
  accepted: 0,
  rejectedQuota: 0,
  rejectedConcurrency: 0,
  inputTokens: 0,
  outputTokens: 0,
  inFlight: 0,
  peakInFlight: 0,
});

function require_(condition: unknown, message: string): asserts condition {
  if (!condition) throw new ControlError(message);
}

const positiveInt = (v: unknown): v is number =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= 1;

function parseTime(value: string, name: string): number {
  const ms = Date.parse(value);
  require_(Number.isFinite(ms), `${name} must be an ISO time`);
  return ms;
}

export class SupplierState {
  private readonly baseClock: () => Date;
  private offsetMs = 0;
  private frozenAt: number | null = null;
  readonly accounts = new Map<string, Account>();
  readonly groups = new Map<string, Owner>();
  private faults = new Map<string, FaultSpec>();
  private faultCounters = new Map<string, { errorDebt: number; used: number; seq: number }>();

  constructor(clock: () => Date = () => new Date()) {
    this.baseClock = clock;
  }

  now(): number {
    return this.frozenAt ?? this.baseClock().getTime() + this.offsetMs;
  }

  reset(): void {
    this.accounts.clear();
    this.groups.clear();
    this.faults.clear();
    this.faultCounters.clear();
    this.offsetMs = 0;
    this.frozenAt = null;
  }

  setClock(request: ClockRequest): number {
    if (request.reset) {
      this.offsetMs = 0;
      this.frozenAt = null;
    }
    if (request.now !== undefined) {
      const target = parseTime(request.now, 'now');
      if (request.frozen === false) {
        this.frozenAt = null;
        this.offsetMs = target - this.baseClock().getTime();
      } else {
        this.frozenAt = target;
      }
    }
    const advance = (request.advanceMs ?? 0) + (request.advanceSeconds ?? 0) * 1000;
    require_(Number.isFinite(advance) && advance >= 0, 'advance must not be negative');
    if (this.frozenAt !== null) this.frozenAt += advance;
    else this.offsetMs += advance;
    return this.now();
  }

  // ---------- Accounts ----------

  /** Creates or replaces. Consumption of a window with the same key is kept. */
  upsert(groups: GroupSpec[], accounts: AccountSpec[]): CreatedAccount[] {
    // Validate everything before changing anything.
    for (const group of groups) {
      this.validateId(group.id, 'group id');
      this.validateWindows(group.windows ?? []);
    }
    for (const spec of accounts) {
      this.validateId(spec.id, 'account id');
      this.validateWindows(spec.windows ?? []);
      require_(
        spec.secret === undefined || /^[A-Za-z0-9-]{4,128}$/.test(spec.secret),
        'secret must be 4 to 128 letters, digits or "-"',
      );
      require_(spec.concurrency === undefined || positiveInt(spec.concurrency), 'concurrency');
      require_(
        spec.responseTokens === undefined || positiveInt(spec.responseTokens),
        'responseTokens',
      );
      if (spec.expiresAt) parseTime(spec.expiresAt, 'expiresAt');
      for (const model of spec.models ?? []) {
        require_(model.startsWith('synthetic-'), 'model IDs start with "synthetic-"');
      }
      if (spec.groupId !== undefined) {
        const declared = groups.find((g) => g.id === spec.groupId);
        const windows = declared?.windows?.map((w) => w.key);
        const existing = this.groups.get(spec.groupId);
        require_(declared ?? existing, `unknown group ${spec.groupId}`);
        const shared = windows ?? [...(existing?.windows.keys() ?? [])];
        for (const window of spec.windows ?? []) {
          require_(!shared.includes(window.key), `window key ${window.key} is used by the group`);
        }
      }
    }

    for (const group of groups) {
      const previous = this.groups.get(group.id);
      this.groups.set(group.id, {
        id: group.id,
        concurrency: group.concurrency ?? null,
        windows: this.buildWindows(group.windows ?? [], previous),
        counters: previous?.counters ?? emptyCounters(),
      });
    }
    return accounts.map((spec) => {
      const previous = this.accounts.get(spec.id);
      const secret = spec.secret ?? previous?.secret ?? randomBytes(16).toString('hex');
      const account: Account = {
        id: spec.id,
        spec,
        secret,
        concurrency: spec.concurrency ?? null,
        windows: this.buildWindows(spec.windows ?? [], previous),
        counters: previous?.counters ?? emptyCounters(),
      };
      this.accounts.set(spec.id, account);
      return {
        id: spec.id,
        apiKey: `syn_${spec.id}_${secret}`,
        plan: spec.plan ?? 'synthetic-plan',
        expiresAt: spec.expiresAt ?? null,
        groupId: spec.groupId ?? null,
      };
    });
  }

  private validateId(id: unknown, name: string): void {
    require_(typeof id === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(id), `invalid ${name}`);
  }

  private validateWindows(windows: WindowSpec[]): void {
    const keys = new Set<string>();
    for (const w of windows) {
      require_(typeof w.key === 'string' && w.key.length > 0, 'window key is required');
      require_(!keys.has(w.key), `duplicate window key ${w.key}`);
      keys.add(w.key);
      require_(UNITS.has(w.unit), `unsupported unit ${String(w.unit)}`);
      require_(w.kind === 'FIXED' || w.kind === 'ROLLING', 'kind must be FIXED or ROLLING');
      require_(
        Number.isSafeInteger(w.allowance) && w.allowance >= 0,
        'allowance must be a non-negative integer',
      );
      require_(positiveInt(w.sizeSeconds), 'sizeSeconds must be a positive integer');
      if (w.anchor !== undefined) parseTime(w.anchor, 'anchor');
    }
  }

  private buildWindows(specs: WindowSpec[], previous: Owner | undefined): Map<string, Window> {
    return new Map(
      specs.map((spec) => {
        const old = previous?.windows.get(spec.key);
        return [
          spec.key,
          {
            spec,
            anchorMs: spec.anchor ? Date.parse(spec.anchor) : 0,
            entries: old?.entries ?? [],
            peak: old?.peak ?? 0,
          },
        ];
      }),
    );
  }

  find(apiKey: string): Account | null {
    if (!apiKey.startsWith('syn_')) return null;
    const split = apiKey.lastIndexOf('_');
    const account = this.accounts.get(apiKey.slice(4, split));
    return account && account.secret === apiKey.slice(split + 1) ? account : null;
  }

  isExpired(account: Account): boolean {
    return (
      typeof account.spec.expiresAt === 'string' && Date.parse(account.spec.expiresAt) <= this.now()
    );
  }

  expire(accountId: string): string {
    const account = this.accounts.get(accountId);
    require_(account, `unknown account ${accountId}`);
    const at = new Date(this.now()).toISOString();
    account.spec = { ...account.spec, expiresAt: at };
    return at;
  }

  // ---------- Windows ----------

  private fixedStart(window: Window, at: number): number {
    const size = window.spec.sizeSeconds * 1000;
    return window.anchorMs + Math.floor((at - window.anchorMs) / size) * size;
  }

  private inWindow(window: Window, at: number): Entry[] {
    const size = window.spec.sizeSeconds * 1000;
    const from = window.spec.kind === 'FIXED' ? this.fixedStart(window, at) : at - size + 1;
    return window.entries.filter((e) => e.at >= from && e.at <= at);
  }

  private consumed(window: Window, at: number): number {
    return this.inWindow(window, at).reduce((sum, e) => sum + e.amount, 0);
  }

  /** When room for `needed` units appears; for an untouched rolling window, `null`. */
  private resetsAt(window: Window, at: number, needed = 1): number | null {
    const size = window.spec.sizeSeconds * 1000;
    if (window.spec.kind === 'FIXED') return this.fixedStart(window, at) + size;
    let used = this.consumed(window, at);
    const entries = this.inWindow(window, at).sort((a, b) => a.at - b.at);
    for (const entry of entries) {
      used -= entry.amount;
      if (used + needed <= window.spec.allowance) return entry.at + size;
    }
    const last = entries.at(-1);
    return last ? last.at + size : null;
  }

  private ownersOf(account: Account): { owner: Owner; scope: 'account' | 'group' }[] {
    const group = account.spec.groupId ? this.groups.get(account.spec.groupId) : undefined;
    return [
      { owner: account, scope: 'account' as const },
      ...(group ? [{ owner: group, scope: 'group' as const }] : []),
    ];
  }

  admit(account: Account, model: string, inputTokens: number, outputTokens: number): Admission {
    const at = this.now();
    const owners = this.ownersOf(account);
    for (const { owner, scope } of owners) {
      if (owner.concurrency !== null && owner.counters.inFlight >= owner.concurrency) {
        owner.counters.rejectedConcurrency += 1;
        if (owner !== account) account.counters.rejectedConcurrency += 1;
        return { ok: false, cause: 'concurrency', scope, resetsAt: at + 1000, key: null };
      }
    }
    const amounts: { window: Window; amount: number }[] = [];
    for (const { owner, scope } of owners) {
      for (const window of owner.windows.values()) {
        if (window.spec.model !== undefined && window.spec.model !== model) continue;
        const amount = {
          REQUESTS: 1,
          TOKENS_TOTAL: inputTokens + outputTokens,
          TOKENS_INPUT: inputTokens,
          TOKENS_OUTPUT: outputTokens,
        }[window.spec.unit];
        if (this.consumed(window, at) + amount > window.spec.allowance) {
          owner.counters.rejectedQuota += 1;
          if (owner !== account) account.counters.rejectedQuota += 1;
          return {
            ok: false,
            cause: 'quota',
            scope,
            resetsAt: this.resetsAt(window, at, amount) ?? at + window.spec.sizeSeconds * 1000,
            key: window.spec.key,
          };
        }
        amounts.push({ window, amount });
      }
    }

    const charged: { window: Window; entry: Entry }[] = [];
    for (const { window, amount } of amounts) {
      const horizon = at - window.spec.sizeSeconds * 2000 - MAX_DELAY_KEPT_MS;
      if (window.entries[0] && window.entries[0].at < horizon) {
        window.entries = window.entries.filter((e) => e.at >= horizon);
      }
      const entry = { at, amount };
      window.entries.push(entry);
      window.peak = Math.max(window.peak, this.consumed(window, at));
      charged.push({ window, entry });
    }
    for (const { owner } of owners) {
      const c = owner.counters;
      c.accepted += 1;
      c.inputTokens += inputTokens;
      c.outputTokens += outputTokens;
      c.inFlight += 1;
      c.peakInFlight = Math.max(c.peakInFlight, c.inFlight);
    }

    let released = false;
    let refunded = 0;
    return {
      ok: true,
      ticket: {
        refundOutput: (tokens) => {
          const back = Math.max(0, Math.min(tokens, outputTokens - refunded));
          refunded += back;
          for (const { window, entry } of charged) {
            if (window.spec.unit === 'TOKENS_TOTAL' || window.spec.unit === 'TOKENS_OUTPUT') {
              entry.amount -= back;
            }
          }
          for (const { owner } of owners) owner.counters.outputTokens -= back;
        },
        release: () => {
          if (released) return;
          released = true;
          for (const { owner } of owners) owner.counters.inFlight -= 1;
        },
      },
    };
  }

  /** The supplier's own report, optionally as it stood `delayMs` ago. */
  usage(account: Account, delayMs: number): { reportedAt: number; windows: UsageWindowWire[] } {
    const at = this.now() - delayMs;
    const windows: UsageWindowWire[] = [];
    for (const { owner, scope } of this.ownersOf(account)) {
      for (const window of owner.windows.values()) {
        const reset = this.resetsAt(window, at);
        windows.push({
          key: window.spec.key,
          unit: window.spec.unit,
          allowance: account.spec.hideAllowance ? null : String(window.spec.allowance),
          consumed: String(this.consumed(window, at)),
          resetsAt: reset === null ? null : new Date(reset).toISOString(),
          shared: scope === 'group',
          ...(window.spec.model === undefined ? {} : { model: window.spec.model }),
        });
      }
    }
    return { reportedAt: at, windows };
  }

  // ---------- Faults ----------

  setFault(fault: FaultSpec): void {
    const { accountId, ...rest } = fault;
    require_(
      accountId === undefined || accountId === null || this.accounts.has(accountId),
      `unknown account ${accountId}`,
    );
    if (rest.latencyMs) {
      const { min, max } = rest.latencyMs;
      require_(min >= 0 && max >= min && max <= 600_000, 'latencyMs needs 0 <= min <= max');
    }
    if (rest.errorRate !== undefined) {
      require_(rest.errorRate >= 0 && rest.errorRate <= 1, 'errorRate must be between 0 and 1');
    }
    if (rest.serverError !== undefined) {
      require_(rest.serverError >= 500 && rest.serverError <= 599, 'serverError must be 5xx');
    }
    if (rest.times !== undefined) require_(positiveInt(rest.times), 'times');
    const target = accountId ?? '';
    this.faultCounters.delete(target);
    if (Object.keys(rest).length === 0) this.faults.delete(target);
    else this.faults.set(target, fault);
  }

  /** The account's fault set, else the global one. */
  faultFor(account: Account | null): { fault: FaultSpec; target: string } {
    const own = account ? this.faults.get(account.id) : undefined;
    if (own && account) return { fault: own, target: account.id };
    return { fault: this.faults.get('') ?? {}, target: '' };
  }

  private counterOf(target: string): { errorDebt: number; used: number; seq: number } {
    let counter = this.faultCounters.get(target);
    if (!counter) {
      counter = { errorDebt: 0, used: 0, seq: 0 };
      this.faultCounters.set(target, counter);
    }
    return counter;
  }

  /** Deterministic latency inside the range. */
  latency(account: Account | null): number {
    const { fault, target } = this.faultFor(account);
    if (!fault.latencyMs) return 0;
    const { min, max } = fault.latencyMs;
    const counter = this.counterOf(target);
    counter.seq += 1;
    return min + ((counter.seq * 7919) % (max - min + 1));
  }

  /** Which injected failure this chat request gets; consumes `times` and the error-rate share. */
  chatFault(account: Account): {
    serverError: number | null;
    rateLimit: FaultSpec['rateLimit'] | null;
    cutAfter: number | null;
    chunkDelayMs: number;
  } {
    const { fault, target } = this.faultFor(account);
    const counter = this.counterOf(target);
    let serverError: number | null = null;
    let rateLimit: FaultSpec['rateLimit'] | null = null;
    let cutAfter: number | null = null;
    const limited = fault.times !== undefined && counter.used >= fault.times;
    if (!limited) {
      serverError = fault.serverError ?? null;
      rateLimit = fault.rateLimit ?? null;
      cutAfter = fault.midStreamCut?.afterTokens ?? null;
      if (serverError !== null || rateLimit !== null || cutAfter !== null) counter.used += 1;
    }
    if (serverError === null && fault.errorRate) {
      counter.errorDebt += fault.errorRate;
      if (counter.errorDebt >= 1 - 1e-9) {
        counter.errorDebt -= 1;
        serverError = 503;
      }
    }
    return { serverError, rateLimit, cutAfter, chunkDelayMs: fault.chunkDelayMs ?? 0 };
  }

  // ---------- State ----------

  private ownerState(owner: Owner): OwnerStateWire {
    const at = this.now();
    const windows: WindowStateWire[] = [...owner.windows.values()].map((window) => {
      const reset = this.resetsAt(window, at);
      return {
        key: window.spec.key,
        unit: window.spec.unit,
        kind: window.spec.kind,
        allowance: window.spec.allowance,
        consumed: this.consumed(window, at),
        peak: window.peak,
        resetsAt: reset === null ? null : new Date(reset).toISOString(),
        model: window.spec.model ?? null,
      };
    });
    return { id: owner.id, concurrency: owner.concurrency, ...owner.counters, windows };
  }

  snapshot(): { accounts: AccountStateWire[]; groups: OwnerStateWire[]; faults: FaultSpec[] } {
    return {
      accounts: [...this.accounts.values()].map((a) => ({
        ...this.ownerState(a),
        groupId: a.spec.groupId ?? null,
        expiresAt: a.spec.expiresAt ?? null,
      })),
      groups: [...this.groups.values()].map((g) => this.ownerState(g)),
      faults: [...this.faults.values()],
    };
  }
}
