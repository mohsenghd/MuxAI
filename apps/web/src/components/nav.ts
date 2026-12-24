import {
  Activity,
  Building2,
  ChartColumn,
  Cpu,
  CreditCard,
  KeyRound,
  LayoutDashboard,
  Cable,
  Plug,
  Receipt,
  Settings,
  Sparkles,
  Users,
  Wallet,
  ArrowLeftRight,
  Boxes,
  CalendarClock,
  Gauge,
  Route,
  Ticket,
  TrendingUp,
  TriangleAlert,
  Truck,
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

/** Operator only: what MuxAI buys from suppliers. Never the customers' own subscriptions. */
export const supplyNav: NavItem[] = [
  { href: '/admin/supply', label: 'supplyOverview', icon: LayoutDashboard },
  { href: '/admin/supply/suppliers', label: 'suppliers', icon: Truck },
  { href: '/admin/supply/connections', label: 'supplyConnections', icon: Cable },
  { href: '/admin/supply/subscriptions', label: 'supplierSubscriptions', icon: Ticket },
  { href: '/admin/supply/pools', label: 'capacityPools', icon: Boxes },
  { href: '/admin/supply/routing', label: 'supplyRouting', icon: Route },
  { href: '/admin/supply/usage', label: 'supplyUsage', icon: Gauge },
  { href: '/admin/supply/economics', label: 'supplyEconomics', icon: TrendingUp },
  { href: '/admin/supply/renewals', label: 'renewals', icon: CalendarClock },
  { href: '/admin/supply/incidents', label: 'incidents', icon: TriangleAlert },
];
