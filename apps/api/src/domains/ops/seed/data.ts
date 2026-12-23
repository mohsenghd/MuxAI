// Synthetic demo data. Every name says "demo"; e-mail addresses use the reserved .test domain.
// IDs and bank references are the natural keys that make the seed repeatable.
import type { WorkspaceRole } from '@muxai/contracts';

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
