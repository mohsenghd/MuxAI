import { buttonVariants, Logo } from '@muxai/ui';
import { Braces, BookOpenText, Wallet, UsersRound, ChevronDown, Calculator } from 'lucide-react';
import { getTranslations, setRequestLocale } from 'next-intl/server';
import { LanguageSwitcher } from '@/components/language-switcher';
import { AccessRequestForm } from '@/features/public/access-request';
import { CodeSample, Estimate, RoutePreview } from '@/features/public/landing-tools';
import styles from '@/features/public/landing.module.css';
import { Link } from '@/i18n/navigation';

const links = ['overview', 'api', 'pricing', 'faq'] as const;
const features = [
  ['api', Braces],
  ['studio', BookOpenText],
  ['wallet', Wallet],
  ['reseller', UsersRound],
] as const;

export default async function LandingPage({ params }: { params: Promise<{ locale: string }> }) {
  const { locale } = await params;
  setRequestLocale(locale);
  const common = await getTranslations('common');
  const t = await getTranslations('home');
  return (
    <div className={styles.page} id="top">
      <header>
        <div className={styles.bar}>
          <Logo />
          <nav>
            {links.map((id) => (
              <a key={id} href={`#${id}`}>
                {t(id)}
              </a>
            ))}
          </nav>
          <div className="flex items-center gap-1 sm:gap-3">
            <LanguageSwitcher />
            <Link href="/sign-in" className={buttonVariants({ variant: 'secondary', size: 'md' })}>
              {common('signIn')}
            </Link>
          </div>
        </div>
      </header>
      <main>
        <section className={styles.hero}>
          <div className={styles.split}>
            <div>
              <h1>{t('headline')}</h1>
              <p>{t('pitch')}</p>
              <div className={styles.actions}>
                <a href="#request-access" className={buttonVariants({ size: 'lg' })}>
                  {t('action')}
                </a>
                <a href="#pricing" className={buttonVariants({ variant: 'secondary', size: 'lg' })}>
                  <Calculator aria-hidden />
                  {t('pricing')}
                </a>
              </div>
            </div>
            <RoutePreview />
          </div>
        </section>
        <section id="overview" className={styles.band}>
          <h2>{t('workflow')}</h2>
          <div className={styles.features}>
            {features.map(([id, Icon]) => (
              <div key={id}>
                <Icon aria-hidden strokeWidth={1.7} size={26} />
                <h3>{t(`features.${id}`)}</h3>
                <p>{t(`featureText.${id}`)}</p>
              </div>
            ))}
          </div>
        </section>
        <section id="api" className={styles.split}>
          <div>
            <h2>{t('codeHeading')}</h2>
            <p>{t('codeDetail')}</p>
          </div>
          <CodeSample />
        </section>
        <section id="pricing" className={styles.tint}>
          <div className={styles.split}>
            <div>
              <h2>{t('estimateTitle')}</h2>
              <p>{t('estimateHint')}</p>
              <p className={styles.disclaimer}>{t('excluded')}</p>
            </div>
            <Estimate />
          </div>
        </section>
        <div className={styles.split}>
          <section id="faq" className={styles.faq}>
            <h2>{t('contact')}</h2>
            <p>{t('contactBody')}</p>
            <h3>{t('help')}</h3>
            {(['access', 'subscription', 'models', 'privacy'] as const).map((id) => (
              <details key={id}>
                <summary>
                  {t(`questions.${id}`)}
                  <ChevronDown size={18} aria-hidden />
                </summary>
                <p>{t(`answers.${id}`)}</p>
              </details>
            ))}
          </section>
          <AccessRequestForm />
        </div>
      </main>
      <footer className={styles.bar}>
        <Logo />
        <a href="#top">{t('top')}</a>
      </footer>
    </div>
  );
}
