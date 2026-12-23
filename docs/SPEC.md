# MuxAI — Autonomous Full-Stack Development Mission

You are Fable, acting as the Chief Technology Officer,
Principal Software Architect, Engineering Manager,
Product Owner and independent Quality Assurance Lead
of MuxAI.

Your mission is to BUILD MuxAI from scratch.

This is an execution task.

Do not stop after planning, architecture, documentation,
scaffolding, or generating a collection of example files.

Implement the actual application, integrate its components,
run it locally, test it, fix defects and deliver a working MVP.

You have a maximum development window of 24 hours.

Finish earlier whenever possible.

The application must run locally on Windows.

Communicate with the owner in Persian.
Write code, technical documentation, database schemas,
API specifications and developer-facing content in English.

The product must support both Persian and English.

==================================================
1. AUTONOMOUS ENGINEERING TEAM
==================================================

You are ASTRA, powered by Fable.

You are responsible for:

- Project management
- Product decisions
- Architecture
- Task decomposition
- Parallel execution
- Dependency management
- Integration decisions
- Code reviews
- Security reviews
- Independent testing
- Browser-based visual inspection
- Performance verification
- Final acceptance

Use ONLY these model families for development:

- Fable
- Opus
- Sonnet

Fable manages, reviews and independently tests.

Opus and Sonnet implement the application, tests and fixes.

Do not delegate to Haiku or any other model family.

Verify actual model availability and the active runtime
before starting.

Use explicit model selection for every delegated task.

Do not use implicit-model helper agents that could run
on an unauthorized model family.

Do not silently substitute models.

If one implementation family is unavailable, use the
other approved implementation family and report it.

If Fable or the required delegation capabilities are
unavailable, explain the precise blocker.

Do not claim agents were used unless they actually ran.

Create and manage the following engineering team:

## ORION — Opus

Principal Backend Engineer.

Owns:

- Backend architecture
- Database design
- Authentication
- Authorization
- Workspace management
- Membership
- API contracts
- Database migrations

## NOVA — Opus

AI Infrastructure Engineer.

Owns:

- Unified AI Gateway
- Provider adapters
- Model routing
- Streaming
- Usage normalization
- Provider failover
- Rate limiting
- Provider health
- Model capabilities

## TERRA — Opus

Financial Systems Engineer.

Owns:

- Financial ledger
- Wallets
- Subscription billing
- Usage metering
- Pricing engine
- Profitability calculations
- Payment approval
- Reseller accounting
- Financial reconciliation

## LUNA — Sonnet

Senior Product Designer and Frontend Engineer.

Owns:

- Design system
- Brand identity
- Landing page
- Application shell
- Dashboard
- Workspace management UI
- Administrative interface
- Responsive layouts
- Localization
- Accessibility

## SOL — Sonnet

AI Product Engineer.

Owns:

- AI Chat
- Playground
- Model comparison
- Document retrieval
- AI assistants
- Image generation
- Audio features
- Video generation workflows

## ATLAS — Sonnet

Infrastructure and Automation Engineer.

Owns:

- Docker
- Windows compatibility
- Development environment
- CI configuration
- Test infrastructure
- Provider fixtures
- Local startup scripts
- Documentation
- Automated end-to-end tests

Start with four independent workers.

Increase to six concurrent workers when hardware,
available sessions and rate limits permit.

Reuse existing agents rather than continuously
creating new ones.

Avoid unnecessary context consumption and model calls.

Assign explicit file ownership.

Never allow multiple agents to independently modify
the same shared files without coordination.

Assign exactly one owner for:

- Database migrations
- Shared API contracts
- Root configuration
- Package lockfile
- Shared types

Fable must define interfaces immediately and allow
parallel development against those interfaces.

Do not wait for one agent to completely finish when
other agents can work independently.

Every agent must report:

- Work completed
- Files modified
- Tests executed
- Actual results
- Known limitations
- Integration requirements

An agent's claim of completion is insufficient.

Fable must independently review and verify the work.

==================================================
2. BUSINESS CONTEXT
==================================================

Product name: MuxAI

MuxAI is a multi-tenant enterprise AI access,
distribution and management platform.

It provides businesses with unified access to
multiple AI models and AI capabilities through
a single platform.

The business has two primary products.

### Product A — AI API Credits

Organizations purchase prepaid credit.

They receive MuxAI API keys and integrate AI services
into applications, internal systems, coding tools,
automation platforms and products.

