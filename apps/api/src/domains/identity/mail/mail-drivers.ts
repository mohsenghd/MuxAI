import { createTransport, type Transporter } from 'nodemailer';
import type { Provider } from '@nestjs/common';
import type { Env } from '@muxai/config';
import { ENV } from '../../../common/tokens.ts';
import { MAIL_PORT, MailError, type MailMessage, type MailPort } from './mail.port.ts';
import { mailConfig, type MailSender, type SmtpOptions } from './smtp-options.ts';

const TIMEOUTS = { connectionTimeout: 10_000, greetingTimeout: 10_000, socketTimeout: 30_000 };

/** MAIL_DRIVER=none. */
export class NoMailer implements MailPort {
  readonly enabled = false;
  send(): Promise<void> {
    // Reached only when mail was switched off with messages still waiting.
    return Promise.reject(new MailError('SERVER_UNAVAILABLE', true, 'MAIL_DISABLED'));
  }
}

function toMailError(error: unknown): MailError {
  const { code, responseCode } = (error ?? {}) as { code?: unknown; responseCode?: unknown };
  const status = typeof responseCode === 'number' ? responseCode : 0;
  // 5xx for the recipient or the content is final; a refused login is ours to repair, so retry.
  const permanent = status >= 500 && (code === 'EENVELOPE' || code === 'EMESSAGE');
  const label = typeof code === 'string' && /^[A-Z_]{1,40}$/.test(code) ? code : 'UNKNOWN';
  return new MailError(permanent ? 'RECIPIENT_REJECTED' : 'SERVER_UNAVAILABLE', permanent, status ? `${label} ${status}` : label);
}

export class SmtpMailer implements MailPort {
  readonly enabled = true;
  private readonly transport: Transporter;

  constructor(
    options: SmtpOptions,
    private readonly from: MailSender,
    /** Name given to the mail server; the default would be this machine's name. */
    clientName: string,
  ) {
    this.transport = createTransport({
      ...options,
      ...TIMEOUTS,
      name: clientName,
      logger: false,
      disableFileAccess: true,
      disableUrlAccess: true,
    });
  }

  async send({ to, subject, text, html }: MailMessage): Promise<void> {
    try {
      await this.transport.sendMail({
        from: this.from,
        to: { name: '', address: to },
        subject,
        text,
        html,
        headers: { 'Auto-Submitted': 'auto-generated' },
        xMailer: false,
      });
    } catch (error) {
      throw toMailError(error);
    }
  }
}

export const mailPortProvider: Provider = {
  provide: MAIL_PORT,
  inject: [ENV],
  useFactory: (env: Env): MailPort => {
    const config = mailConfig(env);
    return config ? new SmtpMailer(config.smtp, config.from, new URL(env.WEB_ORIGIN).hostname) : new NoMailer();
  },
};
