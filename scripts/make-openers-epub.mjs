// Builds samples/openers.epub: chapters that open with a picture, in the ways books commonly do it
// (a box of fixed height, a float, an SVG wrapper...). The text is written for this test.
import fs from "node:fs"; import zlib from "node:zlib"; import JSZip from "jszip";
function png(w, h) { // a plain PNG: grey with a dark box (stand-in robot)
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) { raw[y * (w * 3 + 1)] = 0; for (let x = 0; x < w; x++) { const i = y * (w * 3 + 1) + 1 + x * 3; const dark = x > w * .25 && x < w * .75 && y > h * .2 && y < h * .8; raw[i] = raw[i + 1] = raw[i + 2] = dark ? 60 : 200; } }
  const crc = (b) => { let c, t = []; for (let n = 0; n < 256; n++) { c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } let r = 0xffffffff; for (const x of b) r = t[(r ^ x) & 255] ^ (r >>> 8); return (r ^ 0xffffffff) >>> 0; };
  const chunk = (type, data) => { const l = Buffer.alloc(4); l.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type), data]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([l, td, c]); };
  const ih = Buffer.alloc(13); ih.writeUInt32BE(w, 0); ih.writeUInt32BE(h, 4); ih[8] = 8; ih[9] = 2;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ih), chunk("IDAT", zlib.deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}
const para = "The machine learns from examples. Each example nudges its numbers a little, and over many thousands of them the nudges add up to something that looks a great deal like understanding, though it is only arithmetic done patiently and at scale.";
const body = Array(14).fill(`<p>${para}</p>`).join("\n");
const openers = {
  plain: `<div class="op"><img src="robot.png" alt="robot"/></div>`,
  sized: `<p class="op"><img src="robot.png" alt="robot" width="800" height="1000"/></p>`,
  boxed: `<div class="op" style="height:12em"><img src="robot.png" alt="robot" style="height:12em"/></div>`,
  floated: `<img src="robot.png" alt="robot" style="float:right;width:45%"/>`,
  svgwrap: `<div class="op"><svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" version="1.1" width="100%" height="100%" viewBox="0 0 800 1000" preserveAspectRatio="xMidYMid meet"><image width="800" height="1000" xlink:href="robot.png"/></svg></div>`,
  percent: `<div class="op" style="text-align:center"><img src="robot.png" alt="robot" style="width:70%"/></div>`,
};
const names = Object.keys(openers);
const z = new JSZip();
z.file("mimetype", "application/epub+zip", { compression: "STORE" });
z.file("META-INF/container.xml", `<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`);
z.file("OEBPS/robot.png", png(800, 1000));
z.file("OEBPS/content.opf", `<?xml version="1.0" encoding="utf-8"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="uid"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier id="uid">urn:uuid:openers-0001</dc:identifier><dc:title>Openers</dc:title><dc:creator>Test</dc:creator><dc:language>en</dc:language><meta property="dcterms:modified">2026-12-12T00:00:00Z</meta></metadata><manifest><item id="robot" href="robot.png" media-type="image/png"/><item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>${names.map((n) => `<item id="${n}" href="${n}.xhtml" media-type="application/xhtml+xml" ${n === "svgwrap" ? 'properties="svg"' : ""}/>`).join("")}</manifest><spine>${names.map((n) => `<itemref idref="${n}"/>`).join("")}</spine></package>`);
z.file("OEBPS/nav.xhtml", `<?xml version="1.0" encoding="utf-8"?><!DOCTYPE html><html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><head><title>Contents</title></head><body><nav epub:type="toc"><ol>${names.map((n) => `<li><a href="${n}.xhtml">${n}</a></li>`).join("")}</ol></nav></body></html>`);
for (const n of names) z.file(`OEBPS/${n}.xhtml`, `<?xml version="1.0" encoding="utf-8"?><!DOCTYPE html><html xmlns="http://www.w3.org/1999/xhtml"><head><title>${n}</title></head><body>${openers[n]}<h1>${n}</h1>${body}</body></html>`);
fs.writeFileSync("samples/openers.epub", await z.generateAsync({ type: "nodebuffer", mimeType: "application/epub+zip" }));
console.log("wrote samples/openers.epub");