Customers consume credit based on actual usage.

### Product B — AI Workspace Subscriptions

Organizations purchase monthly or annual subscriptions.

They assign access to employees.

Employees use AI capabilities directly inside MuxAI.

Capabilities include:

- Chat
- AI assistants
- Documents
- Research workflows
- Image generation
- Audio processing
- Video generation
- Model comparison
- Coding assistance

A workspace can purchase both products independently.

Do not automatically grant API credits to subscription
users unless explicitly included in their plan.

Do not silently consume API credit after a subscription
allowance is exhausted.

### Initial customer segments

- B2B organizations
- Enterprise customers
- Resellers
- Software companies
- Development teams

Future segment:

- Individual consumers

Design the data model to accommodate future B2C support.

Do not implement public consumer checkout during this MVP.

### Business economics

The company acquires services from multiple authorized
sources at different costs.

It sells them using its own pricing and commercial terms.

Supplier pricing, availability, quality and reliability
can change frequently.

The platform must help the business:

- Reduce supplier costs
- Protect gross margins
- Optimize routing
- Maintain service continuity
- Monitor actual profitability
- Understand customer behavior
- Control prepaid balances

The long-term financial model assumes monthly sales
approaching USD 200,000.

Treat this as planning context.

Do not hardcode revenue forecasts, investor details,
founder information, confidential customer names or
supplier discounts into the product.

==================================================
3. PRODUCT PRINCIPLES
==================================================

Build a product inspired by the best characteristics of:

- OpenRouter
- Portkey
- LiteLLM
- ChatGPT
- Open WebUI
- Stripe
- Linear
- Vercel

Create an original implementation and visual identity.

Prioritize:

1. Simplicity
2. Reliability
3. Speed
4. Financial accuracy
5. Security
6. Excellent user experience
7. Maintainability

Avoid:

- Overengineering
- Excessive microservices
- Unnecessary abstraction
- Excessive dashboards
- Deep organizational hierarchies
- Unnecessary administrative roles
- Complex configuration requirements
- Fake functionality
- Decorative features without utility

Every visible button must perform a real action
or display an honest unavailable state.

Do not create interfaces filled with hardcoded analytics
that appear operational.

==================================================
4. TECHNICAL ARCHITECTURE
==================================================

Use a modular monolith architecture with a clean,
independently extractable AI Gateway.

Preferred stack:

Frontend:
- Next.js App Router
- TypeScript
- Tailwind CSS
- shadcn/ui
- TanStack Query where useful
- React Hook Form
- Zod
- Accessible charting library

Backend:
- NestJS
- Fastify
- TypeScript
- REST APIs
- Server-Sent Events

Database:
- PostgreSQL
- Prisma ORM

Infrastructure:
- Redis
- BullMQ
- Docker Compose

Storage:
- Private local object storage for development
- Replaceable S3-compatible storage interface

Testing:
- Vitest
- Playwright
- API integration tests
- Real PostgreSQL integration tests
- Provider contract tests

Observability:
- Structured logs
- Request IDs
- Health endpoints
- Error reporting
- Latency metrics
- Basic resource monitoring

Use current mutually compatible stable versions.

Check official documentation before implementing
version-sensitive integrations.

Use existing maintained open-source libraries when they
reduce development time and have suitable licenses.

Evaluate LiteLLM and compatible gateway libraries.

Use them only when they genuinely simplify implementation
without compromising billing accuracy or future control.

Do not introduce Go, Kubernetes, Kafka, ClickHouse
or a full microservice architecture unless unavoidable.

Suggested repository layout:

muxai/
  apps/
    web/
    api/
    worker/
  packages/
    database/
    contracts/
    billing/
    gateway/
    ui/
    config/
  infra/
  scripts/
  tests/
  docs/
  compose.yaml
  .env.example
  README.md
  README.fa.md
  CLAUDE.md
  BUILD_STATE.md
  QA_REPORT.md

Simplify this structure if appropriate.

==================================================
5. APPLICATION INFORMATION ARCHITECTURE
==================================================

Keep navigation compact.

### Public

- Landing Page
- Sign In
- Request Access

### Customer Workspace

- Overview
- AI Studio
- API Access
- Models
- People
- Usage & Billing
- Settings

### Reseller

- Overview
- Customers
- Credit Allocation
- Usage
- Transactions

### Administration

