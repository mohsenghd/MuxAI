// HTTP surface of the SYNTHETIC supplier (S04 section 6). Loopback only. No AI model is behind
// it and nothing here represents a real supplier.
import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { ContractedState } from './contracted.ts';
import { ControlError, SupplierState } from './engine.ts';
import type { Account, Ticket } from './engine.ts';
import { DEFAULT_CONTROL_TOKEN, SYNTHETIC_HEADER } from './types.ts';
import type {
  AccountsRequest,
  ClockRequest,
  ContractedAccountsRequest,
  ContractedFaultSpec,
  FaultSpec,
} from './types.ts';

const MAX_BODY = 8 * 1024 * 1024;
const LOOPBACK = new Set(['127.0.0.1', '::1', 'localhost']);

export interface SyntheticSupplierOptions {
  /** 0 = any free port. */
  port?: number;
  /** A loopback address; anything else is refused. */
  host?: string;
  controlToken?: string;
  /** Base clock of the supplier; `/__control/clock` works on top of it. */
  clock?: () => Date;
}

export interface SyntheticSupplier {
  /** For example `http://127.0.0.1:4153` (no trailing slash). */
  url: string;
  port: number;
  close(): Promise<void>;
}

function send(
  res: ServerResponse,
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): void {
  res.writeHead(status, {
    'content-type': 'application/json',
    [SYNTHETIC_HEADER]: 'true',
    ...headers,
  });
  res.end(JSON.stringify(body));
}

const fail = (
  res: ServerResponse,
  status: number,
  code: string,
  message: string,
  headers: Record<string, string> = {},
): void =>
  send(
    res,
    status,
    { error: { type: code, code, message: `[synthetic supplier] ${message}` } },
    headers,
  );

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) throw new ControlError('request body too large');
    chunks.push(chunk as Buffer);
  }
  if (size === 0) return {};
  let body: unknown;
  try {
    body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new ControlError('body is not JSON');
  }
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new ControlError('body must be a JSON object');
  }
  return body;
}

const bearer = (req: IncomingMessage): string =>
  /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1] ?? '';

const sha = (value: string): Buffer => createHash('sha256').update(value).digest();

function quotaHeaders(scope: string, resetsAt: number, now: number): Record<string, string> {
  return {
    'x-quota-scope': scope,
    'x-quota-reset': new Date(resetsAt).toISOString(),
    'retry-after': String(Math.max(1, Math.ceil((resetsAt - now) / 1000))),
  };
}

// ---------- Deterministic tokens ----------

/** The supplier's prompt count: a quarter token per UTF-16 unit plus a little per message. */
export function syntheticInputTokens(messages: unknown[]): number {
  let tokens = 3;
  for (const message of messages) {
    const content = (message as { content?: unknown } | null)?.content;
    const text =
      typeof content === 'string'
        ? content
        : Array.isArray(content)
          ? content
              .map((part) => (part as { text?: unknown }).text)
              .filter((t) => typeof t === 'string')
              .join('')
          : '';
    tokens += 4 + Math.ceil(text.length / 4);
  }
  return tokens;
}

/** Output as four-character tokens; the same request always gives the same text. */
export function syntheticOutput(
  model: string,
  messages: unknown[],
  length: number | undefined,
): string[] {
  const digest = sha(JSON.stringify(messages)).toString('hex').slice(0, 8);
  const notice =
    'This is a SYNTHETIC response from the MuxAI synthetic supplier. No AI model produced it. ' +
    `Model: ${model}. Request digest: ${digest}.`;
  const count = length ?? Math.ceil(notice.length / 4);
  let text = notice;
  while (text.length < count * 4) text += ' synthetic filler';
  return Array.from({ length: count }, (_, i) => text.slice(i * 4, i * 4 + 4));
}

// ---------- Contracted mode ----------

async function contractedControl(
  state: SupplierState,
  contracted: ContractedState,
  method: string,
  path: string,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  if (method === 'GET' && path === '/__control/contracted/state') {
    return send(res, 200, contracted.snapshot(state.now()));
  }
  if (method !== 'POST') return fail(res, 404, 'not_found', 'no such control route');
  const body = (await readJson(req)) as Record<string, unknown>;
  switch (path) {
    case '/__control/contracted/accounts':
      return send(res, 200, { accounts: contracted.upsert(body as ContractedAccountsRequest) });
    case '/__control/contracted/faults':
      contracted.setFault(body as ContractedFaultSpec);
      return send(res, 200, { ok: true });
    case '/__control/contracted/expire':
      if (typeof body.accountId !== 'string') throw new ControlError('accountId is required');
      return send(res, 200, { expiresAt: contracted.expire(body.accountId, state.now()) });
    default:
      return fail(res, 404, 'not_found', 'no such control route');
  }
}

