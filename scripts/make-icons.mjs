// Draws the app icon (an open book on blue) as PNGs, no image libraries needed.
import fs from "node:fs";
import zlib from "node:zlib";

const CRC = new Uint32Array(256).map((_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const crc32 = (buf) => {
  let c = 0xffffffff;
  for (const b of buf) c = CRC[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
function png(size, pixel) {
  const raw = Buffer.alloc(size * (size * 3 + 1));
  for (let y = 0; y < size; y++) {
    raw[y * (size * 3 + 1)] = 0;
    for (let x = 0; x < size; x++) {
      const [r, g, b] = pixel(x / size, y / size);
      const o = y * (size * 3 + 1) + 1 + x * 3;
      raw[o] = r; raw[o + 1] = g; raw[o + 2] = b;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; ihdr[9] = 2; // 8-bit RGB
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", zlib.deflateSync(raw, { level: 9 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

const BG = [0x2f, 0x5d, 0x8a], PAGE = [0xfb, 0xf8, 0xf3], LINE = [0xb9, 0xcf, 0xe6];
function pixel(x, y) {
  // two pages that dip slightly toward the spine
  const left = x >= 0.2 && x < 0.488, right = x > 0.512 && x <= 0.8;
  if (!left && !right) return BG;
  const fromSpine = left ? 0.488 - x : x - 0.512; // 0..0.288
  const sag = 0.035 * (1 - fromSpine / 0.288);
  const top = 0.27 + sag, bottom = 0.73;
  if (y < top || y > bottom) return BG;
  // text lines
  const inset = 0.04;
  if (fromSpine > inset && fromSpine < 0.288 - inset) {
    for (let i = 0; i < 5; i++) {
      const ly = top + 0.08 + i * 0.075;
      if (y > ly && y < ly + 0.022 && !(i === 4 && fromSpine < 0.13)) return LINE;
    }
  }
  return PAGE;
}

fs.mkdirSync("public/icons", { recursive: true });
for (const [name, size] of [["apple-touch-icon.png", 180], ["icon-192.png", 192], ["icon-512.png", 512]]) {
  fs.writeFileSync(`public/icons/${name}`, png(size, pixel));
  console.log("wrote", name);
}