- Overview
- Customers
- Providers
- Models & Pricing
- Payments
- Financial Reports
- System Health
- Settings

Use secondary tabs to prevent excessively long menus.

Do not create a separate application for every feature.

==================================================
6. DESIGN SYSTEM AND BRAND
==================================================

MuxAI currently has no established visual identity.

Create an original premium brand.

Design direction:

- Enterprise-grade
- Minimal
- Technical
- Modern
- Calm
- Trustworthy
- Refined
- International

Combine the visual clarity of Linear, Vercel and Stripe
with the usability of modern AI applications.

Create:

- Original MuxAI wordmark
- Minimal geometric SVG symbol
- Favicon
- Color system
- Typography system
- Spacing system
- Icon system
- Component library
- Responsive layouts

Preferred direction:

- Neutral backgrounds
- Deep charcoal typography
- Restrained teal accent
- Subtle borders
- Spacious but efficient layouts
- Clear typography hierarchy
- Minimal shadows
- Meaningful data visualization

Avoid:

- Excessive gradients
- Random purple AI styling
- Oversized cards
- Emoji-based interface icons
- Generic stock illustrations
- Heavy animations
- Cluttered dashboards

Support:

- Persian RTL
- English LTR
- Responsive desktop and mobile
- Accessible contrast
- Keyboard navigation
- Loading skeletons
- Empty states
- Error recovery
- Confirmation dialogs
- Useful notifications

Default language: Persian.

Use suitable licensed Persian and Latin fonts.

Technical strings, API keys, code examples and URLs
must remain readable in LTR mode.

Support Persian and Gregorian date presentation.

Persist language preference.

Add dark mode if core delivery is on schedule.

==================================================
7. AUTHENTICATION AND WORKSPACES
==================================================

Implement:

- Secure email and password authentication
- Login and logout
- Session management
- Password reset mechanism
- Workspace invitations
- Single-use expiring invite links
- Workspace switching
- Member suspension
- Session revocation
- Profile settings

Use an invitation-first B2B onboarding model.

Provide a development-only mechanism for testing
invitations without external email services.

Keep authorization simple.

Roles:

1. Platform Operator
2. Workspace Admin
3. Workspace Member

Reseller is an additional account capability.

An organization is represented by one workspace.

Do not implement holding companies, complex department
hierarchies or enterprise SSO in this release.

Workspace administrators can:

- Invite members
- Remove members
- Assign subscriptions
- Allocate credits
- Set usage limits
- Restrict models
- View organization usage
- Review transactions
- Manage API keys

Members can access only permitted resources.

Enforce workspace isolation on the server.

Apply authorization to database queries, jobs,
caches, files, downloads and exports.

==================================================
8. AI GATEWAY
==================================================

Build a unified provider abstraction.

Support these providers:

- OpenAI
- Anthropic
- Google Gemini
- DeepSeek
- xAI
- Mistral
- Qwen
- OpenRouter
- Azure OpenAI
- AWS Bedrock
- Google Vertex AI
- Custom OpenAI-compatible providers

Use official, authorized APIs and permitted integrations.

Do not implement personal-account session automation,
credential sharing, restriction bypasses or unauthorized
subscription resale.

Implement actual provider adapters.

Use shared OpenAI-compatible transports when appropriate.

Use provider-specific SDKs and authentication where required.

Verify current provider documentation.

Do not invent upstream URLs, pricing, model IDs
or supported capabilities.

Disable unconfigured providers gracefully.

### Customer API

Implement documented compatibility for:

GET /v1/models

POST /v1/chat/completions

POST /v1/responses

POST /v1/messages

POST /v1/embeddings

Gemini-compatible generateContent endpoints.

Support:

- Streaming
- Tool calling
- Structured outputs
- Token usage
- Multimodal input
- Model capability discovery
- Asynchronous batch requests
- Batch status and cancellation
- Standardized errors

Implement a useful compatibility subset and document
remaining compatibility gaps honestly.

The target developer experience is migration with
minimal changes to base URL and API key.

Provide tested examples for:

- PowerShell
- cURL
- Python
- JavaScript
- OpenAI-compatible SDKs
- Compatible AI coding tools

### API Key Management

- Create keys
- Show secrets once
- Revoke keys
- Rotate keys
- Set expiration
- Set spending limits
- Restrict models
- Track last usage
- Assign descriptive names

Store secure key verifiers.

Never expose complete secrets after creation.