async function contractedSupplier(
  state: SupplierState,
  contracted: ContractedState,
  method: string,
  route: string,
  req: IncomingMessage,
  res: ServerResponse,
  sequence: number,
): Promise<void> {
  const chatRoute = method === 'POST' && route === '/chat/completions';
  const getRoute =
    method === 'GET' &&
    (route === '/account' || route === '/account/usage' || route === '/user/balance');
  if (!chatRoute && !getRoute) return fail(res, 404, 'not_found', 'no such route');

  const invalidKey = () => fail(res, 401, 'invalid_api_key', 'invalid API key');
  const found = contracted.find(bearer(req));
  if (!found) {
    contracted.unknownKeyRefusals += 1;
    return invalidKey();
  }
  const { account: owner, keyIndex } = found;
  const { kind, fault } = contracted.takeFault(owner, chatRoute);
  // A key of another region is refused like any other invalid key, as sellers do.
  if (kind === 'invalidKey' || kind === 'regionMismatch') {
    owner.refusals.invalidKey += 1;
    return invalidKey();
  }
  if (kind === 'rateLimit') {
    owner.refusals.rateLimit += 1;
    const resetsAt = state.now() + (fault.rateLimit?.resetSeconds ?? 60) * 1000;
    return fail(
      res,
      429,
      'rate_limit_exceeded',
      'rate limit',
      quotaHeaders('account', resetsAt, state.now()),
    );
  }
  if (kind === 'serverError') {
    return fail(res, fault.serverError ?? 503, 'temporarily_unavailable', 'injected failure');
  }
  const expired = contracted.isExpired(owner, state.now());
  const restricted = () =>
    fail(res, 403, 'policy_restricted', 'the account is restricted by supplier policy');

  if (getRoute) {
    // Accepted and never answered; the server's close ends it.
    if (kind === 'timeout') return;
    if (kind === 'malformedBody') return malformed(res);
    if (route === '/account') {
      return send(res, 200, {
        object: 'account',
        synthetic: true,
        id: owner.id,
        plan: owner.spec.plan ?? 'synthetic-bundle',
        expiresAt: owner.spec.expiresAt ?? null,
        state: kind === 'policyRestriction' ? 'restricted' : expired ? 'expired' : 'active',
        models: owner.spec.models ?? null,
        cost: null,
      });
    }
    if (route === '/account/usage') {
      if (kind === 'policyRestriction') return restricted();
      if (owner.spec.usageReport === false) {
        return fail(res, 404, 'usage_report_unavailable', 'no usage report for this account');
      }
      return send(res, 200, {
        object: 'account.usage',
        synthetic: true,
        accountId: owner.id,
        reportedAt: new Date(state.now()).toISOString(),
        windows: contracted.usageWindows(owner),
      });
    }
    const balance = contracted.balance(owner);
    return balance
      ? send(res, 200, balance)
      : fail(res, 404, 'balance_unavailable', 'no balance answer for this account');
  }

  if (kind === 'policyRestriction') return restricted();
  if (expired) {
    owner.refusals.expired += 1;
    return fail(res, 402, 'subscription_expired', 'the term has ended');
  }
  const sharedExhausted = () =>
    fail(res, 429, 'shared_quota_exhausted', 'the shared group quota is used up', {
      'x-quota-scope': 'group',
      'x-quota-key': 'group-bundle',
    });
  if (kind === 'sharedQuotaExhausted') {
    owner.refusals.sharedQuota += 1;
    return sharedExhausted();
  }

  const body = (await readJson(req)) as Record<string, unknown>;
  const { model, messages } = body;
  if (typeof model !== 'string' || !Array.isArray(messages) || messages.length === 0) {
    return fail(res, 400, 'invalid_request', 'model and messages are required');
  }
  if (
    !model.startsWith('synthetic-') ||
    (owner.spec.models && !owner.spec.models.includes(model))
  ) {
    return fail(res, 404, 'model_not_found', 'this account does not offer that model');
  }
  const maxTokens = body.max_tokens ?? body.max_completion_tokens ?? null;
  if (maxTokens !== null && !(Number.isSafeInteger(maxTokens) && (maxTokens as number) >= 1)) {
    return fail(res, 400, 'invalid_request', 'max_tokens must be a positive integer');
  }

  const natural = syntheticOutput(model, messages, owner.spec.responseTokens);
  const tokens = maxTokens === null ? natural : natural.slice(0, maxTokens as number);
  const inputTokens = syntheticInputTokens(messages);
  const admission = contracted.admit(owner, keyIndex, inputTokens, tokens.length);
  if (!admission.ok) {
    if (admission.code === 'shared_quota_exhausted') return sharedExhausted();
    return fail(res, 402, 'bundle_exhausted', 'the prepaid bundle is used up', {
      'x-quota-scope': 'account',
      'x-quota-key': 'bundle',
    });
  }
  // Served: what is consumed below stays consumed even though the caller cannot read it.
  if (kind === 'timeout') {
    res.once('close', () => admission.ticket.release());
    return;
  }
  if (kind === 'malformedBody') {
    admission.ticket.release();
    return malformed(res, body.stream === true);
  }
  await respond(res, body.stream === true, {
    base: {
      id: `chatcmpl-synthetic-contracted-${sequence}`,
      created: Math.floor(state.now() / 1000),
      model,
      synthetic: true,
    },
    tokens,
    finish: tokens.length < natural.length ? 'length' : 'stop',
    usage: {
      usage: {
        prompt_tokens: inputTokens,
        completion_tokens: tokens.length,
        total_tokens: inputTokens + tokens.length,
      },
    },
    ticket: admission.ticket,
    cutAfter: kind === 'streamCut' ? (fault.streamCut?.afterTokens ?? 0) : null,
    chunkDelayMs: fault.chunkDelayMs ?? 0,
  });
}

