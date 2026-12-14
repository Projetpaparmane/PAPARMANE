// Tests de non-régression du moteur d'audit : chaque cas rejoue un défaut
// réellement constaté sur un site de client, pour qu'il ne revienne jamais.
// Lancer : npm test  (Node 22, aucune dépendance, aucun accès réseau).
import test from "node:test";
import assert from "node:assert/strict";
import { analyzePage, extractKeywords, detectPageState } from "../netlify/functions/audit.mjs";

const page = (body, { url = "https://exemple.ca/", head = "" } = {}) =>
  analyzePage(url, `<!doctype html><html lang="fr-CA"><head><title>Titre de la page</title>${head}</head><body>${body}</body></html>`, url, { headers: {} });
const paths = list => list.map(u => new URL(u).pathname);

test("liens : rien n'est extrait du JavaScript, des gabarits ni des commentaires (savrp.ca)", () => {
  const p = page(`<main><a href="/vrai">Vrai lien</a>
    <script>var h='<a href="/'+u+'">'+t+'</a><a href="/outils/'+esc(C.guide)+'">x</a><img src="/img/'+i+'.jpg">';</script>
    <template><a href="/gabarit">g</a></template><!-- <a href="/commente">c</a> --></main>`);
  assert.deepEqual(paths(p.links), ["/vrai"]);
  assert.deepEqual(paths(p.linkDetails.map(l => l.u)), ["/vrai"]);
  assert.equal(p.images.length, 0);
});

test("liens : une adresse contenant ' \" + ( ) { } ou une espace est rejetée", () => {
  const p = page(`<main><a href="/ok">ok</a><a href="/a b">x</a><a href="/a(b)">x</a><a href="/a+b">x</a><a href="/{id}">x</a><a href="/it's">x</a></main>`);
  assert.deepEqual(paths(p.links), ["/ok"]);
});

test("liens : zone (menu, texte, pied de page), ancre et nofollow", () => {
  const p = page(`<header><nav><a href="/services">Services</a></nav></header>
    <main><article><header><h1>T</h1></header><p><a href="/a" rel="nofollow">cliquez ici</a> <a href="/b"><img src="x.jpg" alt="Photo équipe"></a></p></article></main>
    <footer><a href="/politique">Politique</a></footer>`);
  const by = Object.fromEntries(p.linkDetails.map(l => [new URL(l.u).pathname, l]));
  assert.equal(by["/services"].z, "nav");
  assert.equal(by["/a"].z, "content");
  assert.equal(by["/a"].nf, true);
  assert.equal(by["/b"].a, "Photo équipe");
  assert.equal(by["/politique"].z, "footer");
});

test("coordonnées : un numéro cité dans un article n'est pas celui de l'entreprise (savrp.ca)", () => {
  const p = page(`<header><nav><a href="/">Accueil</a></nav></header>
    <main><p>Joindre Revenu Québec : 418 528-7741, au 525, boulevard René-Lévesque Est, Québec (Québec) G1R 5S9. Dossier 227 567-3236.</p></main>
    <footer>Entreprise Exemple · 819 555-0142 · J2B 1A1</footer>`);
  assert.deepEqual(p.nap.phones, ["8195550142"]);
  assert.deepEqual(p.nap.postalCodes, ["J2B 1A1"]);
});

test("coordonnées : la page de contact et les liens tel: sont des sources admises", () => {
  const contact = page(`<main><p>Appelez-nous au 450 555-0199.</p></main>`, { url: "https://exemple.ca/contact/" });
  assert.deepEqual(contact.nap.phones, ["4505550199"]);
  const tel = page(`<main><a href="tel:+1-514-555-0123">Appeler</a></main>`);
  assert.deepEqual(tel.nap.phones, ["5145550123"]);
});

test("coordonnées : une suite de chiffres hors plan de numérotation n'est pas un téléphone", () => {
  const p = page(`<footer>Réf. 123 456-7890 · 411 555-0100 · 514 111-2222</footer>`);
  assert.deepEqual(p.nap.phones, []);
});

test("mots-clés : mots vides français, élisions et forme d'origine (aubalcon.ca, savrp.ca)", () => {
  const { top } = extractKeywords("L'outil de gabarit procès-verbal. Chaque gabarit procès-verbal est plus simple. C'est l'outil qu'il vous faut prendre. Prendre le temps chaque mois.");
  const terms = top.map(k => k.term);
  for (const stop of ["chaque", "plus", "mois", "prendre", "c'est", "l'outil"]) assert.ok(!terms.includes(stop), "mot vide présent : " + stop);
  assert.ok(terms.includes("outil"));
  assert.equal(top.find(k => k.term === "gabarit proces-verbal")?.label, "gabarit procès-verbal");
});

test("sujet dominant : libellé accentué et origine de la déduction", () => {
  const p = analyzePage("https://exemple.ca/gabarit-proces-verbal/", `<html><head><title>Gabarit de procès-verbal | Exemple</title></head><body><main><h1>Gabarit de procès-verbal</h1><p>Texte.</p></main></body></html>`, "https://exemple.ca/gabarit-proces-verbal/", { headers: {} });
  assert.match(p.focusLabel, /procès-verbal/);
  assert.equal(p.focusSource, "headings");
});

test("extension SEO : détectée d'après sa signature", () => {
  assert.equal(page("<main>x</main>", { head: "<!-- This site is optimized with the Yoast SEO plugin v28.9 -->" }).seoPlugin, "Yoast SEO");
  assert.equal(page("<main>x</main>", { head: "<!-- Search Engine Optimization by Rank Math -->" }).seoPlugin, "Rank Math");
  assert.equal(page("<main>x</main>").seoPlugin, null);
});

test("page d'attente anti-robot : jamais lue comme une page normale (savrp.ca)", () => {
  assert.equal(detectPageState("One moment, please...", [], "<html><body><p>Please wait while your request is being verified...</p></body></html>", "Please wait while your request is being verified...").kind, "challenge");
  assert.equal(detectPageState("Just a moment...", [], "<html></html>", "").kind, "challenge");
  assert.equal(detectPageState("Nos services", ["Nos services"], "<html><body>Bienvenue</body></html>", "Bienvenue chez nous. ".repeat(40)).kind, "normal");
});

test("redirections : la page analysée garde son adresse finale", () => {
  const p = analyzePage("https://exemple.ca/ancienne/", "<html><head><title>T</title></head><body><main><h1>T</h1></main></body></html>", "https://exemple.ca/nouvelle/", { headers: {} });
  assert.equal(p.redirected, true);
  assert.equal(p.finalUrl, "https://exemple.ca/nouvelle/");
});

test("sujet dominant : un mot tiré seulement de l'adresse est signalé comme tel (jecoursdmv.ca)", () => {
  const u = "https://exemple.ca/faq/";
  const p = analyzePage(u, "<html><head><title>FAQ | Exemple</title></head><body><main><h1>Questions fréquentes</h1><p>Texte.</p></main></body></html>", u, { headers: {} });
  assert.equal(p.focusKeyword, "faq");
  assert.equal(p.focusSource, "path");
});

test("coordonnées : la page de contact est marquée, pour distinguer les numéros de partenaires", () => {
  assert.equal(page("<main>x</main>", { url: "https://exemple.ca/contact/" }).nap.contact, true);
  assert.equal(page("<main>x</main>", { url: "https://exemple.ca/partenaires/" }).nap.contact, false);
});
