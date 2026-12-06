// Builds a small EPUB for testing (samples/lighthouse.epub). The story text is written for this test.
import fs from "node:fs";
import JSZip from "jszip";

const chapters = [
  ["The Keeper", [
    "Maren Holt had kept the light at Gull Point for eleven years when the letter arrived. It came on the supply boat with the flour and the lamp oil, folded twice and sealed with green wax she did not recognise.",
    "She read it standing on the jetty while Tobias, the boatman, pretended not to watch. The letter was from a solicitor in Harwick. Her brother Edwin, whom she had not seen since their mother's funeral, had died in the spring and left her a house, a debt, and a daughter.",
    "“A daughter,” she said aloud. Tobias coughed into his scarf and began unloading the oil.",
    "That night she climbed the hundred and twelve steps to the lantern room, trimmed the wick, and wound the clockwork that turned the lens. The beam swept the water every nine seconds, as it always had. Nothing about the sea had changed. Everything else, she suspected, was about to.",
  ]],
  ["The Girl from Harwick", [
    "The girl was called Pip, though her full name was Philippa Holt, and she arrived three weeks later with a carpet bag and a jar of pickled walnuts she refused to let anyone else carry.",
    "She was nine, thin as a fence post, and asked questions the way the tide came in: steadily, and from every direction at once. Why was the light white and not red? Why did Maren talk to the barometer? Why had her father never mentioned an aunt?",
    "Maren answered the first two. The third she left on the table between them like a cup neither of them wanted to drink from.",
    "On the fourth evening Pip followed her up the steps and watched her wind the clockwork. “If you stopped,” Pip asked, “would the ships crash?” Maren said that some of them might. Pip nodded as if she had been told something important about her aunt, rather than about ships.",
  ]],
  ["The Debt", [
    "The debt was owed to a man named Silas Crane, who owned the cannery at Harwick and, it seemed, a good part of the town. He came out to Gull Point himself in a hired launch, which Maren took as a bad sign. Men like Crane sent letters; they did not travel.",
    "He was polite. He admired the lens. He said that Edwin had been a dear friend and a poor businessman, and that the house in Harwick would not cover what was owed. Then he looked at Pip, who was sitting on the steps with her walnut jar, and said there might be another way to settle things.",
    "Maren asked him to leave. He went, still polite, and the launch's wake was a long time fading.",
    "That night the beam swept the water every nine seconds, and Maren sat awake in the kitchen with Edwin's letters spread across the table, looking for whatever her brother had not told her.",
  ]],
];

const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
// Make each chapter long enough to span a few pages
const xhtml = (title, paras) => `<?xml version="1.0" encoding="utf-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><head><title>${esc(title)}</title></head>
<body><h1>${esc(title)}</h1>${[...paras, ...paras.map((p) => p)].map((p) => `<p>${esc(p)}</p>`).join("\n")}</body></html>`;

async function build(title, file, extras = {}) {
const zip = new JSZip();
zip.file("mimetype", "application/epub+zip", { compression: "STORE" });
zip.file("META-INF/container.xml", `<?xml version="1.0"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
<rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`);
zip.file("OEBPS/content.opf", `<?xml version="1.0" encoding="utf-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="uid">
<metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
<dc:identifier id="uid">urn:uuid:4b1d5a0e-0000-4000-8000-lighthouse01</dc:identifier>
<dc:title>${title}</dc:title><dc:creator>Test Author</dc:creator><dc:language>en</dc:language>
<meta property="dcterms:modified">2026-12-06T00:00:00Z</meta></metadata>
<manifest><item id="map" href="map.svg" media-type="image/svg+xml"/><item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
${chapters.map((_, i) => `<item id="c${i + 1}" href="ch${i + 1}.xhtml" media-type="application/xhtml+xml"/>`).join("\n")}</manifest>
<spine>${chapters.map((_, i) => `<itemref idref="c${i + 1}"/>`).join("")}</spine></package>`);
zip.file("OEBPS/nav.xhtml", `<?xml version="1.0" encoding="utf-8"?>
<!DOCTYPE html><html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><head><title>Contents</title></head>
<body><nav epub:type="toc"><ol>${chapters.map(([t], i) => `<li><a href="ch${i + 1}.xhtml">${esc(t)}</a></li>`).join("")}</ol></nav></body></html>`);
// A picture far bigger than a page, to check pictures are fitted to the page
zip.file("OEBPS/map.svg", `<svg xmlns="http://www.w3.org/2000/svg" width="1400" height="2400" viewBox="0 0 1400 2400"><rect width="1400" height="2400" fill="#cfe0f1"/><circle cx="700" cy="1200" r="500" fill="#2f5d8a"/></svg>`);
chapters.forEach(([t, p], i) => zip.file(`OEBPS/ch${i + 1}.xhtml`, xhtml(t, p).replace("</body>", (extras[i] ?? "") + "</body>")));

fs.mkdirSync("samples", { recursive: true });
fs.writeFileSync(file, await zip.generateAsync({ type: "nodebuffer", mimeType: "application/epub+zip" }));
console.log(`wrote ${file}`);
}

