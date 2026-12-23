// The one way to send a file. Untrusted content never renders on the API origin: everything is an
// attachment except a few media types that cannot carry script.
import type { FastifyReply } from 'fastify';
import { sanitizeFileName } from '../storage/local-storage.ts';

export type Disposition = 'attachment' | 'inline';

export interface FileResponse {
  body: NodeJS.ReadableStream | Uint8Array | string;
  /** Shown in the save dialog; sanitized here. */
  fileName: string;
  contentType: string;
  /** `inline` is honoured for raster images, audio and video only. Default: attachment. */
  disposition?: Disposition;
}

const INLINE_TYPES = /^(image\/(png|jpeg|webp|gif)|audio\/(mpeg|wav|ogg|webm|mp4|aac|flac)|video\/(mp4|webm|ogg))$/;
const CONTENT_TYPE = /^[\w.+-]+\/[\w.+-]+(; ?charset=[\w-]+)?$/;

/** RFC 6266 header value: an ASCII fallback plus the UTF-8 name. */
export function contentDisposition(disposition: Disposition, fileName: string): string {
  // The round trip replaces lone surrogates, which encodeURIComponent rejects.
  const name = Buffer.from(sanitizeFileName(fileName), 'utf8').toString('utf8');
  const ascii = name.replace(/[^\x20-\x7e]|[\\"%]/g, '_');
  const encoded = encodeURIComponent(name).replace(
    /['()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `${disposition}; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

export function sendFile(reply: FastifyReply, file: FileResponse): FastifyReply {
  const contentType = CONTENT_TYPE.test(file.contentType) ? file.contentType : 'application/octet-stream';
  const inline = file.disposition === 'inline' && INLINE_TYPES.test(contentType);
  return reply
    .header('content-type', contentType)
    .header('content-disposition', contentDisposition(inline ? 'inline' : 'attachment', file.fileName))
    .header('x-content-type-options', 'nosniff')
    .header('cache-control', 'private, no-store')
    .send(file.body);
}
