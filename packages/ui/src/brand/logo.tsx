import { cn } from '../lib/cn.ts';

/** MuxAI symbol: several input lines multiplexed into one output. */
export function LogoMark({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 32 32" className={cn('size-7', className)} aria-hidden="true" focusable="false">
      <rect width="32" height="32" rx="7" className="fill-accent" />
      <g fill="none" className="stroke-accent-fg" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round">
        <path d="M7 9h4.5L18 16M7 16h18M7 23h4.5L18 16" />
      </g>
      <circle cx="24.5" cy="16" r="2.6" className="fill-accent-fg" />
    </svg>
  );
}

/** Drawn wordmark: no font dependency and identical in both directions. */
export function Wordmark({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 78 22"
      className={cn('h-4 w-auto', className)}
      fill="none"
      strokeWidth="2.6"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <path className="stroke-fg" d="M2 20V3l7 9 7-9v17M22 8v7a5 5 0 0 0 10 0V8m0 7v5M38 8l10 12M48 8 38 20" />
      <path className="stroke-accent" d="M54 20 61.5 3 69 20M57 14.5h9M76 3v17" />
    </svg>
  );
}

export function Logo({ className }: { className?: string }) {
  return (
    <span dir="ltr" role="img" aria-label="MuxAI" className={cn('inline-flex items-center gap-2', className)}>
      <LogoMark />
      <Wordmark />
    </span>
  );
}