/** A 200 whose body cannot be read. */
function malformed(res: ServerResponse, stream = false): void {
  res.writeHead(200, {
    [SYNTHETIC_HEADER]: 'true',
    'content-type': stream ? 'text/event-stream; charset=utf-8' : 'application/json',
  });
  res.end(stream ? 'data: {"choices": [\n\ndata: [DONE]\n\n' : '{"object": "broken",');
}

// ---------- Handlers ----------

async function chat(
  state: SupplierState,
  account: Account,
  req: IncomingMessage,
  res: ServerResponse,
  sequence: number,
): Promise<void> {
  const body = (await readJson(req)) as Record<string, unknown>;
  const model = body.model;
  const messages = body.messages;
  if (typeof model !== 'string' || !Array.isArray(messages) || messages.length === 0) {
    return fail(res, 400, 'invalid_request', 'model and messages are required');
  }
  const allowed = account.spec.models;
  if (!model.startsWith('synthetic-') || (allowed && !allowed.includes(model))) {
    return fail(res, 404, 'model_not_found', 'this account does not offer that model');
  }
  const maxTokens = body.max_tokens ?? body.max_completion_tokens;
  if (maxTokens !== undefined && maxTokens !== null) {
    if (typeof maxTokens !== 'number' || !Number.isSafeInteger(maxTokens) || maxTokens < 1) {
      return fail(res, 400, 'invalid_request', 'max_tokens must be a positive integer');
    }
  }

  const fault = state.chatFault(account);
  if (fault.serverError !== null) {
    return fail(res, fault.serverError, 'temporarily_unavailable', 'injected temporary failure');
  }
  if (fault.rateLimit) {
    const resetsAt = state.now() + (fault.rateLimit.resetSeconds ?? 60) * 1000;
    return fail(
      res,
      429,
      'quota_exceeded',
      'injected rate limit',
      quotaHeaders(fault.rateLimit.scope ?? 'account', resetsAt, state.now()),
    );
  }

  const natural = syntheticOutput(model, messages, account.spec.responseTokens);
  const tokens = typeof maxTokens === 'number' ? natural.slice(0, maxTokens) : natural;
  const inputTokens = syntheticInputTokens(messages);
  const admission = state.admit(account, model, inputTokens, tokens.length);
  if (!admission.ok) {
    return fail(
      res,
      429,
      admission.cause === 'quota' ? 'quota_exceeded' : 'concurrency_limit_exceeded',
      admission.cause === 'quota' ? 'quota window exhausted' : 'too many concurrent requests',
      {
        ...quotaHeaders(admission.scope, admission.resetsAt, state.now()),
        ...(admission.key ? { 'x-quota-key': encodeURIComponent(admission.key) } : {}),
      },
    );
  }

  const usage = account.spec.estimatedOnly
    ? {}
    : {
        usage: {
          prompt_tokens: inputTokens,
          completion_tokens: tokens.length,
          total_tokens: inputTokens + tokens.length,
        },
      };
  const finish = tokens.length < natural.length ? 'length' : 'stop';
  const base = {
    id: `chatcmpl-synthetic-${sequence}`,
    created: Math.floor(state.now() / 1000),
    model,
    synthetic: true,
  };
  await respond(res, body.stream === true, {
    base,
    tokens,
    finish,
    usage,
    ticket: admission.ticket,
    cutAfter: fault.cutAfter,
    chunkDelayMs: fault.chunkDelayMs,
  });
}

