// A small PNG writer for the screen image: plain 8-bit RGB, no transparency channel.
//
// Why not canvas.toBlob? Browsers save canvas PNGs with a transparency (alpha) channel even
// when every pixel is opaque, and Affinity washes out a glowing screen image that has one.
// The same image saved as plain RGB (what the Python prototype wrote) shows true colors.
//
// PNG layout: signature, IHDR (size and format), IDAT (the rows, zlib-compressed), IEND.
// Each row starts with a filter byte; "Up" (2) stores each byte as its difference from the
// byte above, which compresses screenshots well.

const SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}

// "deflate" in CompressionStream is the zlib format PNG expects.
async function zlib(bytes) {
  const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream("deflate"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/**
 * Encode RGBA pixels (as from getImageData) as an RGB PNG. Transparency is dropped, so
 * pixels should already be opaque. Returns a Uint8Array of PNG bytes.
 */
export async function encodeRgbPng(width, height, rgba) {
  const stride = width * 3;
  const raw = new Uint8Array((stride + 1) * height);
  let prev = new Uint8Array(stride);
  let row = new Uint8Array(stride);
  for (let y = 0; y < height; y++) {
    for (let x = 0, s = y * width * 4; x < stride; x += 3, s += 4) {
      row[x] = rgba[s];
      row[x + 1] = rgba[s + 1];
      row[x + 2] = rgba[s + 2];
    }
    const at = y * (stride + 1);
    raw[at] = 2; // Up filter
    for (let x = 0; x < stride; x++) raw[at + 1 + x] = (row[x] - prev[x]) & 0xff;
    [prev, row] = [row, prev];
  }

  const header = new Uint8Array(13);
  const hv = new DataView(header.buffer);
  hv.setUint32(0, width);
  hv.setUint32(4, height);
  header.set([8, 2, 0, 0, 0], 8); // 8 bits, color type 2 (RGB), no interlace

  const parts = [
    new Uint8Array(SIGNATURE),
    chunk("IHDR", header),
    chunk("IDAT", await zlib(raw)),
    chunk("IEND", new Uint8Array(0)),
  ];
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}
