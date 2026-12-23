// The two messages, in Persian and English: plain text plus a short HTML version. They contain the
// workspace name, the inviter's name, the link and its expiry, and nothing is loaded from anywhere.
import type { Locale } from '@muxai/contracts';

export interface MailContent {
  subject: string;
  text: string;
  html: string;
}

interface Copy {
  subject: string;
  intro: string;
  action: string;
  expires: string;
  ignore: string;
}

/** Names are typed by users: keep them on one line and unable to reorder the text around them. */
function clean(name: string): string {
  return name.replace(/[\p{Cc}\p{Zl}\p{Zp}\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]+/gu, ' ').trim().slice(0, 120);
}

/** Isolates a name whose direction may differ from the sentence. */
const isolate = (name: string): string => `\u2068${name}\u2069`;

const escapeHtml = (text: string): string =>
  text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

function formatExpiry(locale: Locale, date: Date): string {
  const format = (tag: string, timeZone: string) =>
    new Intl.DateTimeFormat(tag, { dateStyle: 'long', timeStyle: 'short', timeZone }).format(date);
  return locale === 'fa' ? `${format('fa-IR', 'Asia/Tehran')} به وقت تهران` : `${format('en-GB', 'UTC')} UTC`;
}

function render(locale: Locale, copy: Copy, link: string): MailContent {
  const paragraphs = [copy.intro, copy.action];
  const after = [copy.expires, copy.ignore];
  const p = (text: string) => `<p>${escapeHtml(text)}</p>`;
  const href = escapeHtml(link);
  return {
    subject: copy.subject,
    // The link has its own line, so its direction never mixes with the text.
    text: [...paragraphs, link, ...after].join('\n\n') + '\n',
    html: [
      `<!doctype html><html lang="${locale}" dir="${locale === 'fa' ? 'rtl' : 'ltr'}"><head><meta charset="utf-8"></head>`,
      '<body style="font-family:Tahoma,Arial,sans-serif;line-height:1.7">',
      ...paragraphs.map(p),
      `<p dir="ltr"><a href="${href}">${href}</a></p>`,
      ...after.map(p),
      '</body></html>',
    ].join('\n'),
  };
}

export function invitationMail(
  locale: Locale,
  input: { workspaceName: string; inviterName: string | null; link: string; expiresAt: Date },
): MailContent {
  const name = clean(input.workspaceName);
  const workspace = isolate(name);
  const inviter = input.inviterName ? isolate(clean(input.inviterName)) : null;
  const until = formatExpiry(locale, input.expiresAt);
  const copy: Copy =
    locale === 'fa'
      ? {
          subject: `دعوت به فضای کاری ${name} در MuxAI`,
          intro: inviter
            ? `${inviter} شما را به فضای کاری ${workspace} در MuxAI دعوت کرده است.`
            : `شما به فضای کاری ${workspace} در MuxAI دعوت شده‌اید.`,
          action: 'برای پذیرش دعوت، این پیوند را باز کنید:',
          expires: `این پیوند یک بار قابل استفاده است و تا ${until} اعتبار دارد.`,
          ignore: 'اگر منتظر این دعوت نبودید، این پیام را نادیده بگیرید.',
        }
      : {
          subject: `Invitation to the workspace ${name} on MuxAI`,
          intro: inviter
            ? `${inviter} invited you to the workspace ${workspace} on MuxAI.`
            : `You are invited to the workspace ${workspace} on MuxAI.`,
          action: 'Open this link to accept the invitation:',
          expires: `The link works once and expires on ${until}.`,
          ignore: 'If you did not expect this invitation, ignore this message.',
        };
  return render(locale, copy, input.link);
}

export function passwordResetMail(locale: Locale, input: { link: string; expiresAt: Date }): MailContent {
  const until = formatExpiry(locale, input.expiresAt);
  const copy: Copy =
    locale === 'fa'
      ? {
          subject: 'تعیین گذرواژهٔ جدید در MuxAI',
          intro: 'برای حساب شما در MuxAI درخواست تعیین گذرواژهٔ جدید ثبت شده است.',
          action: 'برای انتخاب گذرواژهٔ جدید، این پیوند را باز کنید:',
          expires: `این پیوند یک بار قابل استفاده است و تا ${until} اعتبار دارد.`,
          ignore: 'اگر شما این درخواست را نداده‌اید، این پیام را نادیده بگیرید؛ گذرواژهٔ شما تغییری نمی‌کند.',
        }
      : {
          subject: 'Choose a new MuxAI password',
          intro: 'A new password was requested for your MuxAI account.',
          action: 'Open this link to choose a new password:',
          expires: `The link works once and expires on ${until}.`,
          ignore: 'If you did not request this, ignore this message; your password stays as it is.',
        };
  return render(locale, copy, input.link);
}
