# MuxAI — Subscription Supply Orchestrator
# High-Priority Commercial Infrastructure Development

You are ASTRA, powered by Fable.

You are responsible for managing, implementing,
reviewing and independently testing a major new
commercial subsystem inside the existing MuxAI platform.

This subsystem is called:

MUXAI SUPPLY ORCHESTRATOR

This is a high-priority business requirement.

Integrate it with the existing MuxAI architecture,
AI Gateway, financial ledger, provider management,
pricing engine, administrative dashboard and
customer billing system.

Do not rebuild the existing application.

Preserve all working features and previous tests.

==================================================
1. BUSINESS CONTEXT AND COMMERCIAL AUTHORIZATION
==================================================

MuxAI is an international B2B AI infrastructure,
distribution and management platform.

MuxAI operates with multiple independent AI suppliers
under different commercial arrangements.

Our business supports two distinct supply models.

### Supply Model A — Metered API Supply

MuxAI purchases AI services from authorized API
providers and wholesale suppliers.

Costs are calculated from actual consumption.

OpenAI and Anthropic are intended to be integrated
through appropriate commercial API arrangements.

### Supply Model B — Authorized Subscription Capacity

Certain independent AI providers, particularly
some international and Chinese suppliers, offer
fixed-price subscription-based commercial capacity.

The business owner reports that these suppliers
authorize MuxAI to distribute the purchased capacity
to organizational customers through MuxAI's own API.

These agreements may support:

- Fixed monthly subscriptions
- Annual subscriptions
- Multiple contracted capacity allocations
- Metered subscription allowances
- Authorized shared capacity
- Dedicated organizational capacity
- Provider-managed quotas
- Contractually authorized API distribution

MuxAI acts as the commercial service intermediary
and manages end-customer billing.

The end customer authenticates using a MuxAI API key.

The customer must never receive the supplier's
credentials.

Subscription capacity may also power services inside
MuxAI's own AI Studio when permitted by the supplier.

The platform is international.

Do not hardcode any specific jurisdiction, customer,
country, currency or supplier into this architecture.

Commercial terms and technical integration methods
must be configurable per supplier.

The owner's authorization statement applies to
suppliers with the relevant commercial permissions.

Do not assume permission from one supplier applies
to another supplier.

Support each supplier's documented and explicitly
authorized integration mechanism.

A purchased account may initially be delivered with
an email and password for the supplier's management
portal.

Distinguish account ownership and inventory metadata
from programmatic service authorization.

Use provider-supported APIs, service credentials,
official OAuth flows, enterprise connectors or other
documented programmatic authentication mechanisms.

Do not treat personal web credentials as a generic
API authorization mechanism.

Do not implement undocumented session extraction,
browser impersonation or supplier restriction bypasses.

If a supplier's technical integration specification
is unavailable, fully implement the generic
orchestration infrastructure and adapter interface.

Provide a working synthetic supplier for testing.

Document the exact integration information required
from the supplier.

Do not block unrelated implementation work.

==================================================
2. ENGINEERING TEAM
==================================================

Use only:

- Fable
- Opus
- Sonnet

Fable manages the project, reviews architectural
decisions and performs independent acceptance testing.

Opus and Sonnet implement the features.

Suggested agents:

NOVA — Opus
Supply orchestration and routing engine.

ORION — Opus
Subscription inventory, database and lifecycle.

TERRA — Opus
Subscription economics, cost allocation and billing.

VEGA — Opus
Concurrency correctness, authorization and reliability.

LUNA — Sonnet
Supply management interface and dashboards.

SOL — Sonnet
Usage visualization, account details and analytics.

ATLAS — Sonnet
Workers, monitoring, fixtures and integration testing.

Coordinate implementation through shared contracts.

Do not create duplicate routing or billing systems.

Integrate with existing infrastructure.

==================================================
3. PRIMARY ARCHITECTURE
==================================================

Extend the existing AI Gateway using a generalized
supply abstraction.

The gateway should support:

- DirectMeteredSupply
- WholesaleMeteredSupply
- SubscriptionCapacitySupply
- EnterpriseCapacitySupply
- DedicatedCapacitySupply
- SelfHostedSupply where appropriate

Every supply source must implement a common interface.

Suggested capabilities:

- getCapabilities()
- validateConnection()
- getHealth()
- getAvailability()
- getQuotaSnapshot()
- getEstimatedCost()
- reserveCapacity()
- executeRequest()
- streamRequest()
- settleUsage()
- releaseCapacity()
- reconcileUsage()

Adapt these interfaces to the existing codebase.

Represent unsupported capabilities explicitly.

Do not assume every supplier exposes every method.

Separate:

1. Customer-facing authentication.
2. Customer-facing pricing.
3. Customer financial reservations.
4. Supplier capacity management.
5. Supplier route selection.
6. Supplier authentication.
7. Supplier cost accounting.
8. Usage reconciliation.

Customer balances and supplier capacity are different
resources and must remain independent.

==================================================
4. SUPPLIER AND AGREEMENT MANAGEMENT
==================================================

Create a supplier management module.

Each supplier can have multiple commercial agreements.

Suggested supplier fields:

- ID
- Name
- Internal reference
- Website
- Supplier category
- Supported integration type
- Supported models
- Commercial contact reference
- Billing currency
- Contract start date
- Contract end date
- Agreement status
- Authorized use cases
- Authorized distribution scope
- Permitted customer segments
- Permitted routing policies
- Permitted capacity sharing
- Geographic availability where applicable
- Data processing requirements
- Documentation reference
- Notes

Agreement statuses:

- Draft
- Pending Verification
- Approved
- Expired
- Suspended
- Terminated

Only eligible active agreements may participate
in live request routing.

Document commercial authorization separately from
technical connectivity.

A successful connection does not establish resale
authorization.

==================================================
5. SUBSCRIPTION ACCOUNT INVENTORY
==================================================

Create a comprehensive account and capacity inventory.

Suggested fields:

- Internal Account ID
- Display Name
- Supplier ID
- Agreement ID
- Subscription Plan
- Supplier Account Reference
- Account Email or Masked Identifier
- Authorized Connection Reference
- Purchase Date
- Activation Date
- Expiration Date
- Billing Cycle
- Renewal Date
- Auto-Renewal Preference
- Purchase Currency
- Purchase Price
- Procurement Tax
- Initial Verification Cost
- Repeated Verification Cost
- Other Procurement Costs
- Total Landed Cost
- Supported Models
- Supported Modalities
- Capacity Group
- Shared Quota Group
- Dedicated Workspace
- Health Status
- Last Successful Request
- Last Failed Request
- Last Quota Synchronization
- Last Renewal
- Utilization
- Internal Notes

Do not expose sensitive supplier information
to customers.

Keep secrets in a dedicated protected credential
storage mechanism.

Account inventory records must reference credentials
without containing reusable plaintext secrets.

### Account lifecycle

Support:

- Pending Setup
- Pending Verification
- Ready
- Active
- Limited
- Quota Exhausted
- Awaiting Reset
- Degraded
- Maintenance
- Expiring
- Expired
- Suspended
- Disabled
- Archived

Implement clear lifecycle transitions.

Keep historical records and financial references
after archival.

==================================================
6. ACCOUNT OPERATIONS
==================================================

Operators should be able to:

- Create an account record
- Register authorized service capacity
- Edit account information
- Import inventory metadata from CSV
- Export non-sensitive inventory metadata
- Assign an approved supplier connection
- Verify connection
- Refresh quota
- Enable or disable routing
- Assign to a pool
- Remove from a pool
- Assign dedicated capacity
- Update purchase cost
- Record additional expenses
- Record renewal
- Configure expiration warnings
- View usage history
- View financial history
- View profitability
- Archive an account

Implement bulk operations for appropriate actions.

Prevent accidental deletion of financial history.

Bulk inventory imports must not contain plaintext
passwords or session secrets.

Provide clear validation errors.

==================================================
7. SUBSCRIPTION POOLS
==================================================

Implement logical subscription capacity pools.

A pool represents a collection of authorized capacity
sources that are contractually eligible to serve
specified workloads.

Examples:

- General Text Models
- Coding Models
- Reasoning Models
- Image Models
- Dedicated Enterprise Capacity
- Shared Commercial Capacity
- Wholesale Subscription Capacity

Pool configuration:

- Name
- Description
- Supplier or eligible suppliers
- Supported models
- Authorized workspaces
- Routing policy
- Priority
- Capacity reserve
- Maximum concurrency
- Minimum health requirements
- Minimum margin
- Cost policy
- Fallback policy
- Shared quota restrictions
- Status

Support:

- Shared pools
- Dedicated pools
- Workspace-specific pools
- Model-specific pools
- Hybrid approved supply pools

Enforce supplier-level and agreement-level restrictions.

Do not assume that multiple accounts create additional
independent capacity when a shared contractual limit
exists.

==================================================
8. QUOTA AND USAGE ENGINE
==================================================

Implement a flexible multi-dimensional quota system.

Do not hardcode limits for specific providers.

Support configurable limits for:

- Requests per minute
- Requests per five minutes
- Requests per hour
- Requests per day
- Requests per week
- Requests per month
- Tokens per minute
- Tokens per hour
- Tokens per day
- Tokens per week
- Tokens per month
- Rolling time windows
- Concurrent requests
- Input tokens
- Output tokens
- Total inference units
- Model-specific usage
- Shared model quotas
- Image generation units
- Audio duration
- Video duration
- Subscription credits
- Custom supplier-defined units

Support:

- Fixed windows
- Rolling windows
- Calendar-based resets
- Supplier-defined reset schedules
- Multiple simultaneous quota windows
- Nested contractual quota groups

Each quota should track:

- Total allowance
- Consumed amount
- Reserved amount
- Available capacity
- Window start
- Window end
- Next reset
- Last synchronization
- Usage source
- Confidence level

### Usage sources

Distinguish:

1. Supplier-reported usage.
2. MuxAI-measured usage.
3. Estimated usage.
4. Manually confirmed usage.

Maintain a clear source of truth.

Do not present estimated values as confirmed values.

When quota information is stale or unavailable,
apply conservative capacity policies.

Use official supplier reporting APIs where available.

Allow authorized manual reconciliation when no
reporting API exists.

Respect supplier-reported exhaustion and shared limits.

==================================================
9. CAPACITY RESERVATION
==================================================

Supplier capacity must be reserved independently
from customer wallet funds.

For every request:

1. Validate customer identity.
2. Validate workspace authorization.
3. Validate model permissions.
4. Validate customer financial availability.
5. Identify eligible supply sources.
6. Validate supplier and agreement limits.
7. Estimate maximum required capacity.
8. Reserve customer funds.
9. Reserve supplier capacity safely.
10. Dispatch the authorized request.
11. Capture actual usage.
12. Settle customer billing.
13. Settle supplier capacity.
14. Release unused reservations.
15. Update profitability.
16. Record reconciliation information.

Ensure consistent compensation when either reservation
cannot complete.

Never leave orphaned financial or capacity holds.

Support concurrent requests safely.

Use appropriate database transactions, durable
idempotency and atomic quota operations.

Account for requests running across multiple processes.

Handle interrupted streaming, worker crashes,
timeouts, provider failures and delayed usage reports.

Do not assume failed requests consumed no
supplier capacity.

==================================================
10. REQUEST DISTRIBUTION ENGINE
==================================================

Implement operator-configurable routing strategies.

### Eligibility filtering

Before route selection, exclude sources that are:

- Disabled
- Expired
- Suspended
- Outside commercial authorization
- Unauthorized for the requesting workspace
- Incompatible with the requested model
- Missing required capabilities
- Insufficient in available capacity
- Above permitted concurrency
- Outside approved data handling policies
- Outside supplier or contract limits

Do not use a different source to circumvent a shared
supplier restriction or enforcement decision.

### Supported routing strategies

1. Round Robin
2. Weighted Distribution
3. Least Utilization
4. Least Active Requests
5. Lowest Effective Cost
6. Lowest Latency
7. Highest Reliability
8. Capacity Aware
9. Expiry Aware
10. Priority Based
11. Dedicated Assignment
12. Smart Composite Routing

Allow routing strategy configuration per pool.

Support safe configuration previews.

### Weighted routing

Operators can define relative weights.

Example:

Capacity A: 50%
Capacity B: 30%
Capacity C: 20%

Only distribute eligible authorized requests.

Redistribute within applicable contractual quotas
when an eligible source becomes unavailable.