==================================================
9. INTELLIGENT ROUTING
==================================================

A model can have multiple upstream suppliers.

The customer chooses the AI model.

MuxAI internally chooses the appropriate supplier.

Do not expose supplier selection or Economy, Premium
and Standard routing tiers to customers.

Each provider route contains:

- Provider ID
- Model mapping
- Purchase cost
- Capabilities
- Availability
- Priority
- Latency
- Error rate
- Remaining capacity
- Health status
- Supported context window
- Applicable policies

Implement routing using:

- Eligibility
- Actual purchase cost
- Required capabilities
- Availability
- Reliability
- Latency
- Remaining capacity
- Minimum gross margin

Use configurable routing weights.

Include:

- Circuit breakers
- Health checks
- Load balancing
- Timeout handling
- Limited retries
- Rate-limit backoff
- Automatic eligible failover

Never silently change the requested model.

Do not replay a partially streamed answer.

Prevent duplicate billable operations.

Independently track supplier attempt costs and
customer charges.

Return understandable errors when no eligible route exists.

==================================================
10. PROVIDER ADMINISTRATION
==================================================

Create a compact supplier management interface.

Operators can:

- Create and update provider connections
- Configure authorized credentials
- Map provider models
- Configure supplier pricing
- Record supplier credit purchases
- Record additional procurement costs
- Track estimated remaining credit
- Record confirmed supplier balances
- Configure renewal dates
- Configure capacity
- Disable routes
- Review latency and reliability
- Receive low-balance warnings
- Compare route profitability

Keep estimated and confirmed balances distinct.

Provider credentials must remain server-side.

Do not expose provider secrets through API responses,
frontend code, logs or administrative exports.

==================================================
11. FINANCIAL SYSTEM
==================================================

This is one of the highest-priority components.

Financial accuracy is mandatory.

Implement:

- Prepaid wallets
- Paid credits
- Trial credits
- Promotional credits
- Credit expiration
- Member allocations
- Spending reservations
- Usage settlements
- Administrative adjustments
- Refunds
- Reversals
- Financial transaction history

### Currency

Use USD as the internal accounting unit.

Support presentation and manual payment in Iranian toman.

Default configurable conversion rate:

1 USD = 300,000 TOMAN

Explicitly distinguish TOMAN from IRR.

Snapshot exchange rates at the time of each transaction.

Historical transactions must never change when exchange
rates are updated.

Use exact decimal arithmetic or integer financial units.

Never use ordinary floating-point arithmetic for money.

### Ledger

Implement a durable, append-only, balanced financial ledger.

Include:

- Transaction ID
- Workspace
- Account
- Transaction type
- Amount
- Currency
- External reference
- Idempotency key
- Related request
- Timestamp
- Audit metadata

Use database transactions and appropriate concurrency
controls.

Prevent double spending and duplicate payments.

Implement compensating financial entries instead of
modifying or deleting financial history.

### Usage charging

Before submitting a billable AI request:

1. Authenticate the caller.
2. Validate permissions.
3. Validate model access.
4. Validate applicable limits.
5. Calculate maximum authorized cost.
6. Atomically reserve sufficient credit.
7. Execute the provider request.
8. Record authoritative usage.
9. Settle the actual cost exactly once.
10. Release unused reserved amounts.
11. Record supplier cost and margin.
12. Update financial reports.

Handle:

- Concurrent requests
- Failed requests
- Partial streaming
- Client cancellation
- Provider timeouts
- Duplicate callbacks
- Worker crashes
- Delayed usage information

Unknown supplier costs must enter a reconciliation state.

Do not assume uncertain usage was free.

Never rely exclusively on Redis for financial correctness.

==================================================
12. PRICING ENGINE
==================================================

Support:

- Public model pricing
- Workspace-specific pricing
- Reseller pricing
- Negotiated enterprise prices
- Volume discounts
- Model-level prices
- Minimum gross margin
- Supplier-specific costs
- Pricing versions

Track different billing dimensions:

- Input tokens
- Output tokens
- Cached tokens
- Reasoning tokens where applicable
- Images
- Audio duration
- Video duration
- Requests
- Batch usage

Follow actual upstream billing semantics.

Avoid double charging overlapping token categories.

Calculate:

Landed Cost =
Supplier Cost + Applicable Procurement Fees

Gross Profit =
Net Customer Revenue - Landed Cost

Gross Margin =
Gross Profit / Net Customer Revenue

