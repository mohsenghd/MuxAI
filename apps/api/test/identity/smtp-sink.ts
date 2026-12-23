// A mail server for tests: accepts messages on loopback and keeps them in memory.
import { createServer, type Server, type Socket } from 'node:net';

export type SinkMode = 'accept' | 'reject_recipient' | 'try_later' | 'refuse_login';

export interface ReceivedMail {
  to: string;
  headers: Map<string, string>;
  text: string;
  html: string;
}

const RCPT_REPLY: Record<SinkMode, string> = {
  accept: '250 ok',
  refuse_login: '250 ok',
  reject_recipient: '550 5.1.1 no such mailbox',
  try_later: '451 4.7.1 greylisted',
};

export class SmtpSink {
  mode: SinkMode = 'accept';
  /** This server speaks no TLS; a hostile one could still claim to. */
  startTlsReply = '502 not implemented';
  readonly mails: ReceivedMail[] = [];
  /** Every command received, including the login. */
  readonly commands: string[] = [];
  private server: Server | undefined;
  private readonly sockets = new Set<Socket>();

  constructor(readonly port: number) {}

  start(): Promise<void> {
    const server = createServer((socket) => this.serve(socket));
    this.server = server;
    return new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(this.port, '127.0.0.1', resolve);
    });
  }

  async stop(): Promise<void> {
    const server = this.server;
    this.server = undefined;
    for (const socket of this.sockets) socket.destroy();
    if (server) await new Promise((resolve) => server.close(resolve));
  }

  to(address: string): ReceivedMail[] {
    return this.mails.filter((mail) => mail.to === address);
  }

  private serve(socket: Socket): void {
    this.sockets.add(socket);
    socket.on('close', () => this.sockets.delete(socket));
    socket.on('error', () => undefined);
    let buffer = '';
    let recipient = '';
    let inData = false;
    const say = (line: string) => socket.write(`${line}\r\n`);
    say('220 sink ESMTP');
    socket.on('data', (chunk) => {
      buffer += chunk.toString('latin1');
      for (;;) {
        const end = buffer.indexOf(inData ? '\r\n.\r\n' : '\r\n');
        if (end === -1) return;
        const part = buffer.slice(0, end);
        buffer = buffer.slice(end + (inData ? 5 : 2));
        if (inData) {
          inData = false;
          this.mails.push(parseMail(recipient, part.replace(/^\.\./gm, '.')));
          say('250 stored');
          continue;
        }
        this.commands.push(part);
        const verb = part.slice(0, 4).toUpperCase();
        if (verb === 'EHLO') socket.write('250-sink\r\n250-AUTH PLAIN\r\n250 8BITMIME\r\n');
        else if (verb === 'AUTH') say(this.mode === 'refuse_login' ? `535 5.7.8 refused: ${part}` : '235 ok');
        else if (verb === 'STAR') say(this.startTlsReply);
        else if (verb === 'RCPT') {
          recipient = /<([^>]+)>/.exec(part)?.[1] ?? '';
          say(RCPT_REPLY[this.mode]);
        } else if (verb === 'DATA') {
          inData = true;
          say('354 go on');
        } else if (verb === 'QUIT') {
          say('221 bye');
          socket.end();
        } else say('250 ok');
      }
    });
  }
}

function splitPart(raw: string): { headers: Map<string, string>; body: string } {
  const gap = raw.indexOf('\r\n\r\n');
  const headers = new Map<string, string>();
  for (const line of raw.slice(0, gap).replace(/\r\n[ \t]+/g, ' ').split('\r\n')) {
    const colon = line.indexOf(':');
    headers.set(line.slice(0, colon).toLowerCase(), line.slice(colon + 1).trim());
  }
  return { headers, body: raw.slice(gap + 4) };
}

function decodeQuoted(text: string): Buffer {
  return Buffer.from(
    text.replace(/=\r\n/g, '').replace(/=([0-9A-F]{2})/gi, (_m, hex: string) => String.fromCharCode(parseInt(hex, 16))),
    'latin1',
  );
}

function decodeBody(headers: Map<string, string>, body: string): string {
  const encoding = headers.get('content-transfer-encoding')?.toLowerCase();
  if (encoding === 'base64') return Buffer.from(body, 'base64').toString('utf8');
  return (encoding === 'quoted-printable' ? decodeQuoted(body) : Buffer.from(body, 'latin1')).toString('utf8');
}

function decodeHeader(value: string): string {
  return value
    .replace(/\?=\s+=\?/g, '?==?')
    .replace(/=\?utf-8\?([bq])\?([^?]*)\?=/gi, (_m, kind: string, data: string) =>
      (kind.toLowerCase() === 'b' ? Buffer.from(data, 'base64') : decodeQuoted(data.replaceAll('_', ' '))).toString('utf8'),
    );
}

function parseMail(to: string, raw: string): ReceivedMail {
  const { headers, body } = splitPart(raw);
  const boundary = /boundary="?([^";]+)"?/.exec(headers.get('content-type') ?? '')?.[1] ?? '';
  const parts = body.split(`--${boundary}`).slice(1, -1).map((part) => splitPart(part.replace(/^\r\n/, '')));
  const find = (type: string) => {
    const part = parts.find((p) => p.headers.get('content-type')?.startsWith(type));
    return part ? decodeBody(part.headers, part.body).replaceAll('\r\n', '\n') : '';
  };
  for (const [name, value] of headers) headers.set(name, decodeHeader(value));
  return { to, headers, text: find('text/plain'), html: find('text/html') };
}
