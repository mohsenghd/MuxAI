// Synthetic demo data. Every name says "demo"; e-mail addresses use the reserved .test domain.
// IDs and bank references are the natural keys that make the seed repeatable.
import { PLAN_TOOLS, type PlanInput, type WorkspaceRole } from '@muxai/contracts';

export interface DemoPerson {
  email: string;
  name: string;
}

export interface DemoWorkspace {
  id: string;
  name: string;
  admin: DemoPerson;
  member: DemoPerson;
  isReseller?: boolean;
  /** ID of the reseller workspace this one is a customer of. */
  customerOf?: string;
}

export const OPERATOR: DemoPerson = { email: 'operator@demo.muxai.test', name: 'Demo Operator' };

const people = (slug: string, label: string): { admin: DemoPerson; member: DemoPerson } => ({
  admin: { email: `admin@${slug}.demo.muxai.test`, name: `${label} Demo Admin` },
  member: { email: `member@${slug}.demo.muxai.test`, name: `${label} Demo Member` },
});

export const WORKSPACES: readonly DemoWorkspace[] = [
  { id: 'ws_demo_funded', name: 'Demo - Funded Company', ...people('funded', 'Funded') },
  { id: 'ws_demo_low', name: 'Demo - Low Balance Team', ...people('low', 'Low Balance') },
  { id: 'ws_demo_empty', name: 'Demo - Zero Balance Startup', ...people('empty', 'Zero Balance') },
  { id: 'ws_demo_reseller', name: 'Demo - Reseller Partner', isReseller: true, ...people('reseller', 'Reseller') },
  {
    id: 'ws_demo_client',
    name: 'Demo - Reseller Customer',
    customerOf: 'ws_demo_reseller',
    ...people('client', 'Reseller Customer'),
  },
];

export const ROLES: readonly { key: 'admin' | 'member'; role: WorkspaceRole }[] = [
  { key: 'admin', role: 'ADMIN' },
  { key: 'member', role: 'MEMBER' },
];

export interface DemoPayment {
  workspaceId: string;
  /** Already in normalized form (upper case, no separators). */
  bankReference: string;
  amountToman: string;
  outcome: 'approved' | 'pending' | 'rejected';
  rejectionReason?: string;
}

export const PAYMENTS: readonly DemoPayment[] = [
  // 3,000,000 TOMAN at the default rate of 300,000 is exactly 10 USD of credit.
  { workspaceId: 'ws_demo_funded', bankReference: 'DEMOFUNDED0001', amountToman: '3000000', outcome: 'approved' },
  { workspaceId: 'ws_demo_funded', bankReference: 'DEMOFUNDED0002', amountToman: '1500000', outcome: 'approved' },
  { workspaceId: 'ws_demo_low', bankReference: 'DEMOLOW0001', amountToman: '15000', outcome: 'approved' },
  { workspaceId: 'ws_demo_reseller', bankReference: 'DEMORESELLER0001', amountToman: '9000000', outcome: 'approved' },
  { workspaceId: 'ws_demo_empty', bankReference: 'DEMOEMPTY0001', amountToman: '1500000', outcome: 'pending' },
  {
    workspaceId: 'ws_demo_empty',
    bankReference: 'DEMOEMPTY0002',
    amountToman: '600000',
    outcome: 'rejected',
    rejectionReason: 'Demo data: the transfer was not found on the bank statement.',
  },
];

export const TAX_BPS = 1000;
export const API_KEY_NAME = 'Demo key';

/** Workspaces that receive an API key (the funded ones). */
export const KEYED_WORKSPACES: readonly string[] = ['ws_demo_funded', 'ws_demo_low', 'ws_demo_reseller'];

export interface DemoTraffic {
  workspaceId: string;
  requests: number;
}

export const TRAFFIC: readonly DemoTraffic[] = [
  { workspaceId: 'ws_demo_funded', requests: 30 },
  { workspaceId: 'ws_demo_low', requests: 12 },
  { workspaceId: 'ws_demo_reseller', requests: 6 },
];

// --------------------------------------------------------------- invoice parties

/** Printed on demo invoices. Every value says it is not real. */
export const DEMO_SELLER = {
  sellerLegalName: 'DEMO SELLER (sample data, not a real company)',
  sellerAddress: 'DEMO address, not a real location',
  sellerTaxId: 'DEMO-TAX-ID',
} as const;

export const DEMO_PAYEE = {
  payeeBankName: 'DEMO BANK (not a real bank)',
  payeeAccountHolder: 'DEMO ACCOUNT (do not send money)',
  payeeAccountNumber: '0000000000',
  /** Passes the IBAN checksum; belongs to no one. */
  payeeIban: 'IR220000000000000000000001',
} as const;

// --------------------------------------------------------------- subscription

export const DEMO_PLAN = {
  name: 'Demo - Team plan',
  description: 'Demo data: three seats with a monthly included allowance per seat.',
  monthlyPrice: '5.000000000',
  annualPrice: '50.000000000',
  seatCount: 3,
  allowancePerSeat: '2.000000000',
  allowedModels: null,
  rateLimits: [],
  tools: [...PLAN_TOOLS],
  renewalRule: 'MANUAL',
  apiCreditGrant: '0.000000000',
} satisfies PlanInput;

/** On sale and held by nobody: shows a plan without the Studio tools next to the full one. */
export const DEMO_STARTER_PLAN = {
  name: 'Demo - Starter plan',
  description: 'Demo data: chat, playground and model comparison only, without the Studio tools.',
  monthlyPrice: '2.000000000',
  annualPrice: '20.000000000',
  seatCount: 1,
  allowancePerSeat: '1.000000000',
  allowedModels: null,
  rateLimits: [],
  tools: [],
  renewalRule: 'MANUAL',
  apiCreditGrant: '0.000000000',
} satisfies PlanInput;

export const SUBSCRIPTION = {
  workspaceId: 'ws_demo_funded',
  bankReference: 'DEMOSUB0001',
  /** Requests the seated member makes against the included allowance. */
  requests: 3,
} as const;

// --------------------------------------------------------------- budgets

export const BUDGETS = {
  workspaceId: 'ws_demo_funded',
  workspaceMonthlyUsd: '10.000000000',
  memberMonthlyUsd: '3.000000000',
  apiKeyLimitUsd: '2.000000000',
} as const;

// --------------------------------------------------------------- reseller

export const TRANSFER = {
  resellerId: 'ws_demo_reseller',
  customerId: 'ws_demo_client',
  amountUsd: '5.000000000',
  idempotencyKey: 'demo-seed-transfer-0001',
  note: 'Demo credit transfer',
} as const;

// --------------------------------------------------------------- embeddings

export const EMBEDDINGS = {
  workspaceId: 'ws_demo_funded',
  inputs: [
    'Demo document: how to request an invoice.',
    'Demo document: refund rules for unused credit.',
    'Demo document: how to rotate an API key.',
    'Demo document: monthly allowance and reset date.',
  ],
} as const;