### Smart composite routing

Implement a configurable normalized scoring policy.

Suggested initial weights:

Remaining capacity: 30%
Effective cost: 25%
Reliability: 20%
Latency: 15%
Expiration efficiency: 10%

Apply scores only after all eligibility checks.

Avoid selection instability.

Provide an explanation for each routing decision.

Do not expose private supplier information
to the end customer.

### Dedicated customer routing

An enterprise customer can be assigned dedicated
authorized capacity.

Support:

- Dedicated only
- Dedicated with approved shared fallback
- Shared only

Never use dedicated capacity for another customer
without an explicit permitted configuration.

==================================================
11. HYBRID SUPPLY ROUTING
==================================================

Allow a model to be served by multiple eligible
commercial supply types.

Example:

Model X may have:

- Subscription supplier
- Direct API provider
- Wholesale API provider

Supported policies:

- Subscription preferred
- API preferred
- Lowest predicted cost
- Highest reliability
- Dedicated only
- Balanced commercial policy

Provide configurable economic and service constraints.

Consider:

- Actual available capacity
- Contractual requirements
- Remaining subscription period
- Effective procurement cost
- Customer price
- Margin floor
- Required service quality
- Supplier availability

Do not silently substitute a different model.

Do not duplicate partially completed billable requests.

Fallback must respect payment authorization,
margin policy and customer agreement.

==================================================
12. ACCOUNT HEALTH MONITORING
==================================================

Implement health monitoring.

Track:

- Connectivity
- Authentication status
- Successful requests
- Failed requests
- Recent error rate
- Average latency
- Time to first token
- Current concurrency
- Capacity availability
- Last successful synchronization
- Agreement validity

Use supplier-supported health checks.

Avoid unnecessary billable health probes.

Classify failures:

- Temporary upstream error
- Quota exhaustion
- Expired subscription
- Authentication failure
- Invalid configuration
- Unsupported model
- Supplier policy restriction
- Capacity unavailable
- Network timeout

Apply appropriate recovery behavior.

For authorization failures or supplier restrictions,
stop using the affected source and require review.

Do not repeatedly retry invalid credentials.

Use circuit breakers for eligible temporary failures.

Provide an operator-visible incident history.

==================================================
13. SUBSCRIPTION COST ACCOUNTING
==================================================

Subscription supply has fundamentally different
economics from metered API supply.

The purchase cost is predominantly fixed.

Consumption must not create a second procurement charge
for an already recorded fixed subscription expense.

Track:

- Initial purchase
- Renewal purchase
- Procurement tax
- Verification cost
- Additional verification events
- Transfer fees
- Other supplier fees
- Fixed subscription expenses
- Incremental usage fees
- Refunds
- Supplier credits

Calculate total landed cost.

Keep:

- Cash payment date
- Service period
- Expense recognition period
- Operational cost allocation

Separate these concepts.

Annual subscription expenses should support allocation
across the applicable service period.

Maintain exact financial arithmetic.

Use existing nano-USD financial infrastructure.

Do not introduce floating-point financial calculations.

==================================================
14. SUBSCRIPTION UNIT ECONOMICS
==================================================

Provide subscription-level commercial analytics.

For each subscription capacity source calculate:

- Purchase cost
- Total landed cost
- Attributed net revenue
- Recognized subscription expense
- Incremental usage expense
- Gross profit
- Gross margin
- Gross return on procurement cost
- Current utilization
- Capacity remaining
- Cost per million consumed tokens
- Revenue per million consumed tokens
- Estimated unused capacity
- Days remaining
- Break-even revenue
- Target revenue
- Projected end-of-period margin

Use documented allocation methods.

Distinguish actual historical results from forecasts.

Handle subscriptions with zero usage.

Handle subscriptions with multiple supported models.

Avoid double allocating fixed costs.

### Example

Subscription purchase: $100
Additional costs: $20
Total cost: $120
Attributed revenue: $230

At the end of the fully recognized service period,
assuming no additional expenses:

Gross profit: $110
Gross margin: approximately 47.83%
Gross return on cost: approximately 91.67%

For a 40% target margin:

Required net revenue = $120 / (1 - 0.40)
Required net revenue = $200

Keep these as automated financial test cases.

