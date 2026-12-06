/**
 * Book pages are shown with scripts allowed, because iPhone Safari won't deliver taps,
 * swipes or text selection to the reader otherwise. So the book's own scripting is
 * removed here before a page is shown, and a Content-Security-Policy blocks any that's
 * missed: a hostile EPUB must never reach the API key or the library.
 */
const DROP = "script,iframe,frame,frameset,object,embed,applet,portal,noscript,base[href^='javascript' i]";
const URL_ATTRS = ["href", "src", "xlink:href", "action", "formaction", "data", "poster", "background"];

export function sanitizeBookDoc(doc: Document) {
  doc.querySelectorAll(DROP).forEach((n) => n.remove());
  doc.querySelectorAll("meta[http-equiv]").forEach((m) => {
    if (/refresh|set-cookie/i.test(m.getAttribute("http-equiv") ?? "")) m.remove();
  });
  // SVG animations can rewrite links into javascript: URLs
  doc.querySelectorAll("animate,set,animateTransform,animateMotion").forEach((n) => {
    if (/href/i.test(n.getAttribute("attributeName") ?? "")) n.remove();
  });
  doc.querySelectorAll("*").forEach((el) => {
    for (const a of Array.from(el.attributes)) {
      const name = a.name.toLowerCase();
      if (name.startsWith("on")) el.removeAttribute(a.name);
      else if (URL_ATTRS.includes(name) && /^\s*(javascript|vbscript|data:text\/html)/i.test(a.value)) el.removeAttribute(a.name);
    }
  });

  const head = doc.querySelector("head") ?? doc.documentElement;
  const csp = doc.createElementNS(doc.documentElement.namespaceURI, "meta");
  csp.setAttribute("http-equiv", "Content-Security-Policy");
  csp.setAttribute("content", "script-src 'none'; object-src 'none'; frame-src 'none'; form-action 'none'");
  head.insertBefore(csp, head.firstChild);
}