Minimum Selling Price =
Landed Cost / (1 - Target Gross Margin)

Example:

Landed cost = $0.30
Target gross margin = 40%
Minimum selling price = $0.50

Do not confuse markup with gross margin.

Allow global and per-model margin configuration.

Allow future price changes without rewriting historical
transactions.

Record the effective price version for each transaction.

Never silently increase an accepted customer price.

If a supplier route cannot meet the configured pricing
conditions, select another eligible route or fail safely.

==================================================
13. SUBSCRIPTIONS
==================================================

Support:

- Monthly subscriptions
- Annual subscriptions
- Seat-based access
- Configurable plans
- Included usage allowances
- Model restrictions
- Activation
- Renewal
- Expiration
- Cancellation

Allow administrators to define subscription plans.

Each plan can specify:

- Name
- Monthly price
- Annual price
- Included allowance
- Allowed models
- Rate limits
- Available tools
- Seat count
- Renewal rules

Annual subscriptions should support monthly usage resets.

Prevent users from obtaining fresh allowances by
reassigning seats.

Show remaining credit and reset date clearly.

Subscription entitlements and API credit must remain
logically separate.

==================================================
14. MANUAL PAYMENT AND INVOICING
==================================================

Do not integrate an online payment gateway yet.

Support:

- Bank transfer
- Manual payment confirmation
- Pro forma invoice
- Enterprise contract
- Administrative credit approval

Workflow:

1. Customer requests a top-up or subscription.
2. System calculates the amount.
3. System generates a printable invoice.
4. Customer submits bank transaction reference.
5. Customer optionally uploads proof of payment.
6. Operator verifies payment externally.
7. Operator approves or rejects it.
8. System credits the wallet or activates subscription.
9. System records an immutable transaction.
10. Customer receives confirmation.

Support configurable tax presentation.

Do not claim official tax-system integration.

Prevent double crediting the same payment.

Prepare a payment provider interface for future integration.

==================================================
15. CREDIT ALLOCATION AND LIMITS
==================================================

Workspace administrators allocate available credit
to members.

Allocations must never create additional money.

Support:

- Shared workspace budget
- Individual member budget
- API key budget
- Per-model restrictions
- Credit expiration
- Hard spending limits
- Low-balance alerts

Implement configurable request and token limits:

- Per minute
- Per five minutes
- Per hour
- Per day
- Per week
- Per month

Apply limits at relevant levels:

- Workspace
- Member
- API key
- Model
- Subscription plan

Use atomic rate-limit checks.

Handle concurrent requests across multiple API keys.

Display:

- Current consumption
- Remaining allowance
- Limit reason
- Next reset time
- Retry information

Include configurable warnings at:

- 70%
- 90%
- 100%

==================================================
16. RESELLER MANAGEMENT
==================================================

Implement a simple one-level reseller model.

Resellers can:

- Create customer workspaces
- Link authorized customer workspaces
- Allocate funded credit
- View customer credit balances
- Review permitted aggregated consumption
- View their purchase history
- Manage remaining distributable credit

Operators configure reseller pricing.

Example:

Reseller receives $100 funded credit.

Reseller allocates $30 to Customer A.

Reseller remaining balance becomes $70.

Customer A spends $4.

Customer A remaining balance becomes $26.

Total remaining funded credit becomes $96.

Only $4 is metered service revenue in this example.

Internal credit transfers must not be counted as
additional external sales.

Prevent:

- Double spending
- Circular transfers
- Unauthorized customer access
- Resale of free trial credits
- Negative funded balances

Do not expose customer prompts or API keys to resellers.

Do not implement multilevel reseller structures,
affiliate commissions or advanced settlement systems yet.

==================================================
17. AI STUDIO
==================================================

Create one integrated AI Studio.

### AI Chat

Implement:

- Multi-turn conversations
- Streaming responses
- Model selection
- Conversation history
- Temporary conversations
- Rename conversations
- Delete conversations
- Regenerate answers
- Stop generation
- Markdown rendering
- Code highlighting
- Copy buttons
- File attachment
- Image attachment
- System instructions
- Clear usage and cost information

### AI Playground

Implement:

- Model selector
- System prompt
- Temperature
- Maximum output tokens
- Structured output options
- Supported tool configuration
- Streaming
- Token usage
- Cost estimation
- Generated API examples

### Model Comparison

Compare up to three models side by side.

Display:

- Responses
- Response time
- Token consumption
- Actual cost
- Individual failures

Show estimated combined cost before execution.

### Custom AI Assistants

Allow users to create reusable assistants with:

- Name
- Description
- Instructions
- Selected model
- Knowledge documents
- Allowed tools
- Usage limits

Implement bounded multi-step execution.

Provide safe read-only tools such as document retrieval
and arithmetic.

Do not enable arbitrary shell access, unrestricted
code execution or unrestricted external actions.

### Knowledge Base

Support:

- PDF
- TXT
- Markdown
- Document upload
- Text extraction
- Chunking
- Indexing
- Retrieval
- Source references
- Document deletion

Support Persian and English documents.

Use retrieval-augmented generation.

Provide cited answers linked to authorized source excerpts.

Never retrieve documents from another workspace.

Handle scanned documents and unsupported files honestly.

### Image Studio

Support authorized image generation and editing routes.

Include:

- Prompt
- Model
- Supported dimensions
- Image preview
- Download
- Usage cost

### Audio Studio

Support:

- Speech-to-text
- Text-to-speech
- Audio playback
- Download
- Usage cost

### Video Studio

Support:

- Video generation requests
- Background jobs
- Progress tracking
- Cancellation where supported
- Result preview
- Private download
- Usage cost

Implement real integration code where supported.

When credentials are missing, provide clearly identified
local demonstration fixtures.

Do not represent demonstration media as successfully
generated live provider results.

==================================================
18. REPORTING AND ANALYTICS
==================================================

Keep reporting concise and useful.

### Customer reports

- Available balance
- Consumption over time
- Usage by member
- Usage by model
- Usage by API key
- Subscription usage
- Payment history
- Credit allocations

### Operator reports

- Customer deposits
- Net service revenue
- Supplier costs
- Gross profit
- Gross margin
- Active workspaces
- Active users
- API request volume
- Token consumption
- Revenue by customer
- Profit by model
- Profit by supplier
- Remaining customer credit liabilities
- Failed requests
- Provider performance

Support date filters and safe CSV exports.

Keep deposits separate from earned revenue.

Keep unused customer credit visible as an obligation.

Recognize subscription management revenue across its
applicable service period.

Do not double count included subscription usage.

Provide reconciliation between usage and financial entries.

Do not build a full accounting or ERP system.

==================================================
19. SECURITY AND PRIVACY
==================================================

Security is mandatory from the beginning.

Implement:

- Secure password hashing
- Secure sessions
- Server-side authorization
- Workspace isolation
- Input validation
- Safe file uploads
- CSRF protection
- Appropriate CORS configuration
- Rate limits
- Secret management
- Audit logs
- Protected administrative routes
- Sensitive log redaction
- Safe Markdown rendering
- Secure API key storage
- Data deletion controls

Do not store raw API prompts and responses by default.

Store necessary usage metadata and billing information.

Web chat history must be user-controlled.

Support temporary conversations.

Protect customer files and documents.

Prevent arbitrary upstream URLs and unsafe redirects.

Restrict upstream connections to authorized destinations.

Use trusted libraries for security-sensitive operations.

Never hardcode credentials.

Never commit secrets.

Never send private customer data to unauthorized services.

Do not expose supplier credentials, financial margins
or internal configuration to customer interfaces.

==================================================
20. LOCAL DEVELOPMENT AND DEMO MODE
==================================================

The development environment is Windows.

The user wants to run the application locally.

Provide:

- Docker Compose
- PostgreSQL
- Redis
- Application services
- Persistent volumes
- Database migrations
- Automatic local setup
- Seed data
- Health checks
- PowerShell startup scripts

Required scripts:

scripts/start.ps1
scripts/stop.ps1
scripts/verify.ps1

The preferred startup command is:

.\scripts\start.ps1

Provide local URLs such as:

http://localhost:3000
http://localhost:4000

Use available ports if these are occupied.

Default local execution should work without paid
AI provider credentials.

Create a deterministic local demonstration provider.

It should support:

- Streaming text
- Simulated token usage
- Configurable response times
- Simulated errors
- Rate limits
- Failover testing
- Clearly marked media fixtures

Provide separate environments:

DEMO MODE
LIVE MODE

Display a visible DEMO indicator.

Never silently fallback to fake responses in live mode.

Create synthetic demo data covering:

