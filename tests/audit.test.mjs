// Tests du moteur d'audit : node --test tests/
// Ils lisent du HTML fabriqué, sans réseau, et verrouillent les correctifs
// constatés sur de vrais sites (faux liens, faux numéros, faux titres…).
import { test } from "node:test";
import assert from "node:assert/strict";
import { analyzePage, readCapped } from "../netlify/functions/audit.mjs";

const URL_HTTPS = "https://exemple.ca/services/";
const page = (body, head = "<title>Services de toiture à Laval | Exemple</title>") =>
  `<!doctype html><html lang="fr-CA"><head>${head}</head><body>${body}</body></html>`;

test("le titre SEO vient du <head>, jamais d'une icône SVG", () => {
  const html = `<!doctype html><html><head><meta charset="utf-8"></head><body><svg><title>Facebook</title></svg><h1>Accueil</h1></body></html>`;
  assert.equal(analyzePage(URL_HTTPS, html, URL_HTTPS).title, null);
  const withSvgInHead = `<html><head><svg><title>Menu</title></svg><title>Vrai titre</title></head><body></body></html>`;
  assert.equal(analyzePage(URL_HTTPS, withSvgInHead, URL_HTTPS).title, "Vrai titre");
});

test("titre sur plusieurs lignes : longueur affichée sans les espaces de mise en page", () => {
  const p = analyzePage(URL_HTTPS, page("", "<title>\n   Toiture   Laval\n</title>"), URL_HTTPS);
  assert.equal(p.title, "Toiture Laval");
  assert.equal(p.titleLen, 13);
});

test("contenu mixte : scripts, styles et formulaires bloqués ; images signalées ; liens <a> ignorés", () => {
  const html = page(`
    <img src="http://exemple.ca/photo.jpg" alt="Photo">
    <img srcset="https://exemple.ca/a.jpg 1x, http://exemple.ca/b.jpg 2x" alt="B">
    <iframe src="http://carte.exemple.net/embed" title="Carte"></iframe>
    <form action="http://exemple.ca/envoi"></form>
    <a href="http://ancien.exemple.ca/">ancien site</a>
    <script src="http://cdn.exemple.net/lib.js"></script>`,
    `<title>T</title><link rel="stylesheet" href="http://cdn.exemple.net/style.css"><script src="https://ok.exemple.net/a.js"></script>`);
  const { mixedContent } = analyzePage(URL_HTTPS, html, URL_HTTPS);
  assert.deepEqual(mixedContent.active.sort(), [
    "http://carte.exemple.net/embed", "http://cdn.exemple.net/lib.js", "http://cdn.exemple.net/style.css", "http://exemple.ca/envoi",
  ]);
  assert.deepEqual(mixedContent.passive.sort(), ["http://exemple.ca/b.jpg", "http://exemple.ca/photo.jpg"]);
});

test("contenu mixte : sans objet pour une page servie en http", () => {
  const url = "http://exemple.ca/";
  const { mixedContent } = analyzePage(url, page(`<img src="http://exemple.ca/p.jpg" alt="">`), url);
  assert.deepEqual(mixedContent, { active: [], passive: [] });
});

test("liens : gabarits JavaScript et commentaires ne sont pas des liens", () => {
  const html = page(`
    <!-- <a href="/ancienne-page/">x</a> -->
    <script>document.write('<a href="/'+slug+'">x</a>')</script>
    <a href="/contact/">Contact</a>
    <a href="/{{ lien }}">gabarit</a>
    <a href="/guide.pdf">PDF</a>`);
  assert.deepEqual(analyzePage(URL_HTTPS, html, URL_HTTPS).links, ["https://exemple.ca/contact/"]);
});

test("NAP : un numéro cité dans un article n'est pas celui de l'entreprise ; numéros impossibles rejetés", () => {
  const html = page(`
    <header><a href="tel:+15145550199">514 555-0199</a></header>
    <main><p>Appelez l'organisme au 418 555-0123.</p></main>
    <footer>Téléphone : 819 911-1234 · 1234 rue Principale, Laval H7N 1A1</footer>`);
  const { nap } = analyzePage(URL_HTTPS, html, URL_HTTPS);
  assert.deepEqual(nap.phones, ["5145550199"]);
  assert.deepEqual(nap.postalCodes, ["H7N 1A1"]);
});

test("indexation : directive réservée à un autre robot ignorée, noindex Google détecté", () => {
  const other = page("", `<title>T</title><meta name="bingbot" content="noindex">`);
  assert.equal(analyzePage(URL_HTTPS, other, URL_HTTPS).indexability.noindex, false);
  const google = page("", `<title>T</title><meta name="robots" content="noindex, follow">`);
  assert.equal(analyzePage(URL_HTTPS, google, URL_HTTPS).indexability.noindex, true);
  const header = analyzePage(URL_HTTPS, page(""), URL_HTTPS, { headers: { xRobotsTag: "otherbot: noindex" } });
  assert.equal(header.indexability.noindex, false);
});

test("page d'attente anti-robot reconnue comme telle", () => {
  const html = `<html><head><title>One moment, please...</title></head><body>Please wait while your request is being verified...</body></html>`;
  assert.equal(analyzePage(URL_HTTPS, html, URL_HTTPS).pageState.kind, "challenge");
});

test("lecture plafonnée : une réponse énorme est tronquée sans épuiser la mémoire", async () => {
  const chunk = new Uint8Array(1024 * 1024).fill(65);
  let sent = 0;
  const stream = new ReadableStream({ pull(ctrl) { if (sent++ < 20) ctrl.enqueue(chunk); else ctrl.close(); } });
  const { bytes, truncated } = await readCapped(new Response(stream), 3 * 1024 * 1024 + 10);
  assert.equal(truncated, true);
  assert.equal(bytes.length, 3 * 1024 * 1024 + 10);
  const small = await readCapped(new Response("bonjour"));
  assert.equal(small.truncated, false);
  assert.equal(new TextDecoder().decode(small.bytes), "bonjour");
});
