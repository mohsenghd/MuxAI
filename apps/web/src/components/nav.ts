import {
  Activity,
  Building2,
  ChartColumn,
  Cpu,
  CreditCard,
  KeyRound,
  LayoutDashboard,
  Plug,
  Receipt,
  Settings,
  Sparkles,
  Users,
  Wallet,
  ArrowLeftRight,
  type LucideIcon,
} from 'lucide-react';

export interface NavItem {
  href: string;
  /** Key in the common.nav namespace. */
  label: string;
  icon: LucideIcon;
}

export const customerNav: NavItem[] = [
  { href: '/overview', label: 'overview', icon: LayoutDashboard },
  { href: '/studio', label: 'studio', icon: Sparkles },
  { href: '/api-access', label: 'apiAccess', icon: KeyRound },
  { href: '/models', label: 'models', icon: Cpu },
  { href: '/people', label: 'people', icon: Users },
  { href: '/billing', label: 'billing', icon: Wallet },
  { href: '/settings', label: 'settings', icon: Settings },
];

export const resellerNav: NavItem[] = [
  { href: '/reseller', label: 'resellerOverview', icon: LayoutDashboard },
  { href: '/reseller/customers', label: 'customers', icon: Building2 },
  { href: '/reseller/credit', label: 'creditAllocation', icon: ArrowLeftRight },
  { href: '/reseller/usage', label: 'usage', icon: ChartColumn },
  { href: '/reseller/transactions', label: 'transactions', icon: Receipt },
];

export const adminNav: NavItem[] = [
  { href: '/admin', label: 'adminOverview', icon: LayoutDashboard },
  { href: '/admin/customers', label: 'customers', icon: Building2 },
  { href: '/admin/providers', label: 'providers', icon: Plug },
  { href: '/admin/models', label: 'modelsPricing', icon: Cpu },
  { href: '/admin/payments', label: 'payments', icon: CreditCard },
  { href: '/admin/reports', label: 'financialReports', icon: ChartColumn },
  { href: '/admin/health', label: 'systemHealth', icon: Activity },
  { href: '/admin/settings', label: 'adminSettings', icon: Settings },
];
