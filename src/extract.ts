/** Fetches a public page without credentials and reduces it to a small allowlist of HTML. */
import { Readability } from "@mozilla/readability";
import { parseHTML } from "linkedom";
import DefuddleClass from "defuddle";

const MAX_PAGE_BYTES = 3_000_000;
export class ExtractError extends Error { constructor(public code: string, message: string) { super(message); } }
const fail = (code: string, message: string): never => { throw new ExtractError(code, message); };

export function publicUrl(raw: string, base?: URL): URL {
  let url: URL;
  try { url = new URL(raw, base); } catch { return fail("invalid_url", "The link is not a valid address."); }
  const host = url.hostname.replace(/\.$/, "");
  // Names only: IP literals, single-label and internal names are refused on every redirect hop.
  if (!/^https?:$/.test(url.protocol) || url.port || url.username || url.password || !host.includes(".")
    || /^[\d.]+$/.test(host) || host.startsWith("[") || /(^|\.)(localhost|local|internal|lan|home|arpa)$/.test(host))
    fail("unsafe_url", "This address cannot be fetched.");
  return url;
}

async function download(start: string): Promise<{ html: string; url: URL }> {
  let url = publicUrl(start);
  const signal = AbortSignal.timeout(12_000);
  for (let hop = 0; hop < 5; hop++) {
    const res = await fetch(url, { redirect: "manual", signal, headers: { Accept: "text/html", "User-Agent": "OfforodoSpace-Reader" } });
    const next = res.headers.get("Location");
    const stop = async (code: string, message: string) => { await res.body?.cancel(); return fail(code, message); };
    if (res.status >= 300 && res.status < 400 && next) {
      await res.body?.cancel();
      url = publicUrl(next, url);
      if (/\/(log-?in|sign-?in|auth)(\/|$)/i.test(url.pathname)) fail("login_required", "This page asks you to sign in.");
      continue;
    }
    if (res.status === 401) return stop("login_required", "This page asks you to sign in.");
    if (res.status === 402) return stop("paywalled", "This page is behind a paywall.");
    if ([403, 429, 451].includes(res.status)) return stop("blocked", "The site does not allow this page to be fetched.");
    if (!res.ok) return stop("http_error", `The site answered ${res.status}.`);
    const type = res.headers.get("Content-Type") ?? "";
    if (!/text\/html|application\/xhtml/i.test(type)) return stop("unsupported_type", "This link is not a web page.");
    if (Number(res.headers.get("Content-Length") ?? 0) > MAX_PAGE_BYTES) return stop("content_too_large", "The page is too large.");
    const reader = res.body!.getReader();
    let decoder: TextDecoder;
    try { decoder = new TextDecoder(type.match(/charset=["']?([\w-]+)/i)?.[1] ?? "utf-8"); } catch { decoder = new TextDecoder(); }
    let html = "", size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if ((size += value.length) > MAX_PAGE_BYTES) { await reader.cancel(); fail("content_too_large", "The page is too large."); }
      html += decoder.decode(value, { stream: true });
    }
    return { html: html + decoder.decode(), url };
  }
  return fail("too_many_redirects", "The link redirects too many times.");
}

const KEEP = new Set("p h2 h3 h4 h5 h6 ul ol li blockquote pre code em strong b i a img figure figcaption br hr sup sub table thead tbody tr th td".split(" "));
const DROP = new Set("script style noscript iframe object embed form input button select textarea svg canvas template nav aside footer".split(" "));
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

function clean(node: any, base: URL, depth = 0): string {
  if (node.nodeType === 3) return esc(node.textContent ?? "");
  if (node.nodeType !== 1 || depth > 60) return "";
  let tag = String(node.localName);
  if (DROP.has(tag)) return "";
  if (tag === "h1") tag = "h2";
  const inner = () => [...node.childNodes].map((c) => clean(c, base, depth + 1)).join("");
  if (!KEEP.has(tag)) return inner();
  const link = (value: string | null) => {
    try { const u = new URL(value ?? "", base); return value && /^https?:$/.test(u.protocol) ? u.href : null; } catch { return null; }
  };
  if (tag === "img") {
    const src = link(node.getAttribute("data-src") || node.getAttribute("src"));
    if (!src?.startsWith("https:") || node.getAttribute("width") === "1") return "";
    return `<img src="${esc(src)}" alt="${esc(node.getAttribute("alt") ?? "")}">`;
  }
  if (tag === "br" || tag === "hr") return `<${tag}>`;
  const href = tag === "a" ? link(node.getAttribute("href")) : null;
  const body = inner();
  if (!body.trim() && tag !== "td" && tag !== "th") return "";
  return `<${tag}${href ? ` href="${esc(href)}"` : ""}>${body}</${tag}>`;
}

export async function extractArticle(source: string) {
  const { html, url } = await download(source);
  if (/"isAccessibleForFree"\s*:\s*"?false/i.test(html)) fail("paywalled", "This page is behind a paywall.");
  const { document } = parseHTML(html);
  if (document.querySelector('input[type="password"]') && !document.querySelector("article")) fail("login_required", "This page asks you to sign in.");
  const language = document.documentElement?.getAttribute("lang") ?? "";
  let parsed;
  try { parsed = new Readability(document as any, { maxElemsToParse: 25_000, serializer: (el: any) => el }).parse(); }
  catch { return fail("extraction_failed", "The page could not be read."); }
  const content = parsed?.content ? clean(parsed.content, url) : "";
  const words = (parsed?.textContent ?? "").trim().split(/\s+/).filter(Boolean).length;
  if (!content || words < 50) fail("no_content", "No readable article was found. The page may need JavaScript or a sign-in.");
  return { content, format: "html", title: parsed!.title, author: parsed!.byline, site_name: parsed!.siteName,
    excerpt: parsed!.excerpt, language: parsed!.lang || language, word_count: words };
}


/** Extract from the live DOM supplied by the browser, preserving logged-in page content. */
export async function extractArticleFromHtml(rawHtml: string, source: string) {
  const url = publicUrl(source);
  if (typeof rawHtml !== "string" || !rawHtml.trim()) fail("no_content", "The browser did not provide page content.");
  if (new TextEncoder().encode(rawHtml).length > 5_000_000) fail("content_too_large", "The page is too large to clip.");
  const { document } = parseHTML(rawHtml);
  const doc = document as any;
  if (!doc.styleSheets) doc.styleSheets = [];
  if (doc.defaultView && !doc.defaultView.getComputedStyle) doc.defaultView.getComputedStyle = () => ({ display: "" });
  // linkedom allows URL assignment; Defuddle uses it to resolve relative links and images.
  doc.URL = url.href;
  let parsed: any;
  try { parsed = new DefuddleClass(doc, { url: url.href, useAsync: false }).parse(); }
  catch { return fail("extraction_failed", "Defuddle could not extract this page."); }
  const sourceContent = typeof parsed?.content === "string" ? parsed.content.trim() : "";
  if (!sourceContent) fail("no_content", "Defuddle did not find readable article content.");
  const wrapped = parseHTML(`<!doctype html><html><body>${sourceContent}</body></html>`);
  const content = clean(wrapped.document.body, url);
  const plain = content.replace(/<[^>]*>/g, " ").replace(/&(?:nbsp|amp|lt|gt|quot|#39);/g, " ").replace(/\s+/g, " ").trim();
  const wordCount = Number.isInteger(parsed.wordCount) ? parsed.wordCount : plain.split(" ").filter(Boolean).length;
  if (!content || wordCount < 30) fail("no_content", "Defuddle did not find enough readable article content. The page may be a sign-in or paywall screen.");
  return {
    content, format: "html",
    title: typeof parsed.title === "string" ? parsed.title : "",
    author: typeof parsed.author === "string" ? parsed.author : "",
    site_name: typeof parsed.site === "string" ? parsed.site : url.hostname,
    excerpt: typeof parsed.description === "string" ? parsed.description : "",
    language: typeof parsed.language === "string" ? parsed.language : "",
    word_count: wordCount,
    cover_url: typeof parsed.image === "string" && /^https:\/\//i.test(parsed.image) ? parsed.image : null,
  };
}
