// ---------------------------------------------------------------------------
// Pure-TypeScript PNG encoder/decoder (Node >= 22, Workers, Browsers)
// Uses Web standard CompressionStream / DecompressionStream ('deflate') with
// stored-block fallback so zero Node-only zlib imports are required.
// ---------------------------------------------------------------------------

const PNG_SIGNATURE = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function adler32(bytes: Uint8Array): number {
  let s1 = 1;
  let s2 = 0;
  for (let i = 0; i < bytes.length; i++) {
    s1 = (s1 + bytes[i]) % 65521;
    s2 = (s2 + s1) % 65521;
  }
  return ((s2 << 16) | s1) >>> 0;
}

function readUint32BE(buf: Uint8Array, offset: number): number {
  return (
    ((buf[offset] << 24) |
      (buf[offset + 1] << 16) |
      (buf[offset + 2] << 8) |
      buf[offset + 3]) >>>
    0
  );
}

function writeUint32BE(buf: Uint8Array, offset: number, val: number): void {
  buf[offset] = (val >>> 24) & 0xff;
  buf[offset + 1] = (val >>> 16) & 0xff;
  buf[offset + 2] = (val >>> 8) & 0xff;
  buf[offset + 3] = val & 0xff;
}

function makePngChunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  writeUint32BE(out, 0, data.length);
  out[4] = type.charCodeAt(0);
  out[5] = type.charCodeAt(1);
  out[6] = type.charCodeAt(2);
  out[7] = type.charCodeAt(3);
  out.set(data, 8);
  writeUint32BE(out, 8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}

function encodeStoredZlib(raw: Uint8Array): Uint8Array {
  const blockCount = Math.max(1, Math.ceil(raw.length / 65535));
  const zlibData = new Uint8Array(2 + raw.length + blockCount * 5 + 4);
  zlibData[0] = 0x78;
  zlibData[1] = 0x01;
  let pos = 2;
  let srcOff = 0;
  for (let b = 0; b < blockCount; b++) {
    const len = Math.min(65535, raw.length - srcOff);
    const isLast = b === blockCount - 1 ? 1 : 0;
    zlibData[pos++] = isLast;
    zlibData[pos++] = len & 0xff;
    zlibData[pos++] = (len >>> 8) & 0xff;
    const nlen = ~len & 0xffff;
    zlibData[pos++] = nlen & 0xff;
    zlibData[pos++] = (nlen >>> 8) & 0xff;
    zlibData.set(raw.subarray(srcOff, srcOff + len), pos);
    pos += len;
    srcOff += len;
  }
  writeUint32BE(zlibData, pos, adler32(raw));
  return zlibData;
}

async function runWebTransformStream(
  stream: GenericTransformStream,
  input: Uint8Array,
): Promise<Uint8Array> {
  const writer = stream.writable.getWriter();
  const copy = new Uint8Array(input.byteLength);
  copy.set(input);
  const writePromise = writer.write(copy).then(() => writer.close());

  const chunks: Uint8Array[] = [];
  let total = 0;
  const reader = stream.readable.getReader();
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value instanceof Uint8Array) {
      chunks.push(value);
      total += value.byteLength;
    }
  }
  await writePromise;

  const out = new Uint8Array(total);
  let off = 0;
  for (const chunk of chunks) {
    out.set(chunk, off);
    off += chunk.byteLength;
  }
  return out;
}

async function compressZlib(raw: Uint8Array): Promise<Uint8Array> {
  if (typeof CompressionStream !== 'undefined') {
    try {
      return await runWebTransformStream(new CompressionStream('deflate'), raw);
    } catch {
      // Fall back to stored deflate blocks if runtime lacks 'deflate' CompressionStream
    }
  }
  return encodeStoredZlib(raw);
}

function decodeStoredZlibFallback(zlibData: Uint8Array): Uint8Array | null {
  if (zlibData.length < 7) return null;
  const cm = zlibData[0] & 0x0f;
  if (cm !== 8) return null;
  let pos = 2;
  if ((zlibData[1] & 0x20) !== 0) {
    pos += 4;
  }
  const blocks: Uint8Array[] = [];
  let total = 0;
  while (pos < zlibData.length - 4) {
    const header = zlibData[pos++];
    const bfinal = header & 1;
    const btype = (header >>> 1) & 3;
    if (btype !== 0 || pos + 4 > zlibData.length - 4) {
      return null;
    }
    const len = zlibData[pos] | (zlibData[pos + 1] << 8);
    pos += 4; // skip len & nlen
    if (pos + len > zlibData.length - 4) {
      return null;
    }
    const slice = zlibData.subarray(pos, pos + len);
    blocks.push(slice);
    total += slice.byteLength;
    pos += len;
    if (bfinal === 1) break;
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const b of blocks) {
    out.set(b, off);
    off += b.byteLength;
  }
  return out;
}

async function decompressZlib(zlibData: Uint8Array): Promise<Uint8Array> {
  if (typeof DecompressionStream !== 'undefined') {
    try {
      return await runWebTransformStream(new DecompressionStream('deflate'), zlibData);
    } catch {
      // Fallback below
    }
  }
  const stored = decodeStoredZlibFallback(zlibData);
  if (stored) return stored;
  throw new Error('Unable to decompress PNG IDAT stream in current runtime');
}

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