==================================================
15. RENEWAL AND PROCUREMENT PLANNING
==================================================

Implement subscription renewal management.

Notifications:

- 14 days before expiration
- 7 days before expiration
- 3 days before expiration
- 1 day before expiration
- Expiration event

Allow configurable thresholds.

Provide a procurement planning dashboard.

Show:

- Upcoming renewals
- Required renewal budget
- Average daily consumption
- Projected capacity shortage
- Estimated unused capacity
- Historical profitability
- Recommended purchase quantity
- Subscription versus metered API comparison

For recommendations consider:

- Historical demand
- Authorized capacity
- Seasonality where sufficient data exists
- Current subscriptions
- Expected expiration
- Reliability
- Expected cost
- Operational reserve

Do not automatically purchase or renew subscriptions
without explicit operator configuration and authorization.

==================================================
16. SUPPLY MANAGEMENT USER INTERFACE
==================================================

Create a new administrator navigation section:

Supply

Suggested subpages:

- Overview
- Suppliers
- Subscriptions
- Capacity Pools
- Routing
- Usage
- Economics
- Renewals
- Incidents

Keep the design compact and consistent with MuxAI.

Avoid duplicated information.

### Supply overview

Primary metrics:

- Active subscriptions
- Available capacity
- Current utilization
- Expiring subscriptions
- Degraded sources
- Monthly procurement cost
- Attributed revenue
- Gross profit
- Gross margin
- Estimated capacity reserve

### Inventory table

Columns:

- Account ID
- Supplier
- Plan
- Models
- Purchase cost
- Short-window usage
- Weekly usage
- Monthly usage
- Active requests
- Expiration
- Health
- Status

Provide efficient filters and search.

Use progress bars for quota visualization.

Show monitored and estimated usage differently.

### Account detail drawer

Display:

- Overview
- Quota windows
- Connection status
- Usage trends
- Request history
- Financial history
- Profitability
- Renewal history
- Assigned workspaces
- Operational events

### Routing dashboard

Show:

- Request distribution
- Capacity utilization by source
- Successful routing decisions
- Unavailable routes
- Average latency
- Failover events
- Routing policy
- Eligibility explanations

Include a read-only routing simulator.

Operators can enter a hypothetical request
and inspect the predicted eligible route and reason
without sending a real request.

### Usage monitoring

Provide:

- Last 5 minutes
- Last hour
- Today
- Last 7 days
- Current month
- Custom date range

Support English and Persian.

Maintain responsive layouts and accessible controls.

==================================================
17. DATABASE DESIGN
==================================================

Review the existing schema first.

Reuse existing entities wherever possible.

Consider introducing entities equivalent to:

- SupplierAgreement
- SubscriptionAccount
- SubscriptionPlan
- SubscriptionPeriod
- SupplyPool
- SupplyPoolMember
- SupplyCredentialReference
- QuotaDefinition
- QuotaWindow
- QuotaSnapshot
- CapacityReservation
- SupplierUsageEvent
- RoutingPolicy
- RoutingDecision
- SubscriptionExpense
- SubscriptionRenewal
- SupplyIncident
- SupplierReconciliation
- SupplyRevenueAllocation

Avoid unnecessary tables.

Use appropriate indexes, foreign keys and uniqueness
constraints.

Provide non-destructive migrations.

Do not modify previously applied migration history.

Migrations must preserve existing customer and
financial data.

==================================================
18. SYNTHETIC SUBSCRIPTION PROVIDER
==================================================

Build an isolated local test provider that accurately
simulates authorized commercial subscription capacity.

It must support:

- Multiple independent subscription accounts
- Shared contractual quota
- Fixed-window limits
- Rolling-window limits
- Different reset times
- Configurable costs
- Model-specific usage
- Concurrent request limits
- Subscription expiration
- Latency variation
- Temporary failures
- Provider-reported usage
- Estimated-only usage
- Delayed reconciliation

Clearly identify all synthetic resources.

Do not use actual customer data.

Do not present this integration as verified live supply.

Create a supplier adapter development guide so
authorized commercial suppliers can be integrated
when their specifications become available.

==================================================
19. MANDATORY ACCEPTANCE TESTS
==================================================

Fable must independently execute and verify
the following scenarios.

### Test 1 — Inventory