interface Reply {
  base: Record<string, unknown>;
  tokens: string[];
  finish: string;
  usage: object;
  ticket: Ticket;
  cutAfter: number | null;
  chunkDelayMs: number;
}

async function respond(res: ServerResponse, stream: boolean, reply: Reply): Promise<void> {
  const { base, tokens, ticket, cutAfter, chunkDelayMs } = reply;
  let sent = 0;
  let settled = false;
  const finish = (): void => {
    if (settled) return;
    settled = true;
    ticket.refundOutput(tokens.length - sent);
    ticket.release();
  };
  // Runs when the caller goes away as well as after a normal end.
  res.once('close', finish);
  const gone = (): boolean => res.destroyed || res.writableEnded;
  const limit = cutAfter === null ? tokens.length : Math.min(cutAfter, tokens.length);
  const headers = { [SYNTHETIC_HEADER]: 'true' };

  if (!stream) {
    if (chunkDelayMs > 0) await sleep(chunkDelayMs * limit);
    if (gone()) return;
    if (cutAfter !== null) {
      sent = limit;
      finish();
      res.writeHead(200, { ...headers, 'content-type': 'application/json' });
      res.write('{"id":', () => res.destroy());
      return;
    }
    sent = tokens.length;
    finish();
    return send(res, 200, {
      ...base,
      object: 'chat.completion',
      choices: [
        {
          index: 0,
          message: { role: 'assistant', content: tokens.join('') },
          finish_reason: reply.finish,
        },
      ],
      ...reply.usage,
    });
  }

  res.writeHead(200, {
    ...headers,
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache',
  });
  const chunk = (delta: object, extra: object = {}, finishReason: string | null = null): string =>
    `data: ${JSON.stringify({
      ...base,
      object: 'chat.completion.chunk',
      choices: [{ index: 0, delta, finish_reason: finishReason }],
      ...extra,
    })}\n\n`;
  res.write(chunk({ role: 'assistant' }));
  for (let i = 0; i < limit; i += 1) {
    if (chunkDelayMs > 0) await sleep(chunkDelayMs);
    if (gone()) return;
    res.write(chunk({ content: tokens[i] }));
    sent += 1;
  }
  if (cutAfter !== null) {
    finish();
    // An empty write flushes what was queued before the connection is destroyed.
    res.write('', () => res.destroy());
    return;
  }
  finish();
  res.end(`${chunk({}, reply.usage, reply.finish)}data: [DONE]\n\n`);
}

function account(state: SupplierState, found: Account) {
  const expired = state.isExpired(found);
  const restricted = state.faultFor(found).fault.policyRestriction === true;
  return {
    object: 'account',
    synthetic: true,
    id: found.id,
    plan: found.spec.plan ?? 'synthetic-plan',
    expiresAt: found.spec.expiresAt ?? null,
    state: restricted ? 'restricted' : expired ? 'expired' : 'active',
    models: found.spec.models ?? null,
    cost: found.spec.cost ?? null,
  };
}

async function control(
  state: SupplierState,
  method: string,
  path: string,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  if (method === 'GET' && path === '/__control/state') {
    return send(res, 200, {
      synthetic: true,
      now: new Date(state.now()).toISOString(),
      ...state.snapshot(),
    });
  }
  if (method !== 'POST') return fail(res, 404, 'not_found', 'no such control route');
  const body = (await readJson(req)) as Record<string, unknown>;
  switch (path) {
    case '/__control/reset':
      state.reset();
      return send(res, 200, { ok: true });
    case '/__control/accounts': {
      const { groups = [], accounts = [] } = body as AccountsRequest;
      if (!Array.isArray(groups) || !Array.isArray(accounts)) {
        throw new ControlError('groups and accounts must be arrays');
      }
      return send(res, 200, { accounts: state.upsert(groups, accounts) });
    }
    case '/__control/clock':
      return send(res, 200, {
        now: new Date(state.setClock(body as ClockRequest)).toISOString(),
      });
    case '/__control/faults':
      state.setFault(body as FaultSpec);
      return send(res, 200, { ok: true });
    case '/__control/expire':
      if (typeof body.accountId !== 'string') throw new ControlError('accountId is required');
      return send(res, 200, { expiresAt: state.expire(body.accountId) });
    default:
      return fail(res, 404, 'not_found', 'no such control route');
  }
}

