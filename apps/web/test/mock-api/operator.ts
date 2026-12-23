// Verification-only fixtures for the operator, reseller and limit endpoints (see server.ts).
import {
  accessRequestDtoSchema,
  adminModelDtoSchema,
  adminPlanDtoSchema,
  adminPriceDtoSchema,
  adminSubscriptionDtoSchema,
  adminTransactionDtoSchema,
  adminUserDtoSchema,
  adminWalletDtoSchema,
  adminWorkspaceDetailDtoSchema,
  adminWorkspaceDtoSchema,
  auditEntryDtoSchema,
  billingSettingsDtoSchema,
  financialSummaryDtoSchema,
  gatewayHealthDtoSchema,
  ledgerCheckDtoSchema,
  limitStatusDtoSchema,
  providerCreditEntryDtoSchema,
  providerDtoSchema,
  providerKindDtoSchema,
  rateLimitRuleDtoSchema,
  reconciliationHoldDtoSchema,
  reconciliationUsageDtoSchema,
  resellerCreditDtoSchema,
  resellerCustomerDtoSchema,
  resellerCustomerUsageDtoSchema,
  routeCostDtoSchema,
  routeUsageDtoSchema,
  routingSettingsSchema,
  systemHealthSchema,
  transferDtoSchema,
} from '@muxai/contracts';

const now = Date.now();
const ago = (hours: number) => new Date(now - hours * 3_600_000).toISOString();
const usd = (v: string) => `${v.split('.')[0]}.${(v.split('.')[1] ?? '').padEnd(9, '0')}`;
const prices = { input: usd('0.5'), cachedInput: usd('0.1'), cacheWrite: usd('0'), output: usd('1.5') };
const name = 'شرکت نمونه آزمایشی';