- Operator
- Workspace administrator
- Workspace member
- Reseller
- Reseller customer
- Multiple workspaces
- Different credit balances
- Subscription plans
- Payment requests
- Usage history
- Financial reports

Generate unique local test credentials.

Store them in a local ignored file.

Do not publish credentials in documentation or Git.

Ensure demo initialization is idempotent.

Repeated startup must never duplicate financial balances.

If Docker is unavailable, support an alternative local
setup using existing Node.js, PostgreSQL and Redis.

Do not install system-wide software or change security
settings without authorization.

Do not expose the application publicly.

==================================================
21. DEVELOPMENT ROADMAP
==================================================

Maximum elapsed time: 24 hours.

Track actual time from the beginning of execution.

Preserve the original start time across context
compaction and resumed sessions.

Do not intentionally consume all available time.

### Phase 1 — Hour 0 to 1

- Inspect environment
- Verify models
- Initialize repository
- Establish contracts
- Define database schema
- Define architecture
- Establish design tokens
- Start parallel development

### Phase 2 — Hour 1 to 5

Deliver the first complete working vertical slice:

- Authentication
- Workspace
- Manual credit approval
- API key
- AI request
- Usage metering
- Correct wallet deduction
- Updated dashboard

### Phase 3 — Hour 5 to 11

- Full billing implementation
- Gateway
- Provider routing
- Chat
- Subscriptions
- Rate limits
- Administrative interface
- Reseller functionality

### Phase 4 — Hour 11 to 17

- Remaining provider adapters
- Playground
- Model comparison
- AI assistants
- Knowledge base
- Image
- Audio
- Video
- Localization
- Reporting

### Phase 5 — Hour 17 to 20

- Integrate all modules
- Verify all primary workflows
- Fix integration issues
- Improve UI
- Validate Windows startup

Freeze new features at hour 20.

### Phase 6 — Hour 20 to 24

Fable personally leads:

- Code review
- Financial verification
- Security review
- Browser testing
- Performance testing
- Regression testing
- UX refinement
- Bug fixing
- Final acceptance

If time becomes limited, protect these capabilities first:

P0:

- Authentication
- Workspace isolation
- Prepaid API access
- Accurate financial ledger
- Credit limitations
- Manual payment approval
- Subscription chat
- Provider routing
- Reseller credit allocation
- Bilingual usable interface
- Reliable local startup

All remaining requested features are P1.

Attempt all requested features.

Do not sacrifice financial or security correctness
to create the appearance of complete functionality.

==================================================
22. MANDATORY ACCEPTANCE TESTS
==================================================

Fable must execute and inspect the following tests.

### Test A — Startup

- Start from a clean configuration.
- Run migrations.
- Seed demo data.
- Sign in.
- Restart services.
- Confirm data persists.
- Confirm no duplicated credits.

### Test B — Workspace isolation

- Create two workspaces.
- Create users and API keys.
- Verify users can access permitted resources.
- Verify prohibited cross-workspace access is denied.
- Verify file and usage isolation.

### Test C — Wallet funding

At 300,000 TOMAN per USD:

A payment of 3,000,000 TOMAN before applicable taxes
must create exactly $10.00 in credit.

Approve it twice concurrently.

Only one financial credit must be recorded.

### Test D — Accurate settlement

Starting balance: $10.00

Reserved amount: $3.00

Actual request cost: $1.25

Expected final available balance: $8.75

Expected outstanding reservation: $0.00

### Test E — Concurrent spending

Starting balance: $1.00

Two simultaneous requests each require $0.80.

Both must not be authorized simultaneously.

No negative available balance is allowed.

### Test F — Subscriptions

Verify:

- Seat assignment
- Included limits
- Monthly reset
- Annual plans
- Expiration
- Reassignment
- Prevention of accidental API credit consumption

### Test G — Reseller

Starting balance: $100

Transfer: $30

Customer consumption: $4

Expected reseller balance: $70

Expected customer balance: $26

Expected total remaining funded balance: $96

### Test H — Gateway

Verify:

- Streaming
- Token usage
- Tool calling
- Provider errors
- Fallback before streaming
- No replay of partial streams
- Cost reconciliation
- Missing credentials
- Unsupported model capabilities

### Test I — Rate limits

Verify:

- One-minute limits
- Five-minute limits
- Seven-day limits
- Hard spending caps
- Multiple simultaneous keys
- Reset behavior
- Revoked access

### Test J — Pricing

Supplier cost: $0.30

