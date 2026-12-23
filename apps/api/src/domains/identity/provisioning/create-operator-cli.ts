// Command line of create-operator.ts: arguments, password input and messages. Nothing typed by the
// user other than a valid email is ever printed, because a password may land in the wrong place.
import { createInterface } from 'node:readline';
import { Writable } from 'node:stream';
import { AppError, emailSchema, newPasswordSchema, PASSWORD_MIN_LENGTH } from '@muxai/contracts';
import type { CreateOperatorInput } from './identity-provisioning.service.ts';

export const USAGE =
  'usage: create-operator --email <address> [--additional]   (the password is read from standard input)';
const MAX_INPUT_BYTES = 4096;

/** The command did nothing, for a reason the user can fix. */
export class Refusal extends Error {}

export type PasswordInput = NodeJS.ReadableStream & { isTTY?: boolean };

export interface CliIo {
  stdin: PasswordInput;
  /** Prompts and results. */
  say: (text: string) => void;
}

export function parseArguments(argv: readonly string[]): { email: string; additional: boolean } {
  let address: string | undefined;
  let additional = false;
  for (let i = 0; i < argv.length; i += 1) {
    const next = argv[i + 1];
    if (argv[i] === '--additional') additional = true;
    else if (argv[i] === '--email' && address === undefined && next !== undefined) {
      address = next;
      i += 1;
    } else throw new Refusal(`argument ${i + 1} is not valid (a password is never an argument)\n${USAGE}`);
  }
  if (address === undefined) throw new Refusal(`--email is required\n${USAGE}`);
  const email = emailSchema.safeParse(address);
  if (!email.success) throw new Refusal('--email is not a valid email address');
  return { email: email.data, additional };
}

/** First line of a pipe or file, without its line ending. */
async function readLine(stdin: PasswordInput): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of stdin) {
    const bytes = Buffer.from(chunk);
    const end = bytes.indexOf(0x0a);
    chunks.push(end === -1 ? bytes : bytes.subarray(0, end));
    size += bytes.length;
    if (end !== -1) break;
    if (size > MAX_INPUT_BYTES) throw new Refusal('the password is too long');
  }
  try {
    // Drops a byte order mark, which some Windows shells put in front of piped text.
    return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)).replace(/\r$/, '');
  } catch {
    throw new Refusal('the password on standard input is not valid UTF-8');
  }
}

/** Asks twice on a terminal. readline does the editing; its echo goes nowhere. */
async function promptTwice(stdin: PasswordInput, say: CliIo['say']): Promise<string> {
  const silent = new Writable({ write: (_chunk, _encoding, done) => done() });
  const terminal = createInterface({ input: stdin, output: silent, terminal: true, historySize: 0 });
  const ask = (label: string): Promise<string> =>
    new Promise((resolve, reject) => {
      const cancel = (): void => reject(new Refusal('cancelled'));
      terminal.once('SIGINT', cancel);
      terminal.once('close', cancel);
      say(label);
      terminal.question('', (answer) => {
        terminal.off('SIGINT', cancel);
        terminal.off('close', cancel);
        say('\n');
        resolve(answer);
      });
    });
  try {
    const password = await ask(`Password (at least ${PASSWORD_MIN_LENGTH} characters, not shown): `);
    if ((await ask('Repeat the password: ')) !== password) throw new Refusal('the two passwords differ');
    return password;
  } finally {
    terminal.close();
  }
}

export async function readPassword({ stdin, say }: CliIo): Promise<string> {
  const password = newPasswordSchema.safeParse(stdin.isTTY ? await promptTwice(stdin, say) : await readLine(stdin));
  if (!password.success) {
    throw new Refusal(
      `the password does not meet the policy: ${password.error.issues.map((i) => i.message).join('; ')}`,
    );
  }
  return password.data;
}

/** `create` opens the application; it runs only after the arguments and the password are valid. */
export async function createOperatorCommand(
  argv: readonly string[],
  io: CliIo,
  create: (input: CreateOperatorInput) => Promise<{ id: string }>,
): Promise<void> {
  const { email, additional } = parseArguments(argv);
  const password = await readPassword(io);
  try {
    const { id } = await create({ email, password, additional });
    io.say(`create-operator: created operator ${email} (user ${id})\n`);
  } catch (error) {
    if (error instanceof AppError) throw new Refusal(error.message);
    throw error;
  }
}