/** Encode an uncompressed top-down RGBA buffer into PNG bytes. */
export async function encodeRgbaPng(
  width: number,
  height: number,
  rgba: Uint8Array,
): Promise<Uint8Array> {
  const stride = width * 4 + 1;
  const raw = new Uint8Array(stride * height);
  for (let y = 0; y < height; y++) {
    raw[y * stride] = 0;
    raw.set(rgba.subarray(y * width * 4, (y + 1) * width * 4), y * stride + 1);
  }

  const zlibData = await compressZlib(raw);

  const ihdr = new Uint8Array(13);
  writeUint32BE(ihdr, 0, width);
  writeUint32BE(ihdr, 4, height);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const ihdrChunk = makePngChunk('IHDR', ihdr);
  const idatChunk = makePngChunk('IDAT', zlibData);
  const iendChunk = makePngChunk('IEND', new Uint8Array(0));

  const total =
    PNG_SIGNATURE.length + ihdrChunk.length + idatChunk.length + iendChunk.length;
  const png = new Uint8Array(total);
  let off = 0;
  png.set(PNG_SIGNATURE, off);
  off += PNG_SIGNATURE.length;
  png.set(ihdrChunk, off);
  off += ihdrChunk.length;
  png.set(idatChunk, off);
  off += idatChunk.length;
  png.set(iendChunk, off);
  return png;
}

/** Decode standard 8-bit non-interlaced PNG bytes (RGBA/RGB/Gray/GrayAlpha) into top-down RGBA. */
export async function decodePngToRgba(
  pngBytes: Uint8Array,
): Promise<{ readonly width: number; readonly height: number; readonly data: Uint8Array }> {
  if (pngBytes.length < 33) {
    throw new Error('Invalid PNG: buffer too short');
  }
  for (let i = 0; i < PNG_SIGNATURE.length; i++) {
    if (pngBytes[i] !== PNG_SIGNATURE[i]) {
      throw new Error('Invalid PNG signature');
    }
  }

  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  const idatChunks: Uint8Array[] = [];
  let idatTotal = 0;

  let offset = PNG_SIGNATURE.length;
  while (offset + 12 <= pngBytes.length) {
    const length = readUint32BE(pngBytes, offset);
    const type = String.fromCharCode(
      pngBytes[offset + 4],
      pngBytes[offset + 5],
      pngBytes[offset + 6],
      pngBytes[offset + 7],
    );
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > pngBytes.length) break;
    const data = pngBytes.subarray(dataStart, dataEnd);

    if (type === 'IHDR' && data.length >= 13) {
      width = readUint32BE(data, 0);
      height = readUint32BE(data, 4);
      bitDepth = data[8];
      colorType = data[9];
      interlace = data[12];
    } else if (type === 'IDAT') {
      idatChunks.push(data);
      idatTotal += data.byteLength;
    } else if (type === 'IEND') {
      break;
    }
    offset = dataEnd + 4;
  }

  if (width <= 0 || height <= 0 || bitDepth !== 8 || interlace !== 0) {
    throw new Error(
      `Unsupported PNG format (${width}x${height}, bitDepth=${bitDepth}, interlace=${interlace})`,
    );
  }

  let bpp: number;
  switch (colorType) {
    case 6:
      bpp = 4;
      break;
    case 2:
      bpp = 3;
      break;
    case 4:
      bpp = 2;
      break;
    case 0:
      bpp = 1;
      break;
    default:
      throw new Error(`Unsupported PNG colorType=${colorType}`);
  }

  const combinedIdat = new Uint8Array(idatTotal);
  let idatOff = 0;
  for (const chunk of idatChunks) {
    combinedIdat.set(chunk, idatOff);
    idatOff += chunk.byteLength;
  }

  const raw = await decompressZlib(combinedIdat);
  const rowBytes = width * bpp;
  const expected = height * (1 + rowBytes);
  if (raw.length < expected) {
    throw new Error(`Truncated PNG pixel payload: got ${raw.length}, expected ${expected}`);
  }

  const decoded = new Uint8Array(height * rowBytes);
  for (let y = 0; y < height; y++) {
    const srcRowStart = y * (1 + rowBytes);
    const filter = raw[srcRowStart];
    const dstRowStart = y * rowBytes;
    const prevRowStart = (y - 1) * rowBytes;

    for (let x = 0; x < rowBytes; x++) {
      const xVal = raw[srcRowStart + 1 + x];
      const a = x >= bpp ? decoded[dstRowStart + x - bpp] : 0;
      const b = y > 0 ? decoded[prevRowStart + x] : 0;
      const c = y > 0 && x >= bpp ? decoded[prevRowStart + x - bpp] : 0;

      let recon: number;
      switch (filter) {
        case 0:
          recon = xVal;
          break;
        case 1:
          recon = (xVal + a) & 0xff;
          break;
        case 2:
          recon = (xVal + b) & 0xff;
          break;
        case 3:
          recon = (xVal + ((a + b) >>> 1)) & 0xff;
          break;
        case 4:
          recon = (xVal + paethPredictor(a, b, c)) & 0xff;
          break;
        default:
          throw new Error(`Unsupported PNG filter type: ${filter}`);
      }
      decoded[dstRowStart + x] = recon;
    }
  }

  if (bpp === 4) {
    return { width, height, data: decoded };
  }

  const rgba = new Uint8Array(width * height * 4);
  const pixelCount = width * height;
  for (let i = 0; i < pixelCount; i++) {
    const dst = i * 4;
    if (bpp === 3) {
      const src = i * 3;
      rgba[dst] = decoded[src];
      rgba[dst + 1] = decoded[src + 1];
      rgba[dst + 2] = decoded[src + 2];
      rgba[dst + 3] = 255;
    } else if (bpp === 2) {
      const src = i * 2;
      const g = decoded[src];
      rgba[dst] = g;
      rgba[dst + 1] = g;
      rgba[dst + 2] = g;
      rgba[dst + 3] = decoded[src + 1];
    } else {
      const g = decoded[i];
      rgba[dst] = g;
      rgba[dst + 1] = g;
      rgba[dst + 2] = g;
      rgba[dst + 3] = 255;
    }
  }

  return { width, height, data: rgba };
}
