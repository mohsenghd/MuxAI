// Outgoing mail. Only the identity domain sends mail, so the port lives here.
export const MAIL_PORT = Symbol.for('muxai.identity.MailPort');

export interface MailMessage {
  to: string;
  subject: string;
  text: string;
  html: string;
}

export interface MailPort {
  /** false: links are handed over by the person who created them, as without a mail service. */
  readonly enabled: boolean;
  /** Resolves when the mail server accepted the message. Rejects with a MailError only. */
  send(message: MailMessage): Promise<void>;
}

export type MailFailure = 'RECIPIENT_REJECTED' | 'SERVER_UNAVAILABLE';

/**
 * Carries nothing the mail library reported except a code: its messages and properties can hold
 * the server address, the login and the recipient.
 */
export class MailError extends Error {
  constructor(
    readonly reason: MailFailure,
    /** Trying again cannot help. */
    readonly permanent: boolean,
    readonly code: string,
  ) {
    super(`mail not delivered: ${reason} (${code})`);
    this.name = 'MailError';
  }
}
