// Minimal MP4 (H.264 Baseline) writer for the demo video. Every picture is an IDR picture made of
// I_PCM macroblocks: raw samples, so no transform or entropy coder is needed. One frame per second.

type Luma = (x: number, y: number, frame: number) => number;

export function encodeDemoVideo(
  width: number,
  height: number,
  seconds: number,
  luma: Luma,
): Uint8Array {
  if (width % 16 !== 0 || height % 16 !== 0) throw new Error('size must be a multiple of 16');
  const sps = sequenceParameters(width / 16, height / 16);
  const pps = pictureParameters();
  const frames = Array.from({ length: seconds }, (_, frame) => {
    const nal = picture(width, height, frame, luma);
    return Buffer.concat([u32(nal.length), nal]);
  });
  return new Uint8Array(mp4(width, height, sps, pps, frames));
}

// ---------- H.264 (ITU-T H.264, 7.3) ----------

class BitWriter {
  private readonly bytes: number[] = [];
  private current = 0;
  private used = 0;

  bits(value: number, count: number): this {
    for (let i = count - 1; i >= 0; i -= 1) {
      this.current = (this.current << 1) | ((value >> i) & 1);
      this.used += 1;
      if (this.used === 8) {
        this.bytes.push(this.current);
        this.current = 0;
        this.used = 0;
      }
    }
    return this;
  }
  /** Exp-Golomb. */
  ue(value: number): this {
    const length = 32 - Math.clz32(value + 1);
    return this.bits(0, length - 1).bits(value + 1, length);
  }
  align(): this {
    while (this.used !== 0) this.bits(0, 1);
    return this;
  }
  byte(value: number): void {
    this.bytes.push(value);
  }
  /** With the RBSP stop bit and emulation prevention. */
  nal(header: number): Buffer {
    this.bits(1, 1).align();
    const out = [header];
    let zeros = 0;
    for (const byte of this.bytes) {
      if (zeros === 2 && byte <= 3) {
        out.push(3);
        zeros = 0;
      }
      out.push(byte);
      zeros = byte === 0 ? zeros + 1 : 0;
    }
    return Buffer.from(out);
  }
}

function sequenceParameters(mbWidth: number, mbHeight: number): Buffer {
  return new BitWriter()
    .bits(66, 8) // Baseline
    .bits(0xc0, 8)
    .bits(30, 8) // level 3.0
    .ue(0) // seq_parameter_set_id
    .ue(0) // log2_max_frame_num_minus4
    .ue(2) // pic_order_cnt_type: output order is decoding order
    .ue(1) // max_num_ref_frames
    .bits(0, 1)
    .ue(mbWidth - 1)
    .ue(mbHeight - 1)
    .bits(1, 1) // frame_mbs_only_flag
    .bits(1, 1) // direct_8x8_inference_flag
    .bits(0, 1) // no cropping
    .bits(0, 1) // no VUI
    .nal(0x67);
}

function pictureParameters(): Buffer {
  return new BitWriter()
    .ue(0)
    .ue(0)
    .bits(0, 1) // CAVLC
    .bits(0, 1)
    .ue(0) // one slice group
    .ue(0)
    .ue(0)
    .bits(0, 1)
    .bits(0, 2)
    .ue(0) // pic_init_qp
    .ue(0)
    .ue(0)
    .bits(0, 1)
    .bits(0, 1)
    .bits(0, 1)
    .nal(0x68);
}

function picture(width: number, height: number, frame: number, luma: Luma): Buffer {
  const out = new BitWriter()
    .ue(0) // first_mb_in_slice
    .ue(7) // I slice
    .ue(0)
    .bits(0, 4) // frame_num
    .ue(frame % 2) // idr_pic_id differs between consecutive IDR pictures
    .bits(0, 2) // dec_ref_pic_marking
    .ue(0); // slice_qp_delta
  for (let top = 0; top < height; top += 16) {
    for (let left = 0; left < width; left += 16) {
      out.ue(25).align(); // I_PCM
      for (let y = 0; y < 16; y += 1) {
        for (let x = 0; x < 16; x += 1) {
          out.byte(Math.min(235, Math.max(16, Math.round(luma(left + x, top + y, frame)))));
        }
      }
      for (let i = 0; i < 128; i += 1) out.byte(128); // grey
    }
  }
  return out.nal(0x65);
}

// ---------- MP4 (ISO/IEC 14496-12, -15) ----------

const u8 = (...values: number[]): Buffer => Buffer.from(values);
const u16 = (value: number): Buffer => u8((value >> 8) & 255, value & 255);
const u32 = (value: number): Buffer => {
  const out = Buffer.alloc(4);
  out.writeUInt32BE(value);
  return out;
};
const text = (value: string): Buffer => Buffer.from(value, 'latin1');
const box = (type: string, ...parts: Buffer[]): Buffer => {
  const body = Buffer.concat(parts);
  return Buffer.concat([u32(body.length + 8), text(type), body]);
};
const table = (...values: number[]): Buffer => Buffer.concat(values.map(u32));
const MATRIX = table(0x10000, 0, 0, 0, 0x10000, 0, 0, 0, 0x40000000);

function mp4(width: number, height: number, sps: Buffer, pps: Buffer, frames: Buffer[]): Buffer {
  const seconds = frames.length;
  const type = box('ftyp', text('isom'), u32(512), text('isomiso2avc1mp41'));
  const avcC = box(
    'avcC',
    u8(1, 66, 0xc0, 30, 0xff, 0xe1),
    u16(sps.length),
    sps,
    u8(1),
    u16(pps.length),
    pps,
  );
  const entry = box(
    'avc1',
    Buffer.alloc(6),
    u16(1),
    Buffer.alloc(16),
    u16(width),
    u16(height),
    table(0x480000, 0x480000, 0),
    u16(1),
    Buffer.alloc(32),
    u16(24),
    u16(0xffff),
    avcC,
  );
  // Timescale 1000; the chunk offset is filled in once the size of `moov` is known.
  const moov = (offset: number): Buffer =>
    box(
      'moov',
      box(
        'mvhd',
        table(0, 0, 0, 1_000, seconds * 1_000, 0x10000),
        u16(0x100),
        Buffer.alloc(10),
        MATRIX,
        Buffer.alloc(24),
        u32(2),
      ),
      box(
        'trak',
        box(
          'tkhd',
          table(3, 0, 0, 1, 0, seconds * 1_000, 0, 0, 0, 0),
          MATRIX,
          table(width << 16, height << 16),
        ),
        box(
          'mdia',
          box('mdhd', table(0, 0, 0, 1_000, seconds * 1_000), u16(0x55c4), u16(0)),
          box('hdlr', table(0, 0), text('vide'), Buffer.alloc(12), text('MuxAI demo\0')),
          box(
            'minf',
            box('vmhd', table(1, 0, 0)),
            box('dinf', box('dref', table(0, 1), box('url ', u32(1)))),
            box(
              'stbl',
              box('stsd', table(0, 1), entry),
              box('stts', table(0, 1, seconds, 1_000)),
              box('stsc', table(0, 1, 1, seconds, 1)),
              box('stsz', table(0, 0, seconds, ...frames.map((frame) => frame.length))),
              box('stco', table(0, 1, offset)),
            ),
          ),
        ),
      ),
    );
  const offset = type.length + moov(0).length + 8;
  return Buffer.concat([type, moov(offset), box('mdat', ...frames)]);
}
