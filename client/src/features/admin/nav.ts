import {
  BarChart3,
  Building2,
  Users,
  CreditCard,
  FileText,
  Layers,
  ClipboardList,
  SlidersHorizontal,
  Target,
  Receipt,
} from 'lucide-react';

export const ADMIN_NAV = [
  { label: 'Dashboard', to: '/admin', icon: BarChart3, end: true },
  { label: 'Organizations', to: '/admin/workspaces', icon: Building2 },
  { label: 'Users', to: '/admin/users', icon: Users },
  { label: 'Subscriptions', to: '/admin/subscriptions', icon: Target },
  { label: 'Billing', to: '/admin/billing', icon: CreditCard },
  { label: 'Payments', to: '/admin/payments', icon: Receipt, superAdminOnly: true },
  { label: 'Invoices', to: '/admin/invoices', icon: FileText },
  { label: 'Plans', to: '/admin/plans', icon: Layers },
  { label: 'Audit log', to: '/admin/audit-logs', icon: ClipboardList },
  { label: 'System', to: '/admin/system', icon: SlidersHorizontal },
] as const;
