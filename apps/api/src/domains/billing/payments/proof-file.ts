// Proof-of-payment files: the type comes from the content, never from the client's claim.
import type { FastifyReply, FastifyRequest } from 'fastify';
import type {} from '@fastify/multipart';
import { AppError } from '@muxai/contracts';

export const MAX_PROOF_BYTES = 5 * 1024 * 1024;

const SIGNATURES: [contentType: string, bytes: number[]][] = [
  ['application/pdf', [0x25, 0x50, 0x44, 0x46, 0x2d]],
  ['image/png', [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]],
  ['image/jpeg', [0xff, 0xd8, 0xff]],
];

export function detectProofType(body: Uint8Array): string {
  if (body.byteLength > MAX_PROOF_BYTES) {
    throw new AppError(413, 'FILE_TOO_LARGE', 'The file exceeds 5 MB');
  }
  const match = SIGNATURES.find(([, bytes]) => bytes.every((byte, i) => body[i] === byte));
  if (!match)
    throw AppError.badRequest('INVALID_PROOF_FILE', 'The file must be a PDF, PNG or JPEG');
  return match[0];
}

/** The single file of a multipart upload, bounded to MAX_PROOF_BYTES in memory. */
export async function readProofUpload(
  request: FastifyRequest,
): Promise<{ name: string; body: Uint8Array }> {
  if (!request.isMultipart())
    throw AppError.badRequest('INVALID_PROOF_FILE', 'Send one file as form data');
  const file = await request.file({
    limits: { fileSize: MAX_PROOF_BYTES, files: 1 },
    throwFileSizeLimit: false,
  });
  if (!file || file.fieldname !== 'file') {
    throw AppError.badRequest('INVALID_PROOF_FILE', 'Send one file in the field "file"');
  }
  const body = await file.toBuffer();
  if (file.file.truncated) throw new AppError(413, 'FILE_TOO_LARGE', 'The file exceeds 5 MB');
  return { name: file.filename, body };
}

/** Always a download: customer files are never rendered on the application's origin. */
export function sendProof(
  reply: FastifyReply,
  proof: { stream: NodeJS.ReadableStream; contentType: string; fileName: string },
): FastifyReply {
  return reply
    .header('content-type', proof.contentType)
    .header('content-disposition', `attachment; filename*=UTF-8''${encodeFileName(proof.fileName)}`)
    .header('x-content-type-options', 'nosniff')
    .send(proof.stream);
}

function encodeFileName(name: string): string {
  return encodeURIComponent(Buffer.from(name).toString()).replace(
    /['()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}