const workspace = adminWorkspaceDtoSchema.parse({ id: 'w1', name, type: 'ORGANIZATION', status: 'ACTIVE', isReseller: true, reseller: null, memberCount: 2, createdAt: ago(900) });
const customer = resellerCustomerDtoSchema.parse({ id: 'w3', name: 'Mock Customer Co', status: 'ACTIVE', createdAt: ago(500), adminMail: { status: 'FAILED', reason: 'RECIPIENT_REJECTED', at: ago(2) } });
const detail = adminWorkspaceDetailDtoSchema.parse({
  ...workspace,
  members: [{ userId: 'u2', email: 'member.with.a.long.address@mock.test', name: 'Sara Member', role: 'MEMBER', status: 'ACTIVE', allowedModels: null, joinedAt: ago(300) }],
  customers: [customer],
  openInvitations: [],
});
const transaction = adminTransactionDtoSchema.parse({
  id: 'lt2', type: 'PAYMENT', workspaceId: 'w1', counterpartyWorkspaceId: null, createdAt: ago(5),
  legs: [{ from: 'platform:clearing', to: 'wallet:w1:available', amount: usd('10') }],
  externalReference: 'TRX-884213', relatedRequestId: null, relatedTransactionId: null, actorUserId: 'u1', note: null,
});
const summary = financialSummaryDtoSchema.parse({
  ...Object.fromEntries(
    ['depositRefunds', 'subscriptionPayments', 'subscriptionRefunds', 'creditGranted', 'creditExpired', 'resellerTransfers', 'promoUsage', 'writtenOff', 'usageRefunds', 'subscriptionRevenue'].map((k) => [k, usd('0')]),
  ),
  deposits: usd('30'), meteredUsage: usd('1.284'), paidUsage: usd('1.284'), netServiceRevenue: usd('1.284'), supplierCost: usd('0.9'),
  grossProfit: usd('0.384'), grossMarginBps: 2990, pendingCostRecords: 1, creditLiability: usd('28.716'), walletLiability: usd('28.716'), deferredRevenue: usd('0'),
});
const provider = providerDtoSchema.parse({
  id: 'pr1', kind: 'demo', name: 'Demo provider', baseUrl: 'http://demo.invalid/v1', enabled: true, demo: true, status: 'ready',
  credentials: { configured: true, hints: { apiKey: 'ab12' }, updatedAt: ago(10) }, options: {}, renewalDate: '2027-01-15',
  health: { status: 'HEALTHY', checkedAt: ago(1), latencyMs: 12, detail: null },
  balance: { confirmed: usd('100'), confirmedAt: ago(20), estimated: usd('99.1'), unmeteredAttempts: 2, lowBalanceThreshold: usd('10'), low: false },
  routeCount: 1, createdAt: ago(100), updatedAt: ago(1),
});
const cost = routeCostDtoSchema.parse({ id: 'c1', routeId: 'r1', supplierPrices: prices, procurementFeeBps: 500, landedCosts: prices, effectiveFrom: ago(50), source: 'mock price list', current: true, createdAt: ago(50) });
const model = adminModelDtoSchema.parse({
  id: 'muxai/demo-fast', displayName: 'Demo Fast', kind: 'CHAT',
  capabilities: { streaming: true, tools: true, structuredOutput: true, vision: false, embeddings: false, image: false, audio: false, video: false },
  contextWindow: 128000, maxOutputTokens: 4096, enabled: true, demo: true, media: null, updatedAt: ago(2),
  routes: [{ id: 'r1', modelId: 'muxai/demo-fast', providerId: 'pr1', providerName: 'Demo provider', upstreamModel: 'demo-fast-upstream', enabled: true, priority: 100, disabledCapabilities: [], contextWindow: null, maxConcurrency: 10, firstContentTimeoutMs: 30000, idleTimeoutMs: 30000, totalTimeoutMs: 120000, options: {}, currentCost: cost }],
});
const price = adminPriceDtoSchema.parse({ priceVersionId: 'pv1', modelId: 'muxai/demo-fast', scope: 'PUBLIC', workspaceId: null, prices, targetMarginBps: null, effectiveMarginBps: 3000, withdrawn: false, effectiveAt: ago(60), createdAt: ago(60), createdByUserId: 'u1', note: null });
const plan = adminPlanDtoSchema.parse({ id: 'pl1', versionId: 'plv1', name: 'Team', description: 'Shared chat for small teams', monthlyPrice: usd('40'), annualPrice: null, seatCount: 2, allowancePerSeat: usd('10'), allowedModels: null, rateLimits: [], tools: [], renewalRule: 'MANUAL', apiCreditGrant: usd('0'), version: 1, active: true, createdAt: ago(100), updatedAt: ago(100) });
const settings = billingSettingsDtoSchema.parse({ tomanPerUsd: '300000', taxBps: 1000, defaultTargetMarginBps: 3000, reservationTtlSeconds: 900, seller: { legalName: null, address: null, taxId: null }, payee: { bankName: 'Mock Bank', accountHolder: null, accountNumber: null, iban: 'IR000000000000000000000000' }, updatedAt: ago(10) });
const system = systemHealthSchema.parse({
  status: 'ok', generatedAt: ago(0), uptimeSeconds: 7260, memory: { rssBytes: 209715200, heapUsedBytes: 94371840, heapTotalBytes: 125829120 },
  eventLoopLag: { meanMs: 1.2, p99Ms: 4.5, maxMs: 9 }, database: { ok: true, latencyMs: 2 }, redis: { ok: true, latencyMs: 1 },
  jobs: { queues: [{ queue: 'billing.expire-reservations', waiting: 0, active: 0, failed: 0 }] },
  routes: [{ name: 'POST /v1/chat/completions', count: 40, clientErrors: 2, serverErrors: 0, avgMs: 120, p95Ms: 240, maxMs: 400 }],
  operations: [],
});
const gateway = gatewayHealthDtoSchema.parse({
  generatedAt: ago(0), sharedState: 'redis', unconfirmedSettlements: 0,
  providers: [{ id: 'pr1', name: 'Demo provider', kind: 'demo', status: 'ready', checkedAt: ago(1), latencyMs: 12, detail: null, routes: [{ routeId: 'r1', modelId: 'muxai/demo-fast', upstreamModel: 'demo-fast-upstream', enabled: true, breaker: 'closed', pausedUntil: null, inFlight: 0, maxConcurrency: 10, attempts: 40, failures: 1, errorRate: 2.5, firstContentP50Ms: 80, firstContentP95Ms: 190, lastSuccessAt: ago(0.1), lastFailureAt: ago(0.5) }] }],
  recentFailures: [{ requestId: 'req_mockfail', workspaceId: 'w1', modelId: 'muxai/demo-fast', status: 'FAILED', errorCode: 'UPSTREAM_TIMEOUT', createdAt: ago(0.5), attempts: [] }],
});
const rule = rateLimitRuleDtoSchema.parse({ id: 'rl1', workspaceId: null, scope: 'api_key', targetId: null, targetName: null, window: '1m', maxRequests: 60, maxTokens: null, enabled: true, editable: true, updatedAt: ago(5) });
const audit = auditEntryDtoSchema.parse({ id: 'a1', occurredAt: ago(2), workspaceId: 'w1', actor: { type: 'USER', id: 'u1', name: 'Mock Operator' }, action: 'apikey.created', targetType: 'apiKey', targetId: 'k1', metadata: null, ip: '127.0.0.1' });
const spend = Array.from({ length: 30 }, (_, i) => ({ date: new Date(now - (29 - i) * 86_400_000).toISOString().slice(0, 10), amount: usd(`0.0${(i * 7) % 10}`), requests: (i * 3) % 11 }));

