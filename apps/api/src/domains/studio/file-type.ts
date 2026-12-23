// Upload type check: the extension must be on the allow-list AND the bytes must agree with it.
import { AppError, ATTACHMENT_EXTENSIONS } from '@muxai/contracts';

export type FileKind = 'text' | 'pdf' | 'image';
export interface DetectedFile {
  kind: FileKind;
  mediaType: string;
}

const startsWith = (body: Uint8Array, bytes: number[], offset = 0): boolean =>
  bytes.every((byte, i) => body[offset + i] === byte);

/** UTF-8 without control characters other than tab, newlines and form feed; null otherwise. */
export function decodeText(body: Uint8Array): string | null {
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(body);
    // eslint-disable-next-line no-control-regex
    return /[\u0000-\u0008\u000b\u000e-\u001f]/.test(text) ? null : text;
  } catch {
    return null;
  }
}

function sniff(body: Uint8Array): DetectedFile | null {
  if (startsWith(body, [0x25, 0x50, 0x44, 0x46, 0x2d])) return { kind: 'pdf', mediaType: 'application/pdf' };
  if (startsWith(body, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return { kind: 'image', mediaType: 'image/png' };
  if (startsWith(body, [0xff, 0xd8, 0xff])) return { kind: 'image', mediaType: 'image/jpeg' };
  if (startsWith(body, [0x52, 0x49, 0x46, 0x46]) && startsWith(body, [0x57, 0x45, 0x42, 0x50], 8)) {
    return { kind: 'image', mediaType: 'image/webp' };
  }
  return decodeText(body) === null ? null : { kind: 'text', mediaType: 'text/plain' };
}

const EXPECTED: Record<(typeof ATTACHMENT_EXTENSIONS)[number], string> = {
  txt: 'text/plain',
  md: 'text/plain',
  pdf: 'application/pdf',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
};

export function detectFile(name: string, body: Uint8Array): DetectedFile {
  const extension = /\.([^.]+)$/.exec(name)?.[1]?.toLowerCase() ?? '';
  const allowed = ATTACHMENT_EXTENSIONS.find((e) => e === extension);
  if (!allowed) {
    throw new AppError(415, 'UNSUPPORTED_FILE_TYPE', 'This file type is not supported', {
      allowed: [...ATTACHMENT_EXTENSIONS],
    });
  }
  const detected = sniff(body);
  if (!detected || detected.mediaType !== EXPECTED[allowed]) {
    throw new AppError(415, 'FILE_CONTENT_MISMATCH', 'The file content does not match its type');
  }
  return allowed === 'md' ? { kind: 'text', mediaType: 'text/markdown' } : detected;
}
