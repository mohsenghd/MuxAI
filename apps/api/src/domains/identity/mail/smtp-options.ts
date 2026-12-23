// Reads SMTP_URL and MAIL_FROM. Problems never repeat a value: the URL carries a password.
import type { Env } from '@muxai/config';
import { emailSchema } from '@muxai/contracts';
import { isLoopbackUrl } from '../../../common/security/production-config.ts';

export interface SmtpOptions {
  host: string;
  port: number;
  /** TLS from the first byte (smtps://). */
  secure: boolean;
  /** Refuse to continue, and so to send the login, when the server offers no STARTTLS. */
  requireTLS: boolean;
  ignoreTLS: boolean;
  auth?: { user: string; pass: string };
}

export interface MailSender {
  name: string;
  address: string;
}

export function parseSmtpUrl(value: string): SmtpOptions {
  let url: URL;
  let auth: SmtpOptions['auth'];
  try {
    url = new URL(value);
    if (url.username) auth = { user: decodeURIComponent(url.username), pass: decodeURIComponent(url.password) };
  } catch {
    throw new Error('SMTP_URL is not a valid URL; percent-encode special characters in the login');
  }
  if (!['smtp:', 'smtps:'].includes(url.protocol) || !url.hostname) throw new Error('SMTP_URL must be smtp://host or smtps://host');
  // The library would accept switches here, among them ones that disable certificate checks.
  if (url.search || url.hash || !['', '/'].includes(url.pathname)) {
    throw new Error('SMTP_URL must have no path and no parameters');
  }
  const secure = url.protocol === 'smtps:';
  const loopback = isLoopbackUrl(value);
  return {
    host: url.hostname.replace(/^\[|\]$/g, ''),
    port: url.port ? Number(url.port) : secure ? 465 : 587,
    secure,
    requireTLS: !secure && !loopback,
    ignoreTLS: !secure && loopback,
    ...(auth ? { auth } : {}),
  };
}

/** `address` or `Name <address>`. */
export function parseSender(value: string): MailSender {
  const match = /^\s*(?:"?([^"<>\r\n]*?)"?\s*<([^<>\s]+)>|([^<>\s]+))\s*$/.exec(value);
  const address = emailSchema.safeParse(match?.[2] ?? match?.[3] ?? '');
  if (!address.success) throw new Error('MAIL_FROM must be an address or "Name <address>"');
  return { name: match?.[1]?.trim() ?? '', address: address.data };
}

/** Throws when MAIL_DRIVER=smtp cannot work, so that a broken setup stops at start. */
export function mailConfig(env: Env): { smtp: SmtpOptions; from: MailSender } | null {
  if (env.MAIL_DRIVER !== 'smtp') return null;
  return { smtp: parseSmtpUrl(env.SMTP_URL ?? ''), from: parseSender(env.MAIL_FROM ?? '') };
}
