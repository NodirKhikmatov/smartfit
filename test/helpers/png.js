// Task 64: a real (tiny) PNG for upload tests. colour type 6 = RGBA (a cut-out), 2 = RGB (no alpha). Every pixel the
// same colour; `alpha` sets RGBA's transparency.
import { deflateSync, crc32 } from 'node:zlib';

const chunk = (type, data) => {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 'latin1');
  data.copy(out, 8);
  out.writeUInt32BE(crc32(Buffer.concat([Buffer.from(type, 'latin1'), data])), 8 + data.length);
  return out;
};
export function png(w, h, { type = 6, alpha = 0 } = {}) {
  const px = type === 6 ? [255, 255, 255, alpha] : [255, 255, 255];
  const row = Buffer.from([0, ...Array.from({ length: w }, () => px).flat()]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = type;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(Buffer.concat(Array.from({ length: h }, () => row)))), chunk('IEND', Buffer.alloc(0))]);
}
