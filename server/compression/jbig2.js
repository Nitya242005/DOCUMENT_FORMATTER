/**
 * JBIG2 encoder for one-bit images (ITU-T T.88): one generic region with arithmetic coding.
 * Every pixel is coded by itself, so the result is lossless. The part of JBIG2 that is known for
 * exchanging similar letters (symbol coding) is not used and not implemented here.
 */
// Probability states of the MQ coder: [size of the smaller interval, next if likely, next if unlikely, switch]
const STATES = [
  [0x5601, 1, 1, 1], [0x3401, 2, 6, 0], [0x1801, 3, 9, 0], [0x0ac1, 4, 12, 0], [0x0521, 5, 29, 0], [0x0221, 38, 33, 0],
  [0x5601, 7, 6, 1], [0x5401, 8, 14, 0], [0x4801, 9, 14, 0], [0x3801, 10, 14, 0], [0x3001, 11, 17, 0], [0x2401, 12, 18, 0], [0x1c01, 13, 20, 0], [0x1601, 29, 21, 0],
  [0x5601, 15, 14, 1], [0x5401, 16, 14, 0], [0x5101, 17, 15, 0], [0x4801, 18, 16, 0], [0x3801, 19, 17, 0], [0x3401, 20, 18, 0], [0x3001, 21, 19, 0], [0x2801, 22, 19, 0],
  [0x2401, 23, 20, 0], [0x2201, 24, 21, 0], [0x1c01, 25, 22, 0], [0x1801, 26, 23, 0], [0x1601, 27, 24, 0], [0x1401, 28, 25, 0], [0x1201, 29, 26, 0], [0x1101, 30, 27, 0],
  [0x0ac1, 31, 28, 0], [0x09c1, 32, 29, 0], [0x08a1, 33, 30, 0], [0x0521, 34, 31, 0], [0x0441, 35, 32, 0], [0x02a1, 36, 33, 0], [0x0221, 37, 34, 0], [0x0141, 38, 35, 0],
  [0x0111, 39, 36, 0], [0x0085, 40, 37, 0], [0x0049, 41, 38, 0], [0x0025, 42, 39, 0], [0x0015, 43, 40, 0], [0x0009, 44, 41, 0], [0x0005, 45, 42, 0], [0x0001, 45, 43, 0],
  [0x5601, 46, 46, 0],
];
// One table entry per (state, more likely value): state * 2 + value.
const QE = new Uint16Array(94);
const LIKELY = new Uint8Array(94);
const UNLIKELY = new Uint8Array(94);
STATES.forEach(([qe, likely, unlikely, change], s) => {
  for (const mps of [0, 1]) {
    QE[2 * s + mps] = qe;
    LIKELY[2 * s + mps] = 2 * likely + mps;
    UNLIKELY[2 * s + mps] = 2 * unlikely + (change ? 1 - mps : mps);
  }
});

class Coder {
  constructor(size) {
    this.out = Buffer.alloc(size);
    this.at = 0; // out[0] is the byte before the first one
    this.a = 0x8000;
    this.c = 0;
    this.ct = 12;
    this.states = new Uint8Array(65536);
  }

  byte() {
    if (this.at + 4 > this.out.length) this.out = Buffer.concat([this.out], this.out.length * 2);
    const { out } = this;
    if (out[this.at] !== 0xff && this.c >= 0x8000000) {
      out[this.at] += 1; // carry
      this.c &= 0x7ffffff;
    }
    const stuffed = out[this.at] === 0xff;
    this.at += 1;
    out[this.at] = this.c >>> (stuffed ? 20 : 19);
    this.c &= stuffed ? 0xfffff : 0x7ffff;
    this.ct = stuffed ? 7 : 8;
  }

  put(context, bit) {
    const { states } = this;
    const s = states[context];
    const qe = QE[s];
    this.a -= qe;
    if (bit === (s & 1)) {
      if (this.a & 0x8000) {
        this.c += qe;
        return;
      }
      if (this.a < qe) this.a = qe;
      else this.c += qe;
      states[context] = LIKELY[s];
    } else {
      if (this.a < qe) this.c += qe;
      else this.a = qe;
      states[context] = UNLIKELY[s];
    }
    do {
      this.a <<= 1;
      this.c = (this.c << 1) >>> 0;
      this.ct -= 1;
      if (this.ct === 0) this.byte();
    } while (!(this.a & 0x8000));
  }

  finish() {
    const top = this.c + this.a;
    this.c = (this.c | 0xffff) >>> 0;
    if (this.c >= top) this.c -= 0x8000;
    for (let i = 0; i < 2; i += 1) {
      this.c = (this.c << this.ct) >>> 0;
      this.byte();
    }
    if (this.out[this.at] !== 0xff) {
      this.at += 1;
      this.out[this.at] = 0xff;
    }
    this.at += 1;
    this.out[this.at] = 0xac;
    return this.out.subarray(1, this.at + 1);
  }
}

const segment = (number, type, data) => {
  const head = Buffer.alloc(11);
  head.writeUInt32BE(number, 0);
  head[4] = type;
  head[6] = 1; // page
  head.writeUInt32BE(data.length, 7);
  return Buffer.concat([head, data]);
};

