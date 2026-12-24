// @muxai/contracts — the only place where cross-domain types live. Owner: ASTRA.
// Per-domain HTTP DTO files under ./http are owned by the backend domain owner.
//
// Changelog
// 0.1.0  Initial contracts from docs/planning/04-contracts.md. Additions to the plan:
//        RouteAttempt.landedUnitCosts/costVersionId (billing computes supplier cost from them),
//        Authorization.unitPrices, PricingPort, DirectoryPort, AccessPort, AuditPort,
//        NotificationPort, Clock, JobRegistry, AppError, MODEL_NOT_IN_PLAN, internal_error.
// 0.1.1  DirectoryPort.getApiKeySpendingLimit; CanonicalChatRequest gains seed, frequencyPenalty,
//        presencePenalty, parallelToolCalls, reasoningEffort (all optional).
// 0.1.2  CanonicalStreamEvent 'usage' gains optional `charged` (set by the orchestrator after settle).
// 0.1.3  AuditPort.record takes optional { transaction } (atomic audit); GatewayError code 'service_unavailable' (503);
//        DomainEvent gains 'workspace.deleted' and 'user.deleted'.
// 0.1.4  Media: CanonicalMediaRequest/Result, MediaSupport, ProviderAdapter.media?, ModelDescriptor.media,
//        GatewayClient.media/estimateMedia; GatewayDispatchPort (token GATEWAY_DISPATCH).
// 0.1.5  BillingPort.getWorkspaceCredit (used by identity before a workspace deletion).
// 0.1.6  RouteCostPort / RouteCost (token ROUTE_COST_PORT): billing's minimum-price check at publication.
// 0.1.7  BillingPort.closeWallet (workspace deletion closes the wallet in its own transaction).
// 0.1.8  DirectoryPort.isApiKeyActive (batch items re-check their key before they start).
// 0.1.9  CanonicalEmbeddingResult.charged; usdAmountInputSchema / positiveUsdAmountInputSchema (one
//        request schema for typed money: 1 to 9 fraction digits, normalised to the wire form).
// 0.1.10 Meta.mail ('none' | 'smtp', default 'none'): the web app words link dialogs by it.
// 0.1.11 PLAN_TOOLS / PlanTool: the vocabulary of plan `tools` (Studio features a seat may use).
// 0.1.12 provider.low_balance / provider.health_changed carry providerName and occurredAt.
// 0.2.0  Phase 2, Supply Orchestrator (docs/planning/phase2/S04-contracts.md): supply.ts (vocabulary,
//        SupplySourceRef, SupplySourceAdapter, agreement gate types, SupplyDirectoryPort,
//        SupplyCapacityPort, SupplyCostPort, SupplyHealthPort, SupplyConnectionPort and their tokens);
//        http/supply.ts (operator DTOs, one section per owner); ProviderKind 'synthetic_subscription';
//        RouteAttempt gains optional supplyAccountId, costBasis, planningUnitCosts, costRateId,
//        capacityReservationId, failureClass; DomainEvent gains the supply.* events.
// 0.2.1  CapacityScopes.poolMaxConcurrency (pool concurrency is enforced by the capacity engine),
//        SupplyDirectoryPort.quotaGroupExists.
// 0.2.2  RouteCost.providerId (optional; filled by the gateway).
// 0.2.3  AGREEMENT_CLAUSES 'routing_strategy'; IncidentInput.modelId; sourcesFor({ accountIds });
//        SupplyDirectoryPort.pools / SupplyPoolSummary.
// 0.2.4  wallet.low_balance.thresholdPercent is any configured percent; supply.margin_breach
//        severity; event billing.exchange_rate_expiring (H5).
// 0.2.5  SupplyReliabilityPort / SourceReliability (token SUPPLY_RELIABILITY_PORT).
// 0.2.6  SupplyCostPort.effectiveUnitCostsOf: batched cost-rate read, not cacheable by callers.
// 0.2.7  CapacitySettleInput: broken-off streams. Supplier ended it after content = counted
//        estimate; customer left or gateway timeout = usage null = whole hold (upper bound).
// 0.2.8  Inside a transaction only its handle may query (pool starvation): `transaction` option
//        on SupplyDirectoryPort.providerUsage and SupplyCapacityPort.heldCount; new
//        SupplyCapacityPort.limitsInForce(scopes, { transaction }) / ScopeLimitsInForce.
// 0.2.9  SupplyAccountSummary.routingEnabled (economics counts only capacity that can serve).
// 0.2.10 SUPPLY_NOT_IN_SERVICE_REASONS: NO_ACTIVE_POOL, CONNECTION_DISABLED, NO_PLANNING_RATE.
// 0.2.11 Event supply.rates_after_term (what a re-priced term did to the planning rates).
// 0.2.12 SUPPLY_NO_RATE_MODEL_ID (marker row of a rate version that prices nothing).
// 0.2.13 Event holds.waiting_for_operator (parked customer holds and capacity reservations).
// 0.3.0  Phase 3 (docs/PHASE3_SPEC.md): supply-profiles.ts (SupplierProfile, ProfileRef, connection
//        check statuses, SupplierBalanceReport, ProfileSupplyFunctions, overage vocabulary);
//        ProviderKind 'zai', 'moonshot', 'contracted_supplier'.
// 0.3.1  Overflow split (TERRA's proposal): CapacityOverage, CapacitySettlement.overage,
//        RouteAttempt.overage, EffectiveUnitCosts.overflowUnitCosts, SupplyAccountSummary.commercialMode,
//        OverflowState and SupplyCapacityPort.overflow.
// 0.3.2  AgreementView gains optional productReference, approvedOrigins, exclusiveUse, overflowCap.
// 0.3.3  SupplierProfile.refusedKeyPrefixes (documented prefixes of interactive-only products);
//        ProfileEndpoint.free covers unpriced account queries (D-P3-15).
// 0.3.4  Overage gate and overflow reservation (VEGA's proposal): AccountOverageFacts,
//        CapacityScopes.overage (required), SupplyDirectoryPort.overageFacts,
//        SupplyCapacityPort.overageControlGaps and resolveOverflow, CapacityReserveInput.overflow,
//        rejection reasons overage_uncontrolled and overflow_cap, QuotaRef overflow_cap,
//        QuotaWindowView.renews, SupplyConnectionPort.fetchBalance, events supply.usage_difference
//        and supply.balance_low. D-P3-6 amended, D-P3-16 added.
// 0.3.5  CapacityReserveResult.overflowHeldCost (NOVA's proposal); check status ACCOUNT_RESTRICTED.
// 0.3.6  GatewayClient.listModels takes a surface and marks models no route may serve there
//        (ListedModel.unavailable; SOL's proposal).
// 0.3.7  SupplyConnectionPort.checkConnection (ORION's request).
// 0.3.8  QuotaWindowView.overflowMetered (NOVA's request).
// 0.3.9  ProviderCredentialPort.credentialInProviders and the lock of credentialInInventory: one
//        key is never an ordinary provider key and a supply key at once, in either order or at the
//        same moment (VEGA's finding).
// 0.3.10 CapacityReserveInput.keepBack and rejection reason account_reserve: an account reserve of
//        a routing policy is a promise kept by the capacity engine, not a preference of the planner
//        (VEGA's finding: a burst took the whole reserve).
// 0.3.11 keepBack may carry bps and units together, so that the share a pool keeps free
//        (capacityReserveBps) is kept by the engine as well (NOVA's finding).
// 0.3.12 OverageControlGap NO_OVERFLOW_RATE: metered overflow without a rate on file is refused and
//        names its own remedy (VEGA's finding). Seller-stop confirmations and overflow caps carry
//        createdBy { userId, name } (http/supply.ts, VEGA's section).
export * from './money.ts';
export * from './principal.ts';
export * from './usage.ts';
export * from './errors.ts';
export * from './billing.ts';
export * from './gateway.ts';
export * from './ports.ts';
export * from './jobs.ts';
export * from './supply.ts';
export * from './supply-profiles.ts';
export * from './http/common.ts';
export * from './http/identity.ts';
export * from './http/billing.ts';
export * from './http/gateway.ts';
export * from './http/studio.ts';
export * from './http/ops.ts';
export * from './http/supply.ts';
