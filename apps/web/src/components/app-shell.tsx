'use client';

import {
  Badge,
  Button,
  cn,
  Dialog,
  DialogContent,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  ErrorState,
  Logo,
  readTheme,
  setTheme,
  THEMES,
  type Theme,
  Select,
  Skeleton,
  toast,
  Tooltip,
} from '@muxai/ui';
import type { MeResponse } from '@muxai/contracts';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { CircleUser, LogOut, Menu, Monitor, Moon, Sun } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { useEffect, useState, type ReactNode } from 'react';
import { Link, usePathname, useRouter } from '@/i18n/navigation';
import { setCsrfToken } from '@/lib/api/client';
import { api } from '@/lib/api/endpoints';
import { isUnauthenticated, ME_KEY, useActiveWorkspace, useMe } from '@/lib/api/queries';
import { useErrorMessage } from '@/lib/errors';
import { NotificationBell } from '@/features/notifications/bell';
import { LanguageSwitcher } from './language-switcher.tsx';
import { adminNav, customerNav, resellerNav, supplyNav, type NavItem } from './nav.ts';

function NavGroup({ title, items, onNavigate }: { title?: string; items: NavItem[]; onNavigate?: () => void }) {
  const t = useTranslations('common.nav');
  const pathname = usePathname();
  return (
    <div className="grid gap-0.5">
      {title && <p className="px-2 pt-4 pb-1 text-xs font-medium text-fg-muted">{title}</p>}
      {items.map(({ href, label, icon: Icon }) => {
        const exact = href === '/admin' || href === '/reseller' || href === '/admin/supply';
        const active = pathname === href || (!exact && pathname.startsWith(`${href}/`)) ||
          // Agreements are reached from their supplier.
          (href === '/admin/supply/suppliers' && pathname.startsWith('/admin/supply/agreements/'));
        return (
          <Link
            key={href}
            href={href}
            onClick={onNavigate}
            aria-current={active ? 'page' : undefined}
            className={cn(
              'flex items-center gap-2.5 rounded-md px-2 py-1.5 font-medium text-fg-muted hover:bg-surface-muted hover:text-fg',
              active && 'bg-accent-soft text-accent hover:bg-accent-soft hover:text-accent',
            )}
          >
            <Icon className="size-4 shrink-0" aria-hidden="true" />
            {t(label)}
          </Link>
        );
      })}
    </div>
  );
}

function Navigation({ me, onNavigate }: { me: MeResponse; onNavigate?: () => void }) {
  const t = useTranslations('common');
  const workspace = useActiveWorkspace();
  return (
    <nav aria-label={t('mainNavigation')}>
      {/* An operator without a workspace has nothing to open there. */}
      {!(me.user.isPlatformOperator && me.memberships.length === 0) && <NavGroup items={customerNav} onNavigate={onNavigate} />}
      {workspace?.isReseller && <NavGroup title={t('nav.reseller')} items={resellerNav} onNavigate={onNavigate} />}
      {me.user.isPlatformOperator && (
        <NavGroup title={t('nav.administration')} items={adminNav} onNavigate={onNavigate} />
      )}
      {me.user.isPlatformOperator && <NavGroup title={t('nav.supply')} items={supplyNav} onNavigate={onNavigate} />}
    </nav>
  );
}

function WorkspaceSwitcher({ me }: { me: MeResponse }) {
  const t = useTranslations('common');
  const client = useQueryClient();
  const router = useRouter();
  const message = useErrorMessage();
  const change = useMutation({
    mutationFn: api.switchWorkspace,
    onSuccess: (next) => {
      setCsrfToken(next.csrfToken);
      client.removeQueries({ queryKey: ['ws'] });
      client.setQueryData(ME_KEY, next);
      router.push('/overview');
    },
    onError: (error) => toast.error(message(error)),
  });

  if (me.memberships.length === 0) return <span className="text-fg-muted">{t('noWorkspace')}</span>;
  if (me.memberships.length === 1) {
    // bdi takes its direction from the name, so the ellipsis falls at the end of the text.
    return (
      <span className="flex min-w-0">
        <bdi className="truncate font-medium">{me.memberships[0]!.workspaceName}</bdi>
      </span>
    );
  }
  return (
    <Select
      aria-label={t('workspace')}
      className="h-8 w-full max-w-64 truncate"
      dir="auto"
      value={me.activeWorkspaceId ?? ''}
      disabled={change.isPending}
      onChange={(event) => change.mutate(event.target.value)}
    >
      {me.activeWorkspaceId === null && <option value="">{t('chooseWorkspace')}</option>}
      {me.memberships.map((m) => (
        <option key={m.workspaceId} value={m.workspaceId} disabled={m.status === 'SUSPENDED'}>
          {m.workspaceName}
          {m.status === 'SUSPENDED' ? ` (${t('suspended')})` : ''}
        </option>
      ))}
    </Select>
  );
}

const THEME_ICONS = { light: Sun, dark: Moon, system: Monitor };

/** Mounted with the menu, so it shows the saved choice every time the menu opens. */
function ThemeChoice() {
  const t = useTranslations('common.theme');
  const [theme, setChoice] = useState<Theme>(() => readTheme(document.cookie));
  return (
    <>
      <DropdownMenuLabel>{t('label')}</DropdownMenuLabel>
      <DropdownMenuRadioGroup
        value={theme}
        onValueChange={(value) => {
          setTheme(value as Theme);
          setChoice(value as Theme);
        }}
      >
        {THEMES.map((value) => {
          const Icon = THEME_ICONS[value];
          return (
            <DropdownMenuRadioItem key={value} value={value} data-testid={`theme-${value}`}>
              <Icon aria-hidden="true" />
              {t(value)}
            </DropdownMenuRadioItem>
          );
        })}
      </DropdownMenuRadioGroup>
    </>
  );
}

function UserMenu({ me }: { me: MeResponse }) {
  const t = useTranslations('common');
  const client = useQueryClient();
  const router = useRouter();
  const message = useErrorMessage();
  const signOut = useMutation({
    mutationFn: api.logout,
    onSuccess: () => {
      setCsrfToken(null);
      router.replace('/sign-in');
      client.clear();
    },
    onError: (error) => toast.error(message(error)),
  });
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="ghost" size="icon" aria-label={t('userMenu')}>
          <CircleUser aria-hidden="true" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <DropdownMenuLabel>
          <span className="block font-medium text-fg">{me.user.name}</span>
          <bdi dir="ltr">{me.user.email}</bdi>
        </DropdownMenuLabel>
        <DropdownMenuSeparator />
        <ThemeChoice />
        <DropdownMenuSeparator />
        <DropdownMenuItem onSelect={() => signOut.mutate()} disabled={signOut.isPending}>
          <LogOut aria-hidden="true" className="rtl:-scale-x-100" />
          {t('signOut')}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function DemoBadge() {
  const t = useTranslations('common');
  return (
    <Tooltip content={t('demoExplanation')}>
      <Badge tone="warning" tabIndex={0} className="border border-warning/40 font-semibold" data-testid="demo-badge">
        <bdi dir="ltr">DEMO</bdi>
        <span className="hidden sm:inline">{t('demoMode')}</span>
        <span className="sr-only">{t('demoExplanation')}</span>
      </Badge>
    </Tooltip>
  );
}

export function AppShell({ children }: { children: ReactNode }) {
  const t = useTranslations('common');
  const me = useMe();
  const router = useRouter();
  const message = useErrorMessage();
  const [menuOpen, setMenuOpen] = useState(false);
  const signedOut = isUnauthenticated(me.error);

  useEffect(() => {
    if (signedOut) router.replace('/sign-in');
  }, [signedOut, router]);

  if (signedOut || (!me.data && !me.error)) {
    return (
      <div role="status" aria-label={t('loading')} className="mx-auto grid max-w-5xl gap-4 p-6">
        <Skeleton className="h-8 w-40" />
        <Skeleton className="h-32" />
        <Skeleton className="h-64" />
      </div>
    );
  }
  if (!me.data) {
    return (
      <ErrorState
        title={t('loadFailed')}
        description={message(me.error)}
        retryLabel={t('retry')}
        onRetry={() => void me.refetch()}
      />
    );
  }

  return (
    <div className="min-h-dvh lg:grid lg:grid-cols-[15rem_minmax(0,1fr)] print:!block print:min-h-0">
      <a href="#main" className="sr-only focus:not-sr-only focus:fixed focus:start-2 focus:top-2 focus:z-50 focus:rounded-md focus:bg-surface focus:px-3 focus:py-2">
        {t('skipToContent')}
      </a>
      {/* The column carries the background and border down the whole page; its content stays in view. */}
      <div className="hidden border-e border-border bg-surface lg:block print:!hidden">
        <aside className="sticky top-0 h-dvh overflow-y-auto p-3">
          <Link href="/overview" className="mb-4 inline-flex rounded-md px-2 py-1">
            <Logo />
          </Link>
          <Navigation me={me.data} />
        </aside>
      </div>
      <div className="min-w-0">
        <header className="sticky top-0 z-30 flex h-14 items-center gap-1 border-b border-border bg-surface px-3 sm:gap-2 sm:px-5 print:hidden">
          <Button
            variant="ghost"
            size="icon"
            className="lg:hidden"
            aria-label={t('openMenu')}
            aria-expanded={menuOpen}
            onClick={() => setMenuOpen(true)}
          >
            <Menu aria-hidden="true" />
          </Button>
          <div className="min-w-0 flex-1">
            <WorkspaceSwitcher me={me.data} />
          </div>
          {me.data.mode === 'demo' && <DemoBadge />}
          {(me.data.activeWorkspaceId || me.data.user.isPlatformOperator) && (
            <NotificationBell workspaceId={me.data.activeWorkspaceId ?? 'platform'} />
          )}
          <LanguageSwitcher />
          <UserMenu me={me.data} />
        </header>
        <main id="main" className="mx-auto w-full max-w-6xl p-4 sm:p-6 print:p-0">
          {children}
        </main>
      </div>
      <Dialog open={menuOpen} onOpenChange={setMenuOpen}>
        <DialogContent
          title={<Logo />}
          closeLabel={t('close')}
          className="start-0 top-0 h-dvh max-h-dvh w-72 max-w-[85vw] translate-y-0 rounded-none ltr:translate-x-0 rtl:translate-x-0"
        >
          <Navigation me={me.data} onNavigate={() => setMenuOpen(false)} />
        </DialogContent>
      </Dialog>
    </div>
  );
}