/** The reverse of Coder.put, for proving that the data returns every pixel. */
class Decoder {
  constructor(data) {
    this.data = data;
    this.at = 0;
    this.states = new Uint8Array(65536);
    this.c = data[0] << 16;
    this.ct = 0;
    this.byte();
    this.c <<= 7;
    this.ct -= 7;
    this.a = 0x8000;
  }

  byte() {
    const next = this.data[this.at + 1] ?? 0xff;
    if (this.data[this.at] === 0xff) {
      if (next > 0x8f) {
        this.c += 0xff00;
        this.ct = 8;
        return;
      }
      this.at += 1;
      this.c += next << 9;
      this.ct = 7;
      return;
    }
    this.at += 1;
    this.c += next << 8;
    this.ct = 8;
  }

  get(context) {
    const { states } = this;
    const s = states[context];
    const qe = QE[s];
    let bit = s & 1;
    this.a -= qe;
    if (((this.c >>> 16) & 0xffff) < qe) {
      if (this.a < qe) states[context] = LIKELY[s];
      else {
        bit = 1 - bit;
        states[context] = UNLIKELY[s];
      }
      this.a = qe;
    } else {
      this.c = (this.c - qe * 65536) >>> 0;
      if (this.a & 0x8000) return bit;
      if (this.a < qe) {
        bit = 1 - bit;
        states[context] = UNLIKELY[s];
      } else states[context] = LIKELY[s];
    }
    do {
      if (this.ct === 0) this.byte();
      this.a <<= 1;
      this.c = (this.c << 1) >>> 0;
      this.ct -= 1;
    } while (!(this.a & 0x8000));
    return bit;
  }
}

/** `bits`: packed rows, a set bit is white (as in a PDF with DeviceGray). */
export function encodeJbig2(bits, width, height) {
  const stride = (width + 7) >> 3;
  const coder = new Coder(Math.max(1024, (stride * height) >> 3));
  // Rows with one byte per pixel, 1 = black, with room for the neighbours outside the page.
  let above2 = new Uint8Array(width + 8);
  let above1 = new Uint8Array(width + 8);
  let row = new Uint8Array(width + 8);
  let repeated = 0;
  for (let y = 0; y < height; y += 1) {
    const at = y * stride;
    for (let x = 0; x < width; x += 1) row[x + 4] = ((bits[at + (x >> 3)] >> (7 - (x & 7))) & 1) ^ 1;
    let same = 1;
    for (let x = 4; x < width + 4; x += 1) {
      if (row[x] !== above1[x]) {
        same = 0;
        break;
      }
    }
    // Typical prediction: a row equal to the one above costs a fraction of a bit.
    coder.put(0x9b25, same ^ repeated);
    repeated = same;
    if (!same) {
      let c2 = (above2[4] << 1) | above2[5];
      let c1 = (above1[4] << 2) | (above1[5] << 1) | above1[6];
      let c0 = 0;
      for (let x = 4; x < width + 4; x += 1) {
        c2 = ((c2 << 1) | above2[x + 2]) & 31;
        c1 = ((c1 << 1) | above1[x + 3]) & 127;
        const pixel = row[x];
        coder.put((c2 << 11) | (c1 << 4) | c0, pixel);
        c0 = ((c0 << 1) | pixel) & 15;
      }
    }
    [above2, above1, row] = [above1, row, above2];
  }
  const page = Buffer.alloc(19);
  page.writeUInt32BE(width, 0);
  page.writeUInt32BE(height, 4);
  const region = Buffer.alloc(26);
  region.writeUInt32BE(width, 0);
  region.writeUInt32BE(height, 4);
  region[17] = 0x08; // arithmetic coding, template 0, typical prediction
  Buffer.from([3, 0xff, 0xfd, 0xff, 2, 0xfe, 0xfe, 0xfe]).copy(region, 18);
  return Buffer.concat([segment(0, 48, page), segment(1, 38, Buffer.concat([region, coder.finish()]))]);
}

/** Read data written by encodeJbig2: packed rows, a set bit is white. */
export function decodeJbig2(data, width, height) {
  const coder = new Decoder(data.subarray(11 + 19 + 11 + 26));
  const stride = (width + 7) >> 3;
  const out = Buffer.alloc(stride * height, 255);
  let above2 = new Uint8Array(width + 8);
  let above1 = new Uint8Array(width + 8);
  let row = new Uint8Array(width + 8);
  let same = 0;
  for (let y = 0; y < height; y += 1) {
    same ^= coder.get(0x9b25);
    if (same) row.set(above1);
    else {
      let c2 = (above2[4] << 1) | above2[5];
      let c1 = (above1[4] << 2) | (above1[5] << 1) | above1[6];
      let c0 = 0;
      for (let x = 4; x < width + 4; x += 1) {
        c2 = ((c2 << 1) | above2[x + 2]) & 31;
        c1 = ((c1 << 1) | above1[x + 3]) & 127;
        const pixel = coder.get((c2 << 11) | (c1 << 4) | c0);
        row[x] = pixel;
        c0 = ((c0 << 1) | pixel) & 15;
      }
    }
    for (let x = 0; x < width; x += 1) if (row[x + 4]) out[y * stride + (x >> 3)] &= ~(128 >> (x & 7));
    [above2, above1, row] = [above1, row, above2];
  }
  return out;
}