const list = (value: unknown[]) => ({ rows: value });
const routes: [RegExp, unknown][] = [
  [/^\/api\/admin\/workspaces$/, list([workspace])],
  [/^\/api\/admin\/workspaces\/[^/]+$/, detail],
  [/^\/api\/admin\/users$/, list([adminUserDtoSchema.parse({ id: 'u2', email: 'member.with.a.long.address@mock.test', name: 'Sara Member', status: 'ACTIVE', isPlatformOperator: false, createdAt: ago(300), resetMail: { status: 'SENT', reason: null, at: ago(2) }, memberships: [{ workspaceId: 'w1', workspaceName: name, role: 'MEMBER', status: 'ACTIVE' }] })])],
  [/^\/api\/admin\/access-requests$/, list([accessRequestDtoSchema.parse({ id: 'ar1', company: 'Mock Industries', name: 'Reza Mock', email: 'reza@mock.test', message: 'We would like to try the API.', status: 'NEW', createdAt: ago(8), handledAt: null })])],
  [/^\/api\/(admin|workspaces\/current)\/audit$/, list([audit])],
  [/^\/api\/admin\/billing\/wallets\/[^/]+$/, adminWalletDtoSchema.parse({ workspaceId: 'w1', workspaceName: name, available: usd('9.999877'), reserved: usd('0'), lots: [{ id: 'lot1', kind: 'PAID', originalAmount: usd('10'), remaining: usd('9.999877'), expiresAt: null, createdAt: ago(5) }] })],
  [/^\/api\/admin\/billing\/transactions$/, list([transaction])],
  [/^\/api\/admin\/subscriptions$/, list([adminSubscriptionDtoSchema.parse({ id: 'sub1', status: 'ACTIVE', plan, interval: 'MONTHLY', createdAt: ago(100), startsAt: ago(99), endsAt: ago(-600), cancelAtPeriodEnd: false, cancelledAt: null, openPaymentId: null, seats: [], workspaceId: 'w1', workspaceName: name })])],
  [/^\/api\/admin\/billing\/summary$/, summary],
  [/^\/api\/admin\/billing\/reconciliation$/, ledgerCheckDtoSchema.parse({ ok: true, checkedAt: ago(0), differences: [] })],
  [/^\/api\/admin\/billing\/reconciliation\/holds$/, list([reconciliationHoldDtoSchema.parse({ reservationId: 'rs1', requestId: 'req_mockhold', workspaceId: 'w1', workspaceName: name, modelId: 'muxai/demo-fast', funding: 'wallet', held: usd('0.004'), reason: 'stream interrupted', createdAt: ago(3), usageRecordId: null })])],
  [/^\/api\/admin\/billing\/reconciliation\/usage$/, list([reconciliationUsageDtoSchema.parse({ usageRecordId: 'ur9', requestId: 'req_mockusage', workspaceId: 'w1', workspaceName: name, modelId: 'muxai/demo-fast', funding: 'wallet', createdAt: ago(4), reasons: ['supplier_cost_unknown'], computedCharge: usd('0.001'), charged: usd('0.001'), writtenOff: usd('0'), supplierCost: null, knownSupplierCost: usd('0') })])],
  [/^\/api\/admin\/gateway\/route-usage$/, [routeUsageDtoSchema.parse({ routeId: 'r1', modelId: 'muxai/demo-fast', providerId: 'pr1', providerName: 'Demo provider', attempts: 40, successes: 39, inputTokens: 52000, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 12000, images: 0, audioSeconds: 0, videoSeconds: 0, supplierCost: usd('0.9'), unmeteredAttempts: 1 })]],
  [/^\/api\/admin\/provider-kinds$/, [providerKindDtoSchema.parse({ kind: 'openai_compatible', label: 'OpenAI compatible', availability: 'available', verification: 'unverified', defaultBaseUrl: null, sources: [], checkedOn: null, notes: [], credentialFields: [{ name: 'apiKey', label: 'API key', required: true }] }), providerKindDtoSchema.parse({ kind: 'demo', label: 'Demo', availability: 'demo_only', verification: 'not_applicable', defaultBaseUrl: null, sources: [], checkedOn: null, notes: [], credentialFields: [{ name: 'apiKey', label: 'API key', required: false }] })]],
  [/^\/api\/admin\/providers$/, [provider]],
  [/^\/api\/admin\/providers\/[^/]+$/, provider],
  [/^\/api\/admin\/providers\/[^/]+\/credit-entries$/, list([providerCreditEntryDtoSchema.parse({ id: 'ce1', type: 'PURCHASE', amount: usd('100'), fees: usd('3'), reference: 'INV-9', note: null, occurredAt: ago(40), createdByUserId: 'u1' })])],
  [/^\/api\/admin\/models$/, [model]],
  [/^\/api\/admin\/routes\/[^/]+\/costs$/, [cost]],
  [/^\/api\/admin\/routing$/, routingSettingsSchema.parse({ costWeight: 40, reliabilityWeight: 30, latencyWeight: 20, capacityWeight: 10, balanceTolerance: 5 })],
  [/^\/api\/admin\/pricing\/current$/, [price]],
  [/^\/api\/admin\/pricing\/history$/, list([price])],
  [/^\/api\/admin\/plans$/, [plan]],
  [/^\/api\/admin\/billing\/settings$/, settings],
  [/^\/api\/admin\/system\/health$/, system],
  [/^\/api\/admin\/gateway\/health$/, gateway],
  [/^\/api\/admin\/rate-limits$/, [rule]],
  [/^\/api\/workspaces\/current\/rate-limits$/, [{ ...rule, editable: false }]],
  [/^\/api\/limits$/, [limitStatusDtoSchema.parse({ scope: 'workspace', targetId: null, window: '1m', metric: 'requests', current: 45, limit: 60, remaining: 15, percent: 75, warning: 70, resetAt: ago(-0.01) })]],
  [/^\/api\/reseller\/customers$/, [customer]],
  [/^\/api\/reseller\/credit$/, resellerCreditDtoSchema.parse({ available: usd('50'), reserved: usd('0'), distributable: usd('40'), allocatedTotal: usd('12'), customers: [{ workspaceId: 'w3', name: 'Mock Customer Co', status: 'ACTIVE', available: usd('11.2'), reserved: usd('0'), allocatedTotal: usd('12'), spend30d: usd('0.8'), requests30d: 120 }] })],
  [/^\/api\/reseller\/credit\/customers\/[^/]+\/usage$/, resellerCustomerUsageDtoSchema.parse({ workspaceId: 'w3', name: 'Mock Customer Co', spend30d: usd('0.8'), requests30d: 120, dailySpend: spend, byModel: [{ modelId: 'muxai/demo-fast', amount: usd('0.8'), requests: 120 }] })],
  [/^\/api\/reseller\/credit\/transfers$/, list([transferDtoSchema.parse({ id: 't1', type: 'TRANSFER', customerWorkspaceId: 'w3', customerName: 'Mock Customer Co', amount: usd('12'), note: 'first allocation', createdAt: ago(30) })])],
];

/** The body of a GET response, or null when this module has no fixture for the path. */
export function operatorFixture(path: string): { data: unknown; nextCursor?: null } | null {
  const found = routes.find(([pattern]) => pattern.test(path));
  if (!found) return null;
  const value = found[1] as { rows?: unknown[] };
  return value && !Array.isArray(value) && value.rows ? { data: value.rows, nextCursor: null } : { data: value };
}
