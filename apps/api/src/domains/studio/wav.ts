// Length of a PCM WAV file, measured here: the duration is what transcription is billed by, so it
// is never taken from the client.
export function wavSeconds(body: Buffer): number | null {
  if (body.length < 44 || body.toString('latin1', 0, 4) !== 'RIFF' || body.toString('latin1', 8, 12) !== 'WAVE') {
    return null;
  }
  let byteRate = 0;
  for (let at = 12; at + 8 <= body.length; ) {
    const id = body.toString('latin1', at, at + 4);
    const size = body.readUInt32LE(at + 4);
    if (id === 'fmt ' && at + 20 <= body.length) {
      const channels = body.readUInt16LE(at + 10);
      const sampleRate = body.readUInt32LE(at + 12);
      const bits = body.readUInt16LE(at + 22);
      // Computed from the format rather than read from the header's own byte rate.
      byteRate = sampleRate * channels * Math.ceil(bits / 8);
    }
    if (id === 'data') {
      // A header may promise more than the file holds (or less than a stream wrote).
      const bytes = Math.min(size, body.length - at - 8);
      return byteRate > 0 && bytes > 0 ? Math.ceil(bytes / byteRate) : null;
    }
    at += 8 + size + (size % 2);
  }
  return null;
}
