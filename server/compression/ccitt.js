/**
 * CCITT Group 4 (T.6) encoder for one-bit images: the lossless fax coding that
 * PDF scanners use for black-and-white pages. A set bit is white, a clear bit black,
 * which is what a PDF reader gets back with /K -1 and the default /BlackIs1 false.
 */
const codes = (text) => text.split(',').map((s) => [parseInt(s, 2), s.length]);
const WHITE = codes('00110101,000111,0111,1000,1011,1100,1110,1111,10011,10100,00111,01000,001000,000011,110100,110101,101010,101011,0100111,0001100,0001000,0010111,0000011,0000100,0101000,0101011,0010011,0100100,0011000,00000010,00000011,00011010,00011011,00010010,00010011,00010100,00010101,00010110,00010111,00101000,00101001,00101010,00101011,00101100,00101101,00000100,00000101,00001010,00001011,01010010,01010011,01010100,01010101,00100100,00100101,01011000,01011001,01011010,01011011,01001010,01001011,00110010,00110011,00110100');
const BLACK = codes('0000110111,010,11,10,011,0011,0010,00011,000101,000100,0000100,0000101,0000111,00000100,00000111,000011000,0000010111,0000011000,0000001000,00001100111,00001101000,00001101100,00000110111,00000101000,00000010111,00000011000,000011001010,000011001011,000011001100,000011001101,000001101000,000001101001,000001101010,000001101011,000011010010,000011010011,000011010100,000011010101,000011010110,000011010111,000001101100,000001101101,000011011010,000011011011,000001010100,000001010101,000001010110,000001010111,000001100100,000001100101,000001010010,000001010011,000000100100,000000110111,000000111000,000000100111,000000101000,000001011000,000001011001,000000101011,000000101100,000001011010,000001100110,000001100111');
const EXTENDED = '00000001000,00000001100,00000001101,000000010010,000000010011,000000010100,000000010101,000000010110,000000010111,000000011100,000000011101,000000011110,000000011111';
// Make-up codes for 64, 128, … 2560.
const WHITE_LONG = codes(`11011,10010,010111,0110111,00110110,00110111,01100100,01100101,01101000,01100111,011001100,011001101,011010010,011010011,011010100,011010101,011010110,011010111,011011000,011011001,011011010,011011011,010011000,010011001,010011010,011000,010011011,${EXTENDED}`);
const BLACK_LONG = codes(`0000001111,000011001000,000011001001,000001011011,000000110011,000000110100,000000110101,0000001101100,0000001101101,0000001001010,0000001001011,0000001001100,0000001001101,0000001110010,0000001110011,0000001110100,0000001110101,0000001110110,0000001110111,0000001010010,0000001010011,0000001010100,0000001010101,0000001011010,0000001011011,0000001100100,0000001100101,${EXTENDED}`);
const VERTICAL = codes('0000010,000010,010,1,011,000011,0000011'); // -3 … +3
const PASS = [1, 4];
const HORIZONTAL = [1, 3];

/** `bits`: packed rows (most significant bit first, rows padded to whole bytes). */
export function encodeG4(bits, width, height) {
  const stride = (width + 7) >> 3;
  let out = Buffer.allocUnsafe(Math.max(4096, stride * 64));
  let length = 0;
  let acc = 0;
  let filled = 0;
  const put = ([code, size]) => {
    acc = (acc << size) | code; // at most 7 + 13 bits
    filled += size;
    while (filled >= 8) {
      filled -= 8;
      out[length] = (acc >> filled) & 255;
      length += 1;
    }
    acc &= (1 << filled) - 1;
  };
  const run = (n, black) => {
    let left = n;
    while (left >= 2624) {
      put((black ? BLACK_LONG : WHITE_LONG)[39]);
      left -= 2560;
    }
    if (left >= 64) {
      put((black ? BLACK_LONG : WHITE_LONG)[(left >> 6) - 1]);
      left &= 63;
    }
    put((black ? BLACK : WHITE)[left]);
  };
  /** Positions where the colour changes, starting from white, followed by `width` several times. */
  const changes = (y, into) => {
    let n = 0;
    let colour = 255;
    for (let i = 0, at = y * stride; i < stride; i += 1) {
      const byte = bits[at + i];
      if (byte === colour) continue;
      for (let b = 0; b < 8; b += 1) {
        const x = i * 8 + b;
        if (x >= width) break;
        if (((byte >> (7 - b)) & 1) !== (colour & 1)) {
          into[n] = x;
          n += 1;
          colour ^= 255;
        }
      }
    }
    into[n] = into[n + 1] = into[n + 2] = into[n + 3] = width;
  };

  let reference = new Int32Array(width + 5).fill(width);
  let current = new Int32Array(width + 5);
  for (let y = 0; y < height; y += 1) {
    if (out.length - length < width + 64) out = Buffer.concat([out.subarray(0, length)], out.length * 2 + 2 * width);
    changes(y, current);
    let a0 = -1;
    let black = 0;
    let i = 0; // next change of the current line
    let j = 0; // next change of the reference line
    while (a0 < width) {
      // b1: first change right of a0 on the reference line, to the opposite of the current colour.
      while (j > 0 && reference[j - 1] > a0) j -= 1;
      while (reference[j] < width && (reference[j] <= a0 || (j & 1) !== black)) j += 1;
      const b1 = reference[j];
      const b2 = b1 < width ? reference[j + 1] : width;
      const a1 = current[i];
      if (b2 < a1) {
        put(PASS);
        a0 = b2;
        continue;
      }
      const d = a1 - b1;
      if (d >= -3 && d <= 3) {
        put(VERTICAL[d + 3]);
        a0 = a1;
        black ^= 1;
        i += a1 < width ? 1 : 0;
      } else {
        const a2 = a1 < width ? current[i + 1] : width;
        put(HORIZONTAL);
        run(a1 - Math.max(0, a0), black);
        run(a2 - a1, black ^ 1);
        a0 = a2;
        i += 2;
      }
    }
    [reference, current] = [current, reference];
  }
  put([1, 12]);
  put([1, 12]);
  if (filled) put([0, 8 - filled]);
  return Buffer.from(out.subarray(0, length));
}
