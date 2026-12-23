'use client';

import { Card, Logo } from '@muxai/ui';
import type { ReactNode } from 'react';
import { LanguageSwitcher } from '@/components/language-switcher';
import { Link } from '@/i18n/navigation';

/** Centered card page for signed-out flows. */
export function PublicFrame({ title, description, children }: { title: string; description?: string; children: ReactNode }) {
  return (
    <div className="flex min-h-dvh flex-col">
      <header className="flex items-center justify-between px-4 py-3 sm:px-8">
        <Link href="/" className="rounded-md">
          <Logo />
        </Link>
        <LanguageSwitcher />
      </header>
      <main className="grid flex-1 place-items-center px-4 py-8">
        <Card className="grid w-full max-w-sm grid-cols-1 gap-4 p-6">
          <div>
            <h1 className="text-lg font-semibold">{title}</h1>
            {description && <p className="text-fg-muted">{description}</p>}
          </div>
          {children}
        </Card>
      </main>
    </div>
  );
}
