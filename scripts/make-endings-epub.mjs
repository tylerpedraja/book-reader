// Builds samples/endings.epub: chapters that end the ways real books do, with a forced page break,
// empty paragraphs or line breaks after the last words. None of them should leave a blank last page.
// The text is written for this test.
import fs from "node:fs"; import JSZip from "jszip";
const para = "The tide came in slowly that evening, and the keeper watched it climb the rocks one ledge at a time, counting the minutes between waves the way her father had taught her to count them.";
const body = (n) => Array(n).fill(`<p>${para}</p>`).join("\n");
const endings = {
  breakafter: `<div style="page-break-after:always"></div>`,
  breakafterlast: ``, // the last paragraph itself has break-after (below)
  breakbefore: `<div style="page-break-before:always"></div>`,
  emptyparas: `<p>&#160;</p><p>&#160;</p><p>&#160;</p><p>&#160;</p>`,
  linebreaks: `<br/><br/><br/><br/><br/><br/>`,
  spacer: `<div style="height:3em"></div><p class="end" style="margin-bottom:6em"></p>`,
};
const names = Object.keys(endings);
const z = new JSZip();
z.file("mimetype", "application/epub+zip", { compression: "STORE" });
z.file("META-INF/container.xml", `<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`);
z.file("OEBPS/content.opf", `<?xml version="1.0" encoding="utf-8"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="uid"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier id="uid">urn:uuid:endings-0001</dc:identifier><dc:title>Endings</dc:title><dc:creator>Test</dc:creator><dc:language>en</dc:language><meta property="dcterms:modified">2026-12-13T00:00:00Z</meta></metadata><manifest><item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>${names.map((n) => `<item id="${n}" href="${n}.xhtml" media-type="application/xhtml+xml"/>`).join("")}</manifest><spine>${names.map((n) => `<itemref idref="${n}"/>`).join("")}</spine></package>`);
z.file("OEBPS/nav.xhtml", `<?xml version="1.0" encoding="utf-8"?><!DOCTYPE html><html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><head><title>Contents</title></head><body><nav epub:type="toc"><ol>${names.map((n) => `<li><a href="${n}.xhtml">${n}</a></li>`).join("")}</ol></nav></body></html>`);
names.forEach((n, i) => {
  const text = body(5 + i * 2).replace(/<p>(?![\s\S]*<p>)/, n === "breakafterlast" ? `<p style="page-break-after:always">` : "<p>");
  z.file(`OEBPS/${n}.xhtml`, `<?xml version="1.0" encoding="utf-8"?><!DOCTYPE html><html xmlns="http://www.w3.org/1999/xhtml"><head><title>${n}</title></head><body><h1>${n}</h1>${text}${endings[n]}</body></html>`);
});
fs.writeFileSync("samples/endings.epub", await z.generateAsync({ type: "nodebuffer", mimeType: "application/epub+zip" }));