export async function startSyntheticSupplier(
  options: SyntheticSupplierOptions = {},
): Promise<SyntheticSupplier> {
  const requested = options.host ?? '127.0.0.1';
  if (!LOOPBACK.has(requested)) {
    throw new Error(`The synthetic supplier binds to loopback only, not "${requested}".`);
  }
  const host = requested === 'localhost' ? '127.0.0.1' : requested;
  const token = options.controlToken ?? DEFAULT_CONTROL_TOKEN;
  if (token.length < 16) throw new Error('The control token needs at least 16 characters.');
  const tokenHash = sha(token);
  const state = new SupplierState(options.clock);
  const contracted = new ContractedState();
  let sequence = 0;

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = req.method ?? 'GET';
    const path = (req.url ?? '/').split('?')[0] ?? '/';
    // A web page on another name that resolves here (DNS rebinding) is turned away.
    const hostname = (req.headers.host ?? '').replace(/:\d+$/, '').replace(/^\[|\]$/g, '');
    if (!LOOPBACK.has(hostname)) return fail(res, 403, 'forbidden_host', 'loopback only');

    if (path.startsWith('/__control/')) {
      if (!timingSafeEqual(sha(bearer(req)), tokenHash)) {
        return fail(res, 401, 'control_unauthorized', 'control token required');
      }
      if (path.startsWith('/__control/contracted/')) {
        return contractedControl(state, contracted, method, path, req, res);
      }
      // One reset for both modes.
      if (path === '/__control/reset' && method === 'POST') contracted.reset();
      return control(state, method, path, req, res);
    }
    if (path.startsWith('/contracted/v1/')) {
      const route = path.slice('/contracted/v1'.length);
      sequence += 1;
      return contractedSupplier(state, contracted, method, route, req, res, sequence);
    }

    const chatRoute = method === 'POST' && path === '/v1/chat/completions';
    const usageRoute = method === 'GET' && path === '/v1/account/usage';
    const accountRoute = method === 'GET' && path === '/v1/account';
    if (!chatRoute && !usageRoute && !accountRoute) {
      return fail(res, 404, 'not_found', 'no such route');
    }

    const found = state.find(bearer(req));
    const delay = state.latency(found);
    if (delay > 0) await sleep(delay);
    if (!found || state.faultFor(found).fault.authFailure) {
      return fail(res, 401, 'invalid_api_key', 'invalid API key');
    }
    if (accountRoute) return send(res, 200, account(state, found));

    const { fault } = state.faultFor(found);
    if (fault.policyRestriction) {
      return fail(res, 403, 'policy_restricted', 'the account is restricted by supplier policy');
    }
    if (usageRoute) {
      if (found.spec.usageReport === false) {
        return fail(res, 404, 'usage_report_unavailable', 'no usage report for this account');
      }
      if (fault.usageReportOutage) {
        return fail(res, 503, 'temporarily_unavailable', 'usage reporting is down');
      }
      const report = state.usage(found, fault.usageReportDelayMs ?? 0);
      return send(res, 200, {
        object: 'account.usage',
        synthetic: true,
        accountId: found.id,
        reportedAt: new Date(report.reportedAt).toISOString(),
        windows: report.windows,
      });
    }
    if (state.isExpired(found)) {
      return fail(res, 402, 'subscription_expired', 'the subscription term has ended');
    }
    sequence += 1;
    return chat(state, found, req, res, sequence);
  }

  const server: Server = createServer((req, res) => {
    handle(req, res).catch((error: unknown) => {
      if (res.headersSent) return void res.destroy();
      if (error instanceof ControlError) return fail(res, 400, 'invalid_request', error.message);
      console.error('synthetic supplier:', error);
      fail(res, 500, 'internal_error', 'unexpected error');
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port ?? 0, host, resolve);
  });
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://${host === '::1' ? '[::1]' : host}:${port}`,
    port,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
        server.closeAllConnections();
      }),
  };
}
