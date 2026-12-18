// Minimal, zero-dependency ZIP archive builder using CompressionStream('deflate-raw').

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(bytes) {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc = CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

const ALREADY_COMPRESSED_EXTS = new Set([
  'pdf', 'zip', 'gz', '7z', 'rar',
  'jpg', 'jpeg', 'png', 'gif', 'webp', 'mp4', 'mov', 'mp3', 'm4a',
  'docx', 'pptx', 'xlsx', 'odt', 'ods', 'odp',
]);

async function deflateRaw(bytes) {
  const cs = new CompressionStream('deflate-raw');
  const writer = cs.writable.getWriter();
  writer.write(bytes);
  writer.close();
  const buf = await new Response(cs.readable).arrayBuffer();
  return new Uint8Array(buf);
}

function dosDateTime(date = new Date()) {
  const year = Math.max(1980, date.getFullYear());
  const dosTime =
    ((date.getHours() & 0x1f) << 11) |
    ((date.getMinutes() & 0x3f) << 5) |
    ((date.getSeconds() >> 1) & 0x1f);
  const dosDate =
    (((year - 1980) & 0x7f) << 9) |
    (((date.getMonth() + 1) & 0x0f) << 5) |
    (date.getDate() & 0x1f);
  return { dosTime, dosDate };
}

export class ZipBuilder {
  constructor() {
    this.encoder = new TextEncoder();
    this.entries = [];
    this.usedPaths = new Set();
    this.totalUncompressedBytes = 0;
  }

  _uniquePath(rawPath) {
    const clean = rawPath.replace(/^\/+/, '').replace(/\/+/g, '/');
    if (!this.usedPaths.has(clean)) {
      this.usedPaths.add(clean);
      return clean;
    }
    const dot = clean.lastIndexOf('.');
    const slash = clean.lastIndexOf('/');
    const hasExt = dot > slash;
    const base = hasExt ? clean.slice(0, dot) : clean;
    const ext = hasExt ? clean.slice(dot) : '';
    let n = 2;
    while (this.usedPaths.has(`${base} (${n})${ext}`)) {
      n++;
    }
    const candidate = `${base} (${n})${ext}`;
    this.usedPaths.add(candidate);
    return candidate;
  }

  async addFile(path, data) {
    const safePath = this._uniquePath(path);
    const nameBytes = this.encoder.encode(safePath);

    let rawBytes;
    if (typeof data === 'string') {
      rawBytes = this.encoder.encode(data);
    } else if (data instanceof Uint8Array) {
      rawBytes = data;
    } else if (data instanceof ArrayBuffer) {
      rawBytes = new Uint8Array(data);
    } else {
      rawBytes = new Uint8Array(0);
    }

    this.totalUncompressedBytes += rawBytes.length;
    const crc = crc32(rawBytes);

    const ext = safePath.split('.').pop()?.toLowerCase() || '';
    const shouldCompress =
      typeof CompressionStream !== 'undefined' &&
      rawBytes.length > 64 &&
      !ALREADY_COMPRESSED_EXTS.has(ext);

    let method = 0; // STORE
    let payload = rawBytes;
    if (shouldCompress) {
      try {
        const deflated = await deflateRaw(rawBytes);
        if (deflated.length < rawBytes.length) {
          method = 8; // DEFLATE
          payload = deflated;
        }
      } catch {
        method = 0;
        payload = rawBytes;
      }
    }

    this.entries.push({
      safePath,
      nameBytes,
      crc,
      method,
      uncompressedSize: rawBytes.length,
      compressedSize: payload.length,
      payload,
      ...dosDateTime(),
    });
    return safePath;
  }

  buildBlob() {
    const localParts = [];
    const centralParts = [];
    let offset = 0;

    for (const entry of this.entries) {
      const {
        nameBytes,
        crc,
        method,
        uncompressedSize,
        compressedSize,
        payload,
        dosTime,
        dosDate,
      } = entry;

      // Local File Header (30 bytes + filename)
      const localHeader = new Uint8Array(30 + nameBytes.length);
      const lv = new DataView(localHeader.buffer);
      lv.setUint32(0, 0x04034b50, true); // signature
      lv.setUint16(4, 20, true); // version needed
      lv.setUint16(6, 0x0800, true); // UTF-8 flag
      lv.setUint16(8, method, true);
      lv.setUint16(10, dosTime, true);
      lv.setUint16(12, dosDate, true);
      lv.setUint32(14, crc, true);
      lv.setUint32(18, compressedSize, true);
      lv.setUint32(22, uncompressedSize, true);
      lv.setUint16(26, nameBytes.length, true);
      lv.setUint16(28, 0, true); // extra len
      localHeader.set(nameBytes, 30);

      localParts.push(localHeader, payload);

      // Central Directory Header (46 bytes + filename)
      const centralHeader = new Uint8Array(46 + nameBytes.length);
      const cv = new DataView(centralHeader.buffer);
      cv.setUint32(0, 0x02014b50, true); // signature
      cv.setUint16(4, 20, true); // version made by
      cv.setUint16(6, 20, true); // version needed
      cv.setUint16(8, 0x0800, true); // UTF-8 flag
      cv.setUint16(10, method, true);
      cv.setUint16(12, dosTime, true);
      cv.setUint16(14, dosDate, true);
      cv.setUint32(16, crc, true);
      cv.setUint32(20, compressedSize, true);
      cv.setUint32(24, uncompressedSize, true);
      cv.setUint16(28, nameBytes.length, true);
      cv.setUint16(30, 0, true); // extra len
      cv.setUint16(32, 0, true); // comment len
      cv.setUint16(34, 0, true); // disk number
      cv.setUint16(36, 0, true); // internal attrs
      cv.setUint32(38, 0, true); // external attrs
      cv.setUint32(42, offset, true); // local header offset
      centralHeader.set(nameBytes, 46);

      centralParts.push(centralHeader);
      offset += localHeader.length + payload.length;
    }

    const centralSize = centralParts.reduce((sum, p) => sum + p.length, 0);

    // End of Central Directory (22 bytes)
    const eocd = new Uint8Array(22);
    const ev = new DataView(eocd.buffer);
    ev.setUint32(0, 0x06054b50, true);
    ev.setUint16(4, 0, true);
    ev.setUint16(6, 0, true);
    ev.setUint16(8, this.entries.length, true);
    ev.setUint16(10, this.entries.length, true);
    ev.setUint32(12, centralSize, true);
    ev.setUint32(16, offset, true);
    ev.setUint16(20, 0, true);

    return new Blob([...localParts, ...centralParts, eocd], {
      type: 'application/zip',
    });
  }
}