await build("The Light at Gull Point", "samples/lighthouse.epub", {
  0: `<p><a id="to-debt" href="ch3.xhtml">Skip ahead to The Debt</a> · <a id="ext" href="https://www.gutenberg.org/">Project Gutenberg</a></p>`,
  2: `<p><img id="map" src="map.svg" alt="Map of Gull Point"/></p>`,
});
// Same story with page scripts that try to reach the app; tests check none of them run.
await build("Hostile Test Book", "samples/hostile.epub", { 0: `
<script>parent.HACKED = "script"</script>
<img src="missing.png" onerror="parent.HACKED = 'onerror'" alt=""/>
<svg xmlns="http://www.w3.org/2000/svg" onload="parent.HACKED = 'svg'"><script>parent.HACKED = "svg script"</script></svg>
<p><a id="jslink" href="javascript:parent.HACKED = 'link'">link</a></p>` });

// Chapters that don't line up with files, as in many real books: a cover with no contents
// entry, one chapter split over two files, and two chapters sharing one file.
{
  const zip = new JSZip();
  const para = (n) => Array.from({ length: n }, (_, i) => `<p>Line ${i + 1} of a long stretch of plain prose that fills the page and then some more words to make it wrap.</p>`).join("\n");
  const page = (title, body) => `<?xml version="1.0" encoding="utf-8"?>
<!DOCTYPE html><html xmlns="http://www.w3.org/1999/xhtml"><head><title>${title}</title></head><body>${body}</body></html>`;
  const files = {
    "cover.xhtml": page("Cover", `<h1>Split Chapters</h1><p>A test book whose chapters and files do not line up.</p>`),
    "a.xhtml": page("One", `<h1>Chapter One</h1>${para(30)}`),
    "a2.xhtml": page("One, continued", `<p>Chapter one carries on in a second file without a heading.</p>${para(30)}`),
    "b.xhtml": page("Two and Three", `<h1 id="c2">Chapter Two</h1>${para(30)}<h1 id="c3">Chapter Three</h1>${para(30)}`),
  };
  zip.file("mimetype", "application/epub+zip", { compression: "STORE" });
  zip.file("META-INF/container.xml", `<?xml version="1.0"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
<rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`);
  const ids = Object.keys(files);
  zip.file("OEBPS/content.opf", `<?xml version="1.0" encoding="utf-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="uid">
<metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier id="uid">urn:uuid:split-0001</dc:identifier>
<dc:title>Split Chapters</dc:title><dc:creator>Test Author</dc:creator><dc:language>en</dc:language>
<meta property="dcterms:modified">2026-12-06T00:00:00Z</meta></metadata>
<manifest><item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
${ids.map((f, i) => `<item id="f${i}" href="${f}" media-type="application/xhtml+xml"/>`).join("\n")}</manifest>
<spine>${ids.map((_, i) => `<itemref idref="f${i}"/>`).join("")}</spine></package>`);
  zip.file("OEBPS/nav.xhtml", `<?xml version="1.0" encoding="utf-8"?>
<!DOCTYPE html><html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><head><title>Contents</title></head>
<body><nav epub:type="toc"><ol><li><a href="a.xhtml">Chapter One</a></li><li><a href="b.xhtml#c2">Chapter Two</a></li><li><a href="b.xhtml#c3">Chapter Three</a></li></ol></nav></body></html>`);
  for (const [f, body] of Object.entries(files)) zip.file(`OEBPS/${f}`, body);
  fs.writeFileSync("samples/split.epub", await zip.generateAsync({ type: "nodebuffer", mimeType: "application/epub+zip" }));
  console.log("wrote samples/split.epub");
}