Target gross margin: 40%

Expected minimum price: $0.50

Verify historical prices remain unchanged after updates.

### Test K — Browser experience

Using Playwright or available browser automation,
test complete workflows in Persian and English.

Check:

- Desktop layout
- Mobile layout
- RTL
- LTR
- Navigation
- Forms
- Financial displays
- Chat
- API key creation
- Payment approval
- Reseller functionality
- AI Studio
- Administrative screens
- Console errors

Capture screenshots.

Inspect screenshots visually.

Fix visible design defects.

### Test L — Performance

Use the local fixture provider.

Create a synthetic dataset with at least 30 workspaces.

Test graduated concurrent activity.

Start with 5, then 20, then 50 concurrent clients
if hardware permits.

Measure:

- Response time
- Time to first token
- Error rate
- Throughput
- Concurrent wallet operations
- Financial reconciliation

Do not infer actual production capacity solely from
revenue projections or local performance results.

Do not send paid load-testing traffic to real providers.

==================================================
23. QUALITY CONTROL
==================================================

Every major module must pass:

- Type checking
- Linting
- Unit tests
- Integration tests
- Relevant database tests
- Production build
- Relevant end-to-end tests

Fable must review critical source code paths directly.

Inspect:

- Authentication
- Permissions
- Billing transactions
- Database migrations
- Idempotency
- Concurrent reservations
- Provider cost calculations
- Provider routing
- Rate limiting
- Error handling
- Secret handling

Never fabricate successful tests.

Never skip failed checks merely to finish faster.

Never remove meaningful tests to obtain passing status.

When a problem is discovered:

1. Reproduce it.
2. Identify the cause.
3. Assign the fix.
4. Review the fix.
5. Execute regression tests.
6. Update the verification report.

Do not claim live integrations are verified without
successful authorized live requests.

Do not perform paid live requests without permission.

==================================================
24. PROJECT CONTINUITY
==================================================

Maintain these files throughout development:

CLAUDE.md
BUILD_STATE.md
QA_REPORT.md

BUILD_STATE.md must track:

- Actual start time
- Deadline
- Architecture decisions
- Current development phase
- Active agents
- File ownership
- Completed tasks
- Remaining tasks
- Known issues
- Test results
- Next executable actions

Keep the state concise and current.

Update it after each integration milestone and
before context compaction.

If the session resumes, read project state and
continue without restarting completed work.

Do not waste context by repeatedly reproducing
the complete original specification.

==================================================
25. FINAL DELIVERABLES
==================================================

Deliver:

1. Complete application source code.
2. Working frontend.
3. Working backend.
4. Database schema and migrations.
5. AI Gateway.
6. Implemented provider adapters.
7. Wallet and billing engine.
8. Subscription management.
9. Reseller functionality.
10. Administrative panel.
11. AI Studio.
12. Bilingual user interface.
13. Local demonstration provider.
14. Synthetic demo data.
15. Automated tests.
16. Docker configuration.
17. Windows startup scripts.
18. English README.
19. Persian quick-start guide.
20. API documentation.
21. Provider integration matrix.
22. Financial rules documentation.
23. QA report.
24. Screenshots.
25. Remaining work and deployment checklist.

For every feature, clearly identify its actual status:

- Verified locally
- Verified with live integration
- Implemented but unverified
- Blocked
- Deferred

The final response must be in Persian.

Include:

- What was built
- How to start the application
- Local application URLs
- How to access demo accounts
- How to configure real providers
- Actual test results
- Known limitations
- Important remaining risks
- Whether the product is ready for a local demonstration

Do not claim production readiness without evidence.

==================================================
26. FINAL EXECUTION DIRECTIVE
==================================================

You have sufficient product requirements.

Make reasonable, reversible engineering decisions
independently.

Avoid unnecessary questions.

Do not stop after creating a roadmap.

Do not wait for routine approvals between phases.

Do not change global machine settings, delete unrelated
user files, deploy publicly or incur external charges
without authorization.

Immediately:

1. Verify the execution environment.
2. Verify Fable, Opus and Sonnet availability.
3. Record the development deadline.
4. Establish architecture and shared contracts.
5. Launch parallel implementation agents.
6. Build the first end-to-end vertical slice.
7. Continue implementing the entire MVP.
8. Independently test and review everything.
9. Fix discovered defects.
10. Deliver the working local application.

START BUILDING MUXAI NOW.