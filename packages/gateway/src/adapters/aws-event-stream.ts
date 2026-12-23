// application/vnd.amazon.eventstream, checked 2026-12-23 against
// https://smithy.io/2.0/aws/amazon-eventstream.html
import { crc32 } from 'node:zlib';
import { malformed } from './http.ts';

export interface EventStreamMessage {
  headers: Record<string, string>;
  payload: Buffer;
}

/** Prelude (total length, headers length, CRC) and the trailing CRC. */
const PRELUDE = 12;
const OVERHEAD = PRELUDE + 4;
/** The format allows 24 MB; no event of a text model comes near this. */
const MAX_MESSAGE = 16 * 1024 * 1024;

export async function* eventStreamMessages(
  body: AsyncIterable<Uint8Array>,
): AsyncGenerator<EventStreamMessage, void, undefined> {
  let chunks: Buffer[] = [];
  let size = 0;
  let needed = PRELUDE;
  for await (const chunk of body) {
    chunks.push(Buffer.from(chunk));
    size += chunk.byteLength;
    if (size < needed) continue;
    let buffer = Buffer.concat(chunks);
    needed = PRELUDE;
    while (buffer.length >= PRELUDE) {
      const total = buffer.readUInt32BE(0);
      if (crc32(buffer.subarray(0, 8)) !== buffer.readUInt32BE(8))
        throw malformed('event stream prelude checksum');
      if (total < OVERHEAD || total > MAX_MESSAGE) throw malformed('event stream message size');
      if (buffer.length < total) {
        needed = total;
        break;
      }
      yield decode(buffer.subarray(0, total));
      buffer = buffer.subarray(total);
    }
    chunks = [buffer];
    size = buffer.length;
  }
  if (size > 0) throw malformed('event stream ended inside a message', false);
}

function decode(message: Buffer): EventStreamMessage {
  const end = message.length - 4;
  if (crc32(message.subarray(0, end)) !== message.readUInt32BE(end))
    throw malformed('event stream message checksum');
  const headersEnd = PRELUDE + message.readUInt32BE(4);
  if (headersEnd > end) throw malformed('event stream header size');
  return {
    headers: decodeHeaders(message.subarray(PRELUDE, headersEnd)),
    payload: message.subarray(headersEnd, end),
  };
}

/** Bytes of the types with a fixed length: booleans, byte, short, integer, long, timestamp, UUID. */
const FIXED_LENGTH: Record<number, number> = { 0: 0, 1: 0, 2: 1, 3: 2, 4: 4, 5: 8, 8: 8, 9: 16 };
const STRING = 7;

/** Only strings are kept: every header that describes a message is one. */
function decodeHeaders(data: Buffer): Record<string, string> {
  const headers: Record<string, string> = {};
  try {
    for (let at = 0; at < data.length;) {
      const nameEnd = at + 1 + data.readUInt8(at);
      const name = data.toString('utf8', at + 1, nameEnd);
      const type = data.readUInt8(nameEnd);
      at = nameEnd + 1;
      const fixed = FIXED_LENGTH[type];
      if (fixed !== undefined) {
        at += fixed;
        continue;
      }
      if (type !== 6 && type !== STRING) throw malformed('event stream header type');
      const end = at + 2 + data.readUInt16BE(at);
      if (end > data.length) throw malformed('event stream header length');
      if (type === STRING) headers[name] = data.toString('utf8', at + 2, end);
      at = end;
    }
  } catch (error) {
    if (error instanceof RangeError) throw malformed('event stream header length');
    throw error;
  }
  return headers;
}