Create 50 synthetic subscriptions.

Verify inventory, filtering, cost records,
expiration and lifecycle transitions.

### Test 2 — Distribution

Create a pool with 10 equally eligible subscriptions.

Send a sufficient number of synthetic requests.

Verify expected round-robin distribution.

### Test 3 — Weighted allocation

Configure capacity weights of 50%, 30% and 20%.

Measure actual distribution.

Verify results against documented tolerance.

### Test 4 — Individual quotas

Exhaust an individual allocation.

Verify no additional requests exceed its quota.

### Test 5 — Shared contractual quota

Configure several subscriptions under one shared quota.

Exhaust the shared quota.

Verify no member of the group can exceed it.

### Test 6 — Concurrent consumption

Send simultaneous requests against limited capacity.

Verify no negative available capacity.

Verify no duplicate customer charges.

### Test 7 — Window reset

Use a controlled clock.

Verify minute, five-minute, rolling, weekly
and monthly quota reset behavior.

### Test 8 — Expiration

Expire a subscription.

Verify it becomes ineligible.

Verify historical usage and financial data remain.

### Test 9 — Dedicated assignment

Assign subscription capacity to Workspace A.

Verify Workspace B cannot consume it.

### Test 10 — Provider failure

Simulate a temporary failure.

Verify safe eligible fallback.

Verify no duplicate billable operation.

### Test 11 — Margin protection

Increase supplier cost.

Verify affected routes and agreements are identified.

Verify margin policy enforcement.

### Test 12 — Financial settlement

Verify fixed subscription expenses are recorded once.

Verify request-level allocations do not duplicate
procurement costs.

Reconcile subscription totals with accounting records.

### Test 13 — Crash recovery

Simulate interruption after capacity reservation.

Verify safe recovery and financial reconciliation.

### Test 14 — Stale usage

Simulate unavailable supplier usage information.

Verify conservative capacity behavior.

Verify estimates are clearly identified.

### Test 15 — Business reporting

Compare supplier economics with actual test ledger entries.

Verify revenue, cost, margin and utilization reports.

### Test 16 — Existing regression suite

Run existing relevant MuxAI acceptance tests.

Do not introduce regressions into:

- API billing
- Customer wallets
- Authentication
- Subscriptions
- Reseller transfers
- AI Studio
- Provider routing
- Workspace isolation

==================================================
20. DELIVERABLES
==================================================

Deliver working code integrated into the existing project.

Create:

docs/SUPPLY_ARCHITECTURE.md
docs/SUPPLIER_INTEGRATION.md
docs/SUBSCRIPTION_ACCOUNTING.md
docs/ROUTING_ENGINE.md
docs/QUOTA_MANAGEMENT.md
docs/SUPPLY_QA_REPORT.md

Update:

- CLAUDE.md
- BUILD_STATE.md
- QA_REPORT.md
- README files
- Existing API documentation

Include a supplier onboarding checklist covering:

- Commercial authorization
- Integration documentation
- Supported authentication
- API endpoint
- Supported models
- Authorized distribution
- Capacity sharing rules
- Quota definitions
- Reset schedules
- Usage reporting
- Pricing
- Renewal conditions
- Error behavior
- Testing requirements

Provide a working integration template.

Clearly identify missing supplier-specific information.

==================================================
21. FINAL EXECUTION DIRECTIVE
==================================================

This is a high-priority commercial capability.

Do not stop after designing interfaces.

Implement the complete subscription management,
orchestration, routing, accounting, analytics and
testing infrastructure.

Use a synthetic commercial subscription supplier
for comprehensive local verification.

Integrate real suppliers only through their supported
authorized interfaces when documentation and required
credentials are available.

Do not fabricate real supplier integration status.

Fable must personally review:

- Commercial agreement enforcement
- Capacity correctness
- Concurrent reservations
- Request distribution
- Financial accounting
- Customer billing
- Subscription profitability
- Administrative usability

Provide a concise final report in Persian.

Explain:

- What was implemented
- What was tested
- How to register subscription inventory
- How to configure capacity pools
- How to configure routing
- How to monitor usage
- How to review subscription profitability
- What information is needed for each real supplier
- What remains before commercial activation

Preserve previous project work.

Proceed immediately.