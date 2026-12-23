import { buttonVariants, Logo } from '@muxai/ui';
import { getTranslations, setRequestLocale } from 'next-intl/server';
import { LanguageSwitcher } from '@/components/language-switcher';
import { AccessRequestForm } from '@/features/public/access-request';
import { Link } from '@/i18n/navigation';

const POINTS = ['api', 'wallet', 'control', 'teams'] as const;

export default async function LandingPage({ params }: { params: Promise<{ locale: string }> }) {
  const { locale } = await params;
  setRequestLocale(locale);
  const t = await getTranslations('common');
  const landing = await getTranslations('public.landing');
  return (
    <div className="flex min-h-dvh flex-col">
      <header className="flex items-center justify-between gap-3 border-b border-border bg-surface px-4 py-3 sm:px-8">
        <Logo />
        <div className="flex items-center gap-2">
          <LanguageSwitcher />
          <Link href="/sign-in" className={buttonVariants({ variant: 'secondary', size: 'sm' })}>
            {t('signIn')}
          </Link>
        </div>
      </header>
      <main className="mx-auto grid w-full max-w-5xl flex-1 grid-cols-1 content-start gap-10 px-4 py-10 sm:px-8 lg:grid-cols-[minmax(0,1fr)_24rem] lg:py-16">
        <div className="grid content-start gap-6">
          <div className="grid gap-3">
            <h1 className="text-3xl font-semibold text-balance">{t('tagline')}</h1>
            <p className="max-w-xl text-base text-fg-muted">{t('landingBody')}</p>
          </div>
          <ul className="grid gap-4 sm:grid-cols-2">
            {POINTS.map((point) => (
              <li key={point} className="border-s-2 border-accent ps-3">
                <h2 className="font-semibold">{landing(`${point}Title`)}</h2>
                <p className="text-fg-muted">{landing(`${point}Body`)}</p>
              </li>
            ))}
          </ul>
        </div>
        <AccessRequestForm />
      </main>
    </div>
  );
}
