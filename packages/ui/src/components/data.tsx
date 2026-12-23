'use client';

import { Check, Copy } from 'lucide-react';
import { useEffect, useState, type ComponentProps } from 'react';
import { cn } from '../lib/cn.ts';
import { formatToman, formatUsd, usdToToman, type MoneyPrecision, type UiLocale } from '../lib/format.ts';
import { Button, type ButtonProps } from './button.tsx';

/** Keys, code, URLs and identifiers stay left-to-right inside Persian text. */
export function Ltr({ className, ...props }: ComponentProps<'bdi'>) {
  return <bdi dir="ltr" className={cn('font-mono text-[0.92em]', className)} {...props} />;
}

/** USD amount from the API's decimal string; optional TOMAN equivalent at the API's rate. */
export function Money({
  value,
  locale,
  precision,
  signed,
  tomanPerUsd,
  className,
}: {
  value: string;
  locale: UiLocale;
  precision?: MoneyPrecision;
  signed?: boolean;
  tomanPerUsd?: string;
  className?: string;
}) {
  return (
    <span className={cn('tabular-nums', className)} title={`${value} USD`}>
      <bdi>{formatUsd(value, locale, { precision, signed })}</bdi>
      {tomanPerUsd && (
        <span className="block text-xs font-normal text-fg-muted">
          <bdi>≈ {formatToman(usdToToman(value, tomanPerUsd), locale)}</bdi>
        </span>
      )}
    </span>
  );
}

export function CopyButton({
  value,
  label,
  copiedLabel,
  onFailure,
  ...props
}: Omit<ButtonProps, 'value' | 'onClick'> & {
  value: string;
  label: string;
  copiedLabel: string;
  onFailure?: () => void;
}) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 2000);
    return () => clearTimeout(timer);
  }, [copied]);
  return (
    <Button
      variant="secondary"
      size="sm"
      {...props}
      onClick={() => {
        navigator.clipboard.writeText(value).then(
          () => setCopied(true),
          () => onFailure?.(),
        );
      }}
    >
      {copied ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}
      <span aria-live="polite">{copied ? copiedLabel : label}</span>
    </Button>
  );
}
