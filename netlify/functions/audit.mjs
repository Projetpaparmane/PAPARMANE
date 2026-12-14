// ============================================================
// PAPARMANE SEO — moteur d'audit (fonction Netlify)
// Trois modes :
//   ?mode=discover&site=URL   → robots.txt, sitemap, llms.txt, robots IA
//   ?mode=page&url=URL        → analyse complète d'une page
//   ?mode=verify (POST urls[])→ vérifie des liens (statut + redirections)
// ============================================================

import { lookup, resolveTxt, resolveMx } from "node:dns/promises";
import { createSign } from "node:crypto";
import { isIP } from "node:net";
import { gunzipSync } from "node:zlib";

const UA = "Mozilla/5.0 (compatible; PaparmaneSEO/1.0; +https://paparmane.netlify.app)";
const FETCH_TIMEOUT = 8000;
// Garde-fou anti-abus seulement : le moteur n'échantillonne plus les 30
// premières pages. Les sitemaps sont parcourus côté client, un fichier à la fois.
const MAX_SITEMAP_URLS = 1000;
const MAX_VERIFY = 15;

// --- Robots d'IA connus : [agent, rôle, conséquence d'un blocage] ---
const AI_BOTS = [
  ["GPTBot",             "OpenAI — entraînement",                  "contenu exclu d'un éventuel entraînement OpenAI"],
  ["OAI-SearchBot",      "ChatGPT Search — citations en direct",   "jamais cité par ChatGPT Search"],
  ["ChatGPT-User",       "ChatGPT — navigation à la demande",      "ChatGPT ne peut pas visiter le site"],
  ["OAI-AdsBot",         "OpenAI — validation publicitaire",       "pages non admissibles aux validations publicitaires OpenAI"],
  ["ClaudeBot",          "Anthropic — entraînement",               "contenu exclu d'un éventuel entraînement Anthropic"],
  ["Claude-SearchBot",   "Claude — recherche et citations",        "Claude Search ne peut pas explorer le site"],
  ["Claude-Web",         "Anthropic — ancien robot (déprécié)",    "aucun : remplacé par ClaudeBot et Claude-User"],
  ["anthropic-ai",       "Anthropic — ancien robot (déprécié)",    "aucun (robot inactif)"],
  ["PerplexityBot",      "Perplexity AI — indexation",             "absent de Perplexity"],
  ["Perplexity-User",    "Perplexity — navigation",                "Perplexity ne peut pas visiter le site"],
  ["Google-Extended",    "Gemini — entraînement et grounding",     "contenu non utilisé pour Gemini; aucun effet sur Google Search"],
  ["Applebot",           "Apple — Siri, Spotlight et Safari",      "absent de Siri, de Spotlight et de la recherche Safari"],
  ["Applebot-Extended",  "Apple — entraînement des modèles",       "contenu non utilisé pour entraîner Apple Intelligence; aucun effet sur Siri, Spotlight ni Safari, qui dépendent d'Applebot"],
  ["CCBot",              "Common Crawl — nourrit beaucoup d'IA",   "absent de nombreux modèles d'IA"],
  ["Bytespider",         "TikTok / Doubao",                        "absent des IA de ByteDance"],
  ["meta-externalagent", "Meta AI — entraînement",                 "absent de Meta AI"],
  ["Meta-ExternalFetcher","Meta AI — récupération à la demande",   "Meta AI ne peut pas visiter le site"],
  ["Amazonbot",          "Amazon Alexa / Rufus",                   "absent des réponses d'Alexa"],
  // Ajoutés après relevé des robots.txt de 14 grands sites (sept. 2026) :
  // ces agents sont déclarés en pratique et manquaient à l'inventaire.
  ["Claude-User",        "Claude — visite à la demande",           "Claude ne peut pas ouvrir le site pour un utilisateur"],
  ["DuckAssistBot",      "DuckDuckGo AI (Duck.ai)",                "absent des réponses de DuckDuckGo"],
  ["MistralAI-User",     "Mistral (France) — navigation",          "Le Chat ne peut pas visiter le site"],
  // xAI ne publie AUCUNE documentation de robot : les noms qui circulent
  // (xAI-Bot, GrokBot, xAI-Grok) sont des suppositions, et Grok récupère
  // souvent les pages sous un agent Safari usurpé. Informatif seulement :
  // ce robot n'entre pas dans le calcul du score.
  ["GrokBot",            "Grok (xAI) — nom d'agent non documenté", "indéterminé : xAI ne documente pas ses robots"],
  ["YouBot",             "You.com",                                "absent des réponses de You.com"],
  ["cohere-ai",          "Cohere — entraînement",                  "contenu exclu d'un éventuel entraînement Cohere"],
];

// --- Moteurs de recherche classiques : [agent, rôle, conséquence d'un blocage] ---
// Les Aperçus IA de Google reposent sur l'exploration de Googlebot (et non sur
// Google-Extended); Copilot s'appuie sur l'index de Bing, que DuckDuckGo
// utilise aussi en grande partie.
const SEARCH_ENGINES = [
  ["Googlebot", "Google Search et Aperçus IA",  "absent de Google et de ses Aperçus IA"],
  ["Bingbot",   "Bing, Copilot et DuckDuckGo",  "absent de Bing, de Copilot et en grande partie de DuckDuckGo"],
];

function isSafeUrl(u) {
  try {
    const p = new URL(u);
    if (!/^https?:$/.test(p.protocol)) return false;
    const h = p.hostname.toLowerCase().replace(/\.$/, "");
    if (h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local") || h.endsWith(".internal")) return false;
    const bare = h.replace(/^\[|\]$/g, "");
    if (isIP(bare) && isPrivateIp(bare)) return false;
    return true;
  } catch { return false; }
}

// Adresses qui ne doivent jamais être visitées par le moteur : réseau interne,
// boucle locale, métadonnées du nuage (169.254.169.254), plage CGNAT…
function isPrivateIp(ip) {
  let v4 = null;
  if (isIP(ip) === 4) v4 = ip;
  else {
    const low = ip.toLowerCase();
    // IPv4 encapsulée dans IPv6 (::ffff:127.0.0.1 ou ::ffff:7f00:1).
    const mapped = low.match(/^(?:0*:)*:?ffff:(.+)$/);
    if (mapped) {
      if (isIP(mapped[1]) === 4) v4 = mapped[1];
      else {
        const parts = mapped[1].split(":");
        if (parts.length === 2) {
          const n = parts.map(x => parseInt(x, 16));
          if (n.every(Number.isFinite)) v4 = [n[0] >> 8, n[0] & 255, n[1] >> 8, n[1] & 255].join(".");
        }
      }
    }
    if (!v4) {
      if (low === "::" || low === "::1") return true;
      return /^(?:f[cd]|fe[89ab]|fec|fed|fee|fef|ff)/.test(low.replace(/^0+/, ""));
    }
  }
  const [a, b] = v4.split(".").map(Number);
  return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
}

// Vérifie l'adresse RÉELLE derrière le nom de domaine : un nom public peut
// pointer vers 127.0.0.1 (localtest.me) ou vers le réseau interne.
async function resolvesPublic(url) {
  if (!isSafeUrl(url)) return false;
  try {
    const host = new URL(url).hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "");
    const addresses = await lookup(host, { all: true, verbatim: true });
    return addresses.length > 0 && addresses.every(item => !isPrivateIp(item.address));
  } catch { return false; }
}

// Décode selon le jeu de caractères annoncé (en-tête, puis <meta charset>) :
// un site en windows-1252 affichait « C�teaux » dans le rapport.
function decodeBody(buffer, contentType) {
  let bytes = new Uint8Array(buffer);
  // Sitemap .xml.gz servi tel quel (sans Content-Encoding).
  if (bytes[0] === 0x1f && bytes[1] === 0x8b) {
    try { bytes = new Uint8Array(gunzipSync(bytes, { maxOutputLength: 50 * 1024 * 1024 })); } catch { /* laisser tel quel */ }
  }
  const sniff = new TextDecoder("latin1").decode(bytes.subarray(0, 2048));
  const charset = (String(contentType || "").match(/charset\s*=\s*["']?([\w-]+)/i)?.[1]
    || sniff.match(/<meta[^>]+charset\s*=\s*["']?([\w-]+)/i)?.[1]
    || sniff.match(/<\?xml[^>]+encoding\s*=\s*["']([\w-]+)/i)?.[1]
    || "utf-8").toLowerCase();
  try { return new TextDecoder(charset).decode(bytes); }
  catch { return new TextDecoder("utf-8").decode(bytes); }
}

const MAX_REDIRECTS = 6;

async function grab(url, { asText = true, cacheBust = false, timeout = FETCH_TIMEOUT } = {}) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), Math.max(500, timeout));
  const startedAt = Date.now();
  try {
    const requested = new URL(url);
    if (cacheBust) requested.searchParams.set("_paparmane_audit", Date.now().toString());
    // Redirections suivies une à une pour contrôler chaque destination.
    let current = requested.href;
    let res = null;
    let hops = 0;
    for (;;) {
      if (!(await resolvesPublic(current))) throw new Error("Adresse non publique ou introuvable");
      res = await fetch(current, {
        headers: {
          "User-Agent": UA,
          "Accept": "text/html,application/xhtml+xml,text/plain,*/*",
          "Cache-Control": "no-cache",
          "Pragma": "no-cache",
        },
        redirect: "manual",
        signal: ctrl.signal,
      });
      const location = res.headers.get("location");
      if (res.status >= 300 && res.status < 400 && location && hops < MAX_REDIRECTS) {
        res.body?.cancel().catch(() => {});
        current = new URL(location, current).href;
        hops++;
        continue;
      }
      break;
    }
    const contentType = res.headers.get("content-type") || "";
    const body = asText ? decodeBody(await res.arrayBuffer(), contentType) : "";
    if (!asText) res.body?.cancel().catch(() => {});
    return {
      ok: true,
      status: res.status,
      finalUrl: current,
      body,
      redirected: hops > 0,
      elapsedMs: Date.now() - startedAt,
      headers: {
        xRobotsTag: res.headers.get("x-robots-tag") || "",
        contentEncoding: res.headers.get("content-encoding") || "",
        contentType,
        cacheControl: res.headers.get("cache-control") || "",
        server: res.headers.get("server") || "",
        // Cloudflare l'ajoute quand il sert une page de vérification à la place du contenu.
        cfMitigated: res.headers.get("cf-mitigated") || "",
        retryAfter: res.headers.get("retry-after") || "",
      },
    };
  } catch (e) {
    // timedOut distingue le délai dépassé d'une vraie erreur réseau (DNS, TLS…).
    return { ok: false, status: 0, finalUrl: url, body: "", redirected: false, elapsedMs: Date.now() - startedAt, error: String(e.message || e), timedOut: ctrl.signal.aborted };
  } finally { clearTimeout(t); }
}

const strip = (s) => s.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();

// Entités nommées les plus fréquentes sur les sites francophones. Les entités
// numériques (&#8217; &#233; &#x2019;) sont traitées par le même passage.
const NAMED_ENTITIES = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", shy: "",
  laquo: "«", raquo: "»", hellip: "…", ndash: "–", mdash: "—",
  lsquo: "‘", rsquo: "’", ldquo: "“", rdquo: "”", sbquo: "‚", bdquo: "„",
  eacute: "é", egrave: "è", ecirc: "ê", euml: "ë", agrave: "à", acirc: "â",
  ccedil: "ç", ugrave: "ù", ucirc: "û", uuml: "ü", icirc: "î", iuml: "ï",
  ocirc: "ô", ouml: "ö", oelig: "œ", aelig: "æ",
  Eacute: "É", Egrave: "È", Ecirc: "Ê", Agrave: "À", Ccedil: "Ç", Ocirc: "Ô",
  euro: "€", deg: "°", copy: "©", reg: "®", trade: "™", middot: "·",
  times: "×", frac12: "½", frac14: "¼", sup2: "²", sup3: "³", bull: "•",
};

// Un seul passage : évite le double décodage (« &amp;#39; » ne doit pas devenir « ' »).
const decode = (s) => String(s || "").replace(
  /&(#[xX][0-9a-fA-F]+|#\d+|[a-zA-Z][a-zA-Z0-9]{1,31});/g,
  (match, body) => {
    if (body[0] === "#") {
      const hex = body[1] === "x" || body[1] === "X";
      const cp = parseInt(hex ? body.slice(2) : body.slice(1), hex ? 16 : 10);
      if (!Number.isFinite(cp) || cp <= 0 || cp > 0x10ffff) return match;
      try { return String.fromCodePoint(cp); } catch { return match; }
    }
    if (Object.prototype.hasOwnProperty.call(NAMED_ENTITIES, body)) return NAMED_ENTITIES[body];
    const lower = body.toLowerCase();
    return Object.prototype.hasOwnProperty.call(NAMED_ENTITIES, lower) ? NAMED_ENTITIES[lower] : match;
  }
);

const plain = (s) => String(s || "")
  .toLocaleLowerCase("fr-CA")
  .normalize("NFKD")
  .replace(/[\u0300-\u036f]/g, "")
  .replace(/\s+/g, " ")
  .trim();

// Empreinte de similarité (simhash 64 bits sur des groupes de trois mots) :
// deux pages quasi identiques ont des empreintes qui ne diffèrent que de
// quelques bits, même si quelques mots changent.
function simhash64(text) {
  const words = String(text).toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, " ").split(/\s+/).filter(w => w.length > 1);
  if (words.length < 3) return "";
  const v = new Array(64).fill(0);
  for (let i = 0; i + 2 < words.length; i++) {
    const sh = words[i] + " " + words[i + 1] + " " + words[i + 2];
    let h1 = 2166136261, h2 = 2166136261;
    for (let j = 0; j < sh.length; j++) { h1 ^= sh.charCodeAt(j); h1 = Math.imul(h1, 16777619); }
    for (let j = sh.length - 1; j >= 0; j--) { h2 ^= sh.charCodeAt(j) + 7; h2 = Math.imul(h2, 16777619); }
    for (let b = 0; b < 32; b++) { v[b] += (h1 >>> b) & 1 ? 1 : -1; v[32 + b] += (h2 >>> b) & 1 ? 1 : -1; }
  }
  let out = "";
  for (let b = 0; b < 64; b += 4) { let n = 0; for (let k = 0; k < 4; k++) n |= (v[b + k] > 0 ? 1 : 0) << k; out += n.toString(16); }
  return out;
}

function hashText(value) {
  let hash = 2166136261;
  for (let i = 0; i < value.length; i++) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
}

function removePageChrome(html, { keepHeader = false } = {}) {
  let out = String(html || "");
  // Dans <main> ou <article>, un <header> contient souvent le H1 de la page :
  // on ne le retire que sur la page entière (en-tête du site).
  const structural = ["script", "style", "nav", "footer", ...(keepHeader ? [] : ["header"]), "aside", "noscript"];
  for (const tag of structural) {
    out = out.replace(new RegExp(`<${tag}\\b[\\s\\S]*?<\\/${tag}>`, "gi"), " ");
  }
  // Les bannières de consentement injectent beaucoup de vocabulaire répétitif
  // (stockage, accès, préférences) qui ne décrit jamais le sujet de la page.
  const consentMarker = "(?:cmplz|cookie|consent|onetrust|cky-|gdpr|borlabs|moove[_-]gdpr|cookie-law|cc-window|tarteaucitron)";
  // Jamais body, html, main ni article : l'extension WordPress « Cookie Notice »
  // ajoute « cookies-not-set » au <body>, ce qui effaçait toute la page.
  const consentBlock = new RegExp(`<((?!(?:body|html|main|article)\\b)[a-z][a-z0-9-]*)\\b[^>]*(?:id|class)=["'][^"']*${consentMarker}[^"']*["'][^>]*>[\\s\\S]*?<\\/\\1>`, "gi");
  for (let i = 0; i < 3; i++) out = out.replace(consentBlock, " ");
  return out;
}

function usefulContentHtml(html) {
  const mains = [...String(html || "").matchAll(/<main\b[^>]*>([\s\S]*?)<\/main>/gi)].map(m => m[1]);
  const articles = mains.length ? [] : [...String(html || "").matchAll(/<article\b[^>]*>([\s\S]*?)<\/article>/gi)].map(m => m[1]);
  return removePageChrome((mains.length ? mains : articles.length ? articles : [html]).join(" "), { keepHeader: !!(mains.length || articles.length) });
}

function detectPageState(title, h1, html, bodyText) {
  const heading = plain(`${title || ""} ${(h1 || []).join(" ")}`);
  const body = plain(String(bodyText || "").slice(0, 5000));
  const hay = `${heading} ${body} ${plain(String(html || "").slice(0, 12000))}`;
  const shortInterstitial = body.split(/\s+/).filter(Boolean).length < 350;
  const maintenance = [
    "site is undergoing maintenance", "website is undergoing maintenance", "maintenance mode",
    "site en maintenance", "site temporairement indisponible", "site momentanement indisponible",
    "under construction", "coming soon", "bientot disponible", "de retour bientot",
  ].find(marker => heading.includes(marker) || (shortInterstitial && hay.includes(marker)));
  if (maintenance) return { kind: "maintenance", reason: maintenance };
  const challenge = [
    "checking your browser", "just a moment", "one moment, please", "one moment please", "verifying you are human", "verify you are human",
    "please wait while your request is being verified", "sgcaptcha",
    "enable javascript and cookies to continue", "attention required cloudflare", "security check",
  ].find(marker => heading.includes(marker) || (shortInterstitial && hay.includes(marker)));
  if (challenge) return { kind: "challenge", reason: challenge };
  return { kind: "normal", reason: null };
}

function cleanAuditUrl(value) {
  try {
    const url = new URL(value);
    url.searchParams.delete("_paparmane_audit");
    return url.href;
  } catch { return value; }
}

// Fichiers qui ne sont pas des pages web : certains sitemaps WordPress
// (pièces jointes, images) listent des .avif ou .svg. Les analyser comme des
// pages produisait « 171 pages sans H1 / non adaptées au mobile ».
const NON_PAGE_EXT = /\.(?:jpe?g|png|webp|avif|gif|svg|ico|bmp|tiff?|heic|pdf|zip|rar|7z|gz|css|js|mjs|json|xml|txt|csv|mp4|m4v|mov|webm|avi|mp3|wav|ogg|m4a|woff2?|ttf|otf|eot|docx?|xlsx?|pptx?|odt|ods|eps|psd|ai)$/i;
const isPagePath = value => { try { return !NON_PAGE_EXT.test(new URL(value).pathname); } catch { return false; } };

// Même origine exacte : « https://ex.com.evil.net » commence par « https://ex.com »
// mais n'est pas le même site.
function sameSite(value, origin) {
  try { return new URL(value).origin === origin; } catch { return false; }
}

// Même site avec ou sans « www », même protocole : le sitemap d'un site en www
// liste parfois ses pages sans www (ou l'inverse). Ces pages sont auditées
// plutôt qu'écartées en silence.
function sameSiteLoose(value, origin) {
  try {
    const a = new URL(value), b = new URL(origin);
    const bare = host => host.toLowerCase().replace(/^www\./, "");
    return a.protocol === b.protocol && a.port === b.port && bare(a.hostname) === bare(b.hostname);
  } catch { return false; }
}

function one(re, s) { const m = s.match(re); return m ? decode(m[1].trim()) : null; }
function all(re, s) { return [...s.matchAll(re)].map(m => m[1]); }

function tagAttr(tag, name) {
  const safe = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = String(tag || "").match(new RegExp(`(?:^|\\s)${safe}\\s*=\\s*(?:(["'])([\\s\\S]*?)\\1|([^\\s>]+))`, "i"));
  return match ? decode((match[2] ?? match[3] ?? "").trim()) : null;
}

function cleanComparableUrl(value) {
  try {
    const url = new URL(value);
    url.hash = "";
    url.searchParams.delete("_paparmane_audit");
    if (url.pathname !== "/") url.pathname = url.pathname.replace(/\/+$/, "");
    return url.href;
  } catch { return ""; }
}

// Filiation schema.org des sous-types d'entreprise locale. Sans cette table, un
// vignoble correctement balisé « Winery » n'était contrôlé sur AUCUN champ et
// passait « valide » même vide — or c'est exactement la clientèle de Paparmane.
const SCHEMA_PARENT = {
  Winery: "FoodEstablishment", Restaurant: "FoodEstablishment", Bakery: "FoodEstablishment",
  BarOrPub: "FoodEstablishment", Brewery: "FoodEstablishment", Distillery: "FoodEstablishment",
  CafeOrCoffeeShop: "FoodEstablishment", IceCreamShop: "FoodEstablishment", FastFoodRestaurant: "FoodEstablishment",
  FoodEstablishment: "LocalBusiness",
  BedAndBreakfast: "LodgingBusiness", Campground: "LodgingBusiness", Hotel: "LodgingBusiness",
  Motel: "LodgingBusiness", Resort: "LodgingBusiness", Hostel: "LodgingBusiness",
  VacationRental: "LodgingBusiness", LodgingBusiness: "LocalBusiness",
  ClothingStore: "Store", GardenStore: "Store", FurnitureStore: "Store", JewelryStore: "Store",
  BookStore: "Store", GroceryStore: "Store", HardwareStore: "Store", PetStore: "Store",
  SportingGoodsStore: "Store", Florist: "Store", Store: "LocalBusiness",
  BeautySalon: "HealthAndBeautyBusiness", DaySpa: "HealthAndBeautyBusiness",
  HairSalon: "HealthAndBeautyBusiness", NailSalon: "HealthAndBeautyBusiness",
  HealthAndBeautyBusiness: "LocalBusiness",
  HVACBusiness: "HomeAndConstructionBusiness", GeneralContractor: "HomeAndConstructionBusiness",
  Plumber: "HomeAndConstructionBusiness", Electrician: "HomeAndConstructionBusiness",
  RoofingContractor: "HomeAndConstructionBusiness", HousePainter: "HomeAndConstructionBusiness",
  Locksmith: "HomeAndConstructionBusiness", MovingCompany: "HomeAndConstructionBusiness",
  HomeAndConstructionBusiness: "LocalBusiness",
  AccountingService: "ProfessionalService", LegalService: "ProfessionalService",
  Notary: "ProfessionalService", Attorney: "ProfessionalService",
  RealEstateAgent: "ProfessionalService", InsuranceAgency: "ProfessionalService",
  ProfessionalService: "LocalBusiness",
  Physiotherapy: "MedicalBusiness", Dentist: "MedicalBusiness", Optician: "MedicalBusiness",
  Pharmacy: "MedicalBusiness", VeterinaryCare: "MedicalBusiness", MedicalBusiness: "LocalBusiness",
  ExerciseGym: "SportsActivityLocation", SportsClub: "SportsActivityLocation",
  SkiResort: "SportsActivityLocation", GolfCourse: "SportsActivityLocation",
  SportsActivityLocation: "LocalBusiness",
  TouristAttraction: "LocalBusiness", TouristInformationCenter: "LocalBusiness",
  ArtGallery: "LocalBusiness", Museum: "LocalBusiness", EventVenue: "LocalBusiness",
  ChildCare: "LocalBusiness", Corporation: "Organization", NGO: "Organization",
  EducationalOrganization: "Organization", SportsOrganization: "Organization",
  LocalBusiness: "Organization",
  BlogPosting: "Article", NewsArticle: "Article", TechArticle: "Article", Report: "Article",
};

// Chaîne d'héritage d'un type : [type, parent, grand-parent, …]
function schemaLineage(type) {
  const chain = [];
  let cur = type;
  let guard = 0;
  while (cur && guard++ < 10) {
    chain.push(cur);
    cur = SCHEMA_PARENT[cur];
    if (chain.includes(cur)) break;
  }
  return chain;
}

// Un type compte comme « identité d'entreprise précise » s'il descend de
// LocalBusiness ou d'Organization.
function isBusinessType(type) {
  return schemaLineage(type).some(t => t === "LocalBusiness" || t === "Organization");
}

// Adresse Schema.org (objet PostalAddress ou texte) ramenée à une ligne.
function formatPostalAddress(address) {
  if (!address) return null;
  if (typeof address === "string") return address.replace(/\s+/g, " ").trim().slice(0, 160) || null;
  if (Array.isArray(address)) return formatPostalAddress(address[0]);
  if (typeof address !== "object") return null;
  const line = [address.streetAddress, address.addressLocality, address.addressRegion, address.postalCode].filter(v => typeof v === "string" && v.trim()).join(", ");
  return line.slice(0, 160) || null;
}

function inspectStructuredData(blocks) {
  const types = new Set(), nestedTypes = new Set(), problems = [], entities = [];
  let validBlocks = 0, invalidBlocks = 0;
  const required = {
    Organization: ["name", "url"], LocalBusiness: ["name", "address"],
    LodgingBusiness: ["name", "address"], Product: ["name", "offers"],
    Article: ["headline", "author", "datePublished"], BlogPosting: ["headline", "author", "datePublished"],
    FAQPage: ["mainEntity"], Event: ["name", "startDate", "location"],
    Service: ["name", "provider"], BreadcrumbList: ["itemListElement"],
    FoodEstablishment: ["name", "address"], Store: ["name", "address"],
    HealthAndBeautyBusiness: ["name", "address"], HomeAndConstructionBusiness: ["name", "address"],
    ProfessionalService: ["name", "address"], MedicalBusiness: ["name", "address"],
    SportsActivityLocation: ["name", "address"], TouristAttraction: ["name", "address"],
  };
  // Un sous-type hérite des champs obligatoires de son ancêtre le plus proche.
  const requiredFor = (type) => {
    for (const t of schemaLineage(type)) if (required[t]) return required[t];
    return [];
  };
  // primary = nœud principal (racine, @graph, mainEntity, about). Les nœuds
  // imbriqués secondaires (auteur, éditeur, offre…) comptent pour les types
  // détectés, mais on ne leur réclame pas les champs d'une fiche complète :
  // un « publisher » Organization sans url n'est pas une erreur.
  const visit = (node, primary = true, depth = 0) => {
    if (depth > 12) return;
    if (Array.isArray(node)) return node.forEach(child => visit(child, primary, depth + 1));
    if (!node || typeof node !== "object") return;
    if (node["@graph"]) visit(node["@graph"], true, depth + 1);
    const rawTypes = (Array.isArray(node["@type"]) ? node["@type"] : node["@type"] ? [node["@type"]] : [])
      .filter(type => typeof type === "string")
      .map(type => type.replace(/^(?:https?:\/\/)?schema\.org\//i, ""));
    if (rawTypes.length && primary) entities.push({ types: rawTypes, id: node["@id"] || null, name: node.name || node.headline || null, url: node.url || null,
      telephone: typeof node.telephone === "string" ? node.telephone : null, address: formatPostalAddress(node.address) });
    rawTypes.forEach(type => {
      // Les nœuds secondaires (adresse, coordonnées, action de recherche…)
      // ne sont pas listés comme « types présents » : ils noyaient le rapport.
      if (!primary) { nestedTypes.add(type); return; }
      types.add(type);
      const empty = k => node[k] == null || node[k] === "" || (Array.isArray(node[k]) && !node[k].length);
      // Google accepte un Product avec une offre, un avis OU une note moyenne.
      const missing = requiredFor(type).filter(k => empty(k)
        && !(k === "offers" && (!empty("review") || !empty("aggregateRating"))));
      if (missing.length) problems.push(`${type} : champ(s) manquant(s) — ${missing.join(", ")}`);
    });
    for (const [key, value] of Object.entries(node)) {
      if (key === "@graph" || !value || typeof value !== "object") continue;
      visit(value, /^(mainEntity|about)$/.test(key), depth + 1);
    }
    for (const [key, value] of Object.entries(node)) {
      // Une propriété facultative vide (par exemple WebSite.description dans
      // certains graphes Yoast) n'invalide pas le JSON-LD. Les champs requis
      // sont déjà contrôlés précisément ci-dessus.
      if (primary && /^(url|image|logo|sameAs)$/i.test(key)) {
        const values = Array.isArray(value) ? value : [value];
        values.filter(v => typeof v === "string").forEach(v => {
          try { if (!/^https?:$/.test(new URL(v).protocol)) throw new Error(); }
          catch { problems.push(`${rawTypes[0] || "Objet"} : URL non absolue ou invalide — ${key}`); }
        });
      }
    }
  };
  blocks.forEach((block, i) => {
    try {
      const parsed = JSON.parse(block.trim());
      if (!parsed || typeof parsed !== "object") throw new Error("bloc vide");
      validBlocks++;
      // Un tableau de nœuds est valide : chaque nœud porte alors son @context.
      const roots = Array.isArray(parsed) ? parsed : [parsed];
      if (roots.some(root => root && typeof root === "object" && !root["@context"] && !root["@graph"])) problems.push(`Bloc JSON-LD ${i + 1} : @context manquant`);
      visit(parsed);
    }
    catch { invalidBlocks++; problems.push(`Bloc JSON-LD ${i + 1} invalide (erreur de syntaxe)`); }
  });
  const allTypes = [...types].sort();
  // Types d'entreprise reconnus, et parmi eux ceux qui sont réellement précis
  // (un sous-type de LocalBusiness, pas le générique « Organization »).
  const businessTypes = allTypes.filter(isBusinessType);
  const preciseBusinessTypes = businessTypes.filter(t => schemaLineage(t).includes("LocalBusiness"));
  return {
    types: allTypes, nestedTypes: [...nestedTypes].filter(type => !types.has(type)).sort(), validBlocks, invalidBlocks, problems: [...new Set(problems)], entities,
    businessTypes, preciseBusinessTypes,
  };
}

const MONTHS_FR_EN = "janvier|février|fevrier|mars|avril|mai|juin|juillet|août|aout|septembre|octobre|novembre|décembre|decembre|january|february|march|april|may|june|july|august|september|october|november|december";
const EVENT_DATE_RE = new RegExp(`\\b(\\d{1,2}(?:er)?\\s+(?:${MONTHS_FR_EN})(?:\\s+20\\d{2})?|(?:${MONTHS_FR_EN})\\s+\\d{1,2},?\\s+20\\d{2}|20\\d{2}-\\d{2}-\\d{2})\\b`, "i");
function hasEventDate(text) { return EVENT_DATE_RE.test(String(text || "").slice(0, 6000)); }

function inferExpectedSchema(url, title, h1, bodyText) {
  const hay = `${url} ${title || ""} ${(h1 || []).join(" ")} ${bodyText.slice(0, 2500)}`.toLocaleLowerCase("fr-CA");
  const headingHay = `${new URL(url).pathname} ${title || ""} ${(h1 || []).join(" ")}`.toLocaleLowerCase("fr-CA");
  const expected = [];
  const add = (type, reason) => { if (!expected.some(x => x.type === type)) expected.push({ type, reason }); };
  const path = new URL(url).pathname.replace(/\/$/, "") || "/";
  if (path === "/") add("Organization", "page d'accueil : identité officielle de l'entreprise");
  if (/hebergement|hébergement|gite|gîte|yourte|hotel|hôtel|auberge|chalet|camping/.test(headingHay)) add("LodgingBusiness", "contenu d'hébergement détecté");
  if (/\/blog|\/actualit|\/article|blogue|datepublished/.test(hay)) add("Article", "article ou actualité détecté");
  if (/\/produit|\/product|\/boutique|ajouter au panier|add to cart/.test(hay)) add("Product", "page produit ou boutique détectée");
  if (/\/services?\/[^/]+$/.test(path)) add("Service", "page de service détectée");
  // FAQ et Événement : seulement d'après l'adresse, le titre ou le H1. Le mot
  // « événements » dans un paragraphe (« salle pour vos événements ») ne fait
  // pas de la page un événement daté.
  if (/faq|foire aux questions|questions fréquentes/.test(headingHay)) add("FAQPage", "section de questions-réponses détectée");
  // Google réserve le balisage Event aux événements datés et ouverts au public :
  // sans date dans la page, « production événementielle » n'en est pas un.
  if (/\/evenement|\/event|billetterie/.test(headingHay) && hasEventDate(bodyText)) add("Event", "page d'événement avec une date détectée");
  return expected;
}

const STOPWORDS = new Set((`a afin ai ainsi alors au aucun aussi autre aux avec avoir bon car ce ces cette comme dans de des du elle en encore est et eu fait font il ils je la le les leur lui ma mais me mes moi mon ne nos notre nous on ont ou où par pas pour pourquoi quand que quel quelle quelles quels qui sa sans se ses si son sont sous sur ta te tes toi ton tous tout toute toutes très tu un une vos votre vous y the and for from that this with are was were have has into not your you our their its but can
  chaque plus moins plusieurs quelque quelques beaucoup trop peu assez tres bien mieux aussi autres meme memes tel telle tels telles
  cela ceci celui celle ceux celles dont donc puis soit selon vers chez lors ici voici voila deja toujours jamais souvent parfois
  etre ete etait sera serait suis sommes etes avait avons avez peut peuvent pouvez pouvoir doit doivent devez faire fais faites veut voulez
  entre depuis pendant avant apres jusqu contre parmi comment combien quoi oui non
  jour jours mois an ans annee annees heure heures semaine semaines minute minutes
  clique cliquer cliquez voir lire suite savoir menu fermer ouvrir suivant precedent envoyer telecharger retour haut bas
  taxe taxes tps tvq
  prendre prenez prenons prend comprendre comprenez mettre mettez donner donnez trouver trouvez retrouver aller allez venir venez
  souhaitez souhaite voulons devenir devient permet permettre aider aide aidons offrir offre offrons besoin besoins savez dire dit
  evoluer avancer garder passer rester laisser parler penser sentir vivre
  will more all any how what when who also than then them they there here about been being does did most other some such only own same very just`).split(/\s+/).filter(Boolean));

function extractKeywords(text) {
  // La comparaison se fait sans accents, mais l'affichage garde la forme
  // d'origine la plus fréquente : « procès-verbal », pas « proce verbal ».
  const fold = w => w.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").replace(/œ/g, "oe").replace(/’/g, "'");
  const words = (text.toLocaleLowerCase("fr-CA").match(/[a-zà-öø-ÿœ][a-zà-öø-ÿœ'’-]{2,}/g) || [])
    // Élision retirée : « l'outil » est le mot « outil », « c'est » le mot vide « est ».
    .map(w => w.replace(/^(?:l|d|j|n|s|c|m|t|qu|jusqu|lorsqu|puisqu)['’]/, "").replace(/^['’-]+|['’-]+$/g, ""))
    .map(w => ({ surface: w, key: fold(w) }))
    .filter(w => w.key.length > 2 && !STOPWORDS.has(w.key));
  const uni = new Map(), bi = new Map(), surfaces = new Map();
  const note = (key, surface) => { const m = surfaces.get(key) || surfaces.set(key, new Map()).get(key); m.set(surface, (m.get(surface) || 0) + 1); };
  words.forEach(w => { uni.set(w.key, (uni.get(w.key) || 0) + 1); note(w.key, w.surface); });
  for (let i = 0; i < words.length - 1; i++) {
    const phrase = words[i].key + " " + words[i + 1].key;
    bi.set(phrase, (bi.get(phrase) || 0) + 1); note(phrase, words[i].surface + " " + words[i + 1].surface);
  }
  const label = key => [...(surfaces.get(key) || new Map([[key, 1]])).entries()].sort((x, y) => y[1] - x[1])[0][0];
  const ranked = [
    ...[...bi].filter(([, count]) => count >= 2).map(([term, count]) => ({ term, label: label(term), count, score: count * 2.2, kind: "expression" })),
    ...[...uni].filter(([, count]) => count >= 2).map(([term, count]) => ({ term, label: label(term), count, score: count, kind: "mot" })),
  ].sort((a, b) => b.score - a.score || b.count - a.count).slice(0, 12);
  return { top: ranked, tokenCount: words.length };
}
// Forme d'origine d'une expression ramenée à ses racines (« gabarit proce
// verbal » → « gabarit procès-verbal »), retrouvée dans le titre et le H1.
function surfaceForStems(stems, sources) {
  const words = sources.join(" ").toLocaleLowerCase("fr-CA").match(/[a-zà-öø-ÿœ][a-zà-öø-ÿœ'’-]{1,}/g) || [];
  const out = [];
  for (const stem of String(stems || "").split(/\s+/).filter(Boolean)) {
    const hit = words.find(w => stemTopicToken(w) === stem) || words.find(w => w.split(/[-'’]/).some(part => stemTopicToken(part) === stem));
    if (!hit) out.push(stem); else if (!out.includes(hit)) out.push(hit);
  }
  return out.join(" ");
}

const TOPIC_NOISE = new Set([
  "wstg", "centre", "quebec", "entreprise", "service", "installation",
  "travail", "travaux", "projet", "page", "accueil", "propos", "expertise",
  "offre", "complet", "complete", "fiable", "residentiel", "commercial",
]);

function stemTopicToken(value) {
  let token = plain(value).replace(/[^a-z'-]/g, "").replace(/^['-]+|['-]+$/g, "");
  if (token.endsWith("eaux")) token = token.slice(0, -1);
  else if (token.length > 4 && token.endsWith("s")) token = token.slice(0, -1);
  return token;
}

function topicTokens(value) {
  return (plain(value).replace(/[-'’]+/g, " ").match(/[a-z][a-z]{2,}/g) || [])
    .map(stemTopicToken)
    .filter(token => token.length > 2 && !STOPWORDS.has(token) && !TOPIC_NOISE.has(token));
}

function inferFocusKeyword(title, h1, url, observedKeywords) {
  const titleTokens = topicTokens(title);
  const h1Tokens = topicTokens((h1 || []).join(" "));
  const h1Set = new Set(h1Tokens);
  const shared = [...new Set(titleTokens.filter(token => h1Set.has(token)))];
  if (shared.length) return shared.slice(0, 3).join(" ");

  let pathTokens = [];
  try { pathTokens = topicTokens(new URL(url).pathname.replace(/[-_/]+/g, " ")); }
  catch { /* URL déjà validée en amont */ }
  const headingSet = new Set([...titleTokens, ...h1Tokens]);
  const pathMatch = [...new Set(pathTokens.filter(token => headingSet.has(token)))];
  if (pathMatch.length) { inferFocusKeyword.lastSource = "path"; return pathMatch.slice(0, 3).join(" "); }
  // Repli sur le mot le plus fréquent : indice faible, signalé comme tel.
  inferFocusKeyword.lastSource = "frequency";
  return observedKeywords.top[0]?.term || null;
}

// --- Classement d'une image : technique / décorative / contenu ---
function classifyImg(srcRaw) {
  const src = (srcRaw || "").toLowerCase();
  const file = src.split("/").pop().split("?")[0];
  if (src.startsWith("data:") || src.includes("base64")) return "tech";
  if (/(^tr\?|facebook\.com\/tr|\/pixel|\bbeacon\b|analytics|doubleclick)/.test(src)) return "tech";
  if (/\.(svg)$/.test(file)) return "deco";
  // Séparateur végétal réutilisé entre les sections du site Côteaux Missisquoi.
  // Il est volontairement muet pour les lecteurs d'écran (alt="").
  if (/^arbres-coteaux-missisquoi(?:-\d+x\d+)?\.png$/.test(file)) return "deco";
  if (/(^|[-_])(logo|icon|icone|ico|badge|spacer|separateur|separator|deco|pattern|bg|arrow|fleche|puce|bullet|star|etoile)([-_.]|$)/.test(file)) return "deco";
  // Icônes de réseaux sociaux (facebook.png, icons8-linkedin.png…) : ce sont
  // des boutons, pas des photos à décrire pour Google Images.
  const stem = file.replace(/\.[a-z0-9]+$/, "").replace(/-\d+x\d+$/, "");
  if (/^(?:icons?\d*[-_])?(?:facebook|fb|instagram|insta|linkedin|tiktok|youtube|twitter|x-twitter|pinterest|whatsapp|messenger|threads|snapchat)(?:[-_]?(?:icon|icone|logo|white|black|blanc|noir|round|circle|square|color|couleur|\d+))*$/.test(stem)) return "deco";
  return "content";
}

// ---------- MODE: page ----------
function analyzePage(url, html, finalUrl, response = {}) {
  const head = html.slice(0, 200000);
  // DOM utile : sans commentaires ni contenu de <script>, <style>, <template>
  // et <textarea>. Un gabarit JavaScript (« '<a href="/'+u+'">' ») n'est pas un
  // lien de la page : rien n'est extrait de ces blocs.
  const dom = html.replace(/<!--[\s\S]*?-->/g, " ").replace(/<(script|style|template|textarea)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, " ");
  // Adresse impossible dans un vrai lien : reste de concaténation ou de gabarit.
  const brokenTemplateHref = href => /['"{}<>`\\]|\s|\+|\(|\)|%7B|%7D|%27|%22/i.test(String(href || "").trim());
  const contentHtml = usefulContentHtml(html);
  // Retours à la ligne et indentation ne comptent pas dans la longueur affichée par Google.
  const squash = value => value == null ? null : value.replace(/\s+/g, " ").trim();
  const title = squash(one(/<title[^>]*>([\s\S]*?)<\/title>/i, head));
  // Balises <meta> lues attribut par attribut : les minificateurs retirent les
  // guillemets (name=description) et une apostrophe (« L'entreprise ») ne doit
  // pas couper la description.
  const metaTags = [...head.matchAll(/<meta\b[^>]*>/gi)].map(match => match[0]);
  const metaNamed = key => metaTags.find(tag => (tagAttr(tag, "name") || tagAttr(tag, "property") || "").toLowerCase() === key);
  const descTag = metaNamed("description");
  const desc = descTag ? squash(tagAttr(descTag, "content") ?? "") : null;

  const h1 = all(/<h1[^>]*>([\s\S]*?)<\/h1>/gi, dom).map(x => decode(strip(x))).filter(Boolean);
  const h2 = all(/<h2[^>]*>([\s\S]*?)<\/h2>/gi, dom).map(x => decode(strip(x))).filter(Boolean);
  const headings = [...contentHtml.matchAll(/<h([1-6])\b([^>]*)>([\s\S]*?)<\/h\1>/gi)]
    .filter(match => !/\b(?:hidden|aria-hidden\s*=\s*["']?true)|display\s*:\s*none/i.test(match[2] || ""))
    .map(match => ({ level: Number(match[1]), text: decode(strip(match[3])) }));
  const headingCounts = [1, 2, 3, 4, 5, 6].reduce((out, level) => {
    out[level] = headings.filter(item => item.level === level).length;
    return out;
  }, {});
  const emptyHeadings = headings.filter(item => !item.text).map(item => item.level);
  const headingSkips = [];
  let previousHeading = null;
  for (const heading of headings.filter(item => item.text)) {
    if (previousHeading && heading.level > previousHeading.level + 1) {
      headingSkips.push({ from: previousHeading.level, to: heading.level, text: heading.text.slice(0, 100) });
    }
    previousHeading = heading;
  }

  const imgs = [...dom.matchAll(/<img\b[^>]*>/gi)].map(m => m[0]);
  const images = imgs.map(tag => {
    const lazySrc = tagAttr(tag, "data-src") || tagAttr(tag, "data-lazy-src") || tagAttr(tag, "data-original") || tagAttr(tag, "data-litespeed-src");
    const rawSrc = tagAttr(tag, "src");
    const srcset = tagAttr(tag, "data-srcset") || tagAttr(tag, "srcset");
    const srcsetFirst = srcset ? srcset.split(",")[0].trim().split(/\s+/)[0] : "";
    const src = lazySrc || (rawSrc && !rawSrc.startsWith("data:") ? rawSrc : "") || srcsetFirst || rawSrc || "";
    // « <img alt> » sans valeur équivaut à alt="" (image décorative).
    const altValue = tagAttr(tag, "alt") ?? (/\salt(?=[\s/>])/i.test(tag) ? "" : null);
    const file = (src.split("/").pop() || "?").split("?")[0].slice(0, 90);
    const extension = (file.match(/\.([a-z0-9]+)$/i)?.[1] || "").toLowerCase();
    return {
      src,
      file,
      cls: classifyImg(src),
      alt: altValue,   // null = pas d'attribut, "" = vide
      width: tagAttr(tag, "width"),
      height: tagAttr(tag, "height"),
      loading: (tagAttr(tag, "loading") || "").toLowerCase(),
      format: extension || "inconnu",
      modern: /^(?:webp|avif)$/.test(extension),
    };
  });

  const linkTags = [...head.matchAll(/<link\b[^>]*>/gi)].map(match => match[0]);
  const hasRel = (tag, value) => (tagAttr(tag, "rel") || "").toLowerCase().split(/\s+/).includes(value);
  const canonicalRaw = linkTags.find(tag => hasRel(tag, "canonical"));
  const canonicalHref = canonicalRaw ? tagAttr(canonicalRaw, "href") : null;
  let canonical = canonicalHref;
  try { if (canonicalHref) canonical = new URL(canonicalHref, finalUrl).href; } catch { /* signalé par canonicalMatches */ }
  const canonicalMatches = canonical ? cleanComparableUrl(canonical) === cleanComparableUrl(finalUrl) : null;

  // Le verdict d'indexation porte sur Google : une directive réservée à un autre
  // robot (<meta name="bingbot">, « X-Robots-Tag: otherbot: noindex ») ne rend
  // pas la page invisible dans Google.
  const robotsDirectives = metaTags
    .filter(tag => /^(?:robots|googlebot)$/i.test(tagAttr(tag, "name") || ""))
    .map(tag => tagAttr(tag, "content") || "")
    .join(", ")
    .toLowerCase();
  const xRobotsTag = String(response.headers?.xRobotsTag || "").toLowerCase();
  const xRobotsForGoogle = (() => {
    const kept = [];
    let agent = null;
    for (const part of xRobotsTag.split(",")) {
      const prefixed = part.match(/^\s*([a-z0-9_-]+)\s*:\s*(.*)$/i);
      let directive = part.trim();
      if (prefixed && !/^(?:max-snippet|max-image-preview|max-video-preview|unavailable_after)$/i.test(prefixed[1])) {
        agent = prefixed[1].toLowerCase();
        directive = prefixed[2].trim();
      }
      if (!agent || agent === "googlebot") kept.push(directive);
    }
    return kept.join(", ");
  })();
  const allRobotDirectives = `${robotsDirectives}, ${xRobotsForGoogle}`;
  const noindex = /(?:^|[\s,])(?:noindex|none)(?:[\s,]|$)/i.test(allRobotDirectives);
  const nofollow = /(?:^|[\s,])(?:nofollow|none)(?:[\s,]|$)/i.test(allRobotDirectives);
  // Directives qui interdisent à Google de reprendre un extrait de la page :
  // c'est exactement ce qui exclut des Aperçus IA et du mode IA. « noarchive »
  // n'est PAS inclus (il ne concerne que le cache) et « max-snippet:-1 »
  // signifie « aucune limite », donc n'est pas une restriction.
  const nosnippet = /(?:^|[\s,])nosnippet(?:[\s,]|$)/i.test(allRobotDirectives);
  const maxSnippetZero = /(?:^|[\s,])max-snippet\s*:\s*0(?:[\s,]|$)/i.test(allRobotDirectives);
  const snippetBlocked = nosnippet || maxSnippetZero;

  const hreflang = linkTags
    .filter(tag => hasRel(tag, "alternate") && tagAttr(tag, "hreflang"))
    .map(tag => {
      const href = tagAttr(tag, "href") || "";
      let resolved = href;
      try { resolved = new URL(href, finalUrl).href; } catch { /* conserver la preuve brute */ }
      return { language: tagAttr(tag, "hreflang"), href: resolved };
    });
  const faviconDeclared = linkTags.some(tag => hasRel(tag, "icon") || hasRel(tag, "shortcut") || hasRel(tag, "apple-touch-icon"));

  const iframes = [...html.matchAll(/<iframe\b[^>]*>/gi)].map(match => match[0]);
  const iframeMissingTitle = iframes.filter(tag => !tagAttr(tag, "title")).length;
  const scripts = [...html.matchAll(/<script\b[^>]*>/gi)].map(match => tagAttr(match[0], "src")).filter(Boolean);
  const stylesheets = linkTags.filter(tag => hasRel(tag, "stylesheet")).map(tag => tagAttr(tag, "href")).filter(Boolean);
  const uniqueResource = values => new Set(values.map(value => {
    try { return new URL(value, finalUrl).href; } catch { return value; }
  })).size;
  const resources = {
    scripts: uniqueResource(scripts),
    stylesheets: uniqueResource(stylesheets),
    images: uniqueResource(images.map(image => image.src).filter(Boolean)),
    iframes: iframes.length,
  };
  resources.total = resources.scripts + resources.stylesheets + resources.images + resources.iframes + 1;
  // Outils de mesure. Les identifiants ne sont cherchés que dans les scripts et
  // l'iFrame de secours de Tag Manager : un « G-ABCDE12 » écrit dans le texte
  // d'une page n'est pas une installation de Google Analytics.
  const trackingZone = [
    ...[...html.matchAll(/<script\b[\s\S]*?<\/script>/gi)].map(m => m[0]),
    ...[...html.matchAll(/<iframe\b[^>]*googletagmanager[^>]*>/gi)].map(m => m[0]),
    ...[...html.matchAll(/<link\b[^>]*(?:googletagmanager|google-analytics)[^>]*>/gi)].map(m => m[0]),
  ].join("\n");
  const ids = re => [...new Set([...trackingZone.matchAll(re)].map(m => m[1].toUpperCase()))].slice(0, 5);
  const gtmIds = ids(/\b(GTM-[A-Z0-9]{4,9})\b/gi);
  // « GT-… » : balise Google unifiée, souvent posée par Site Kit, qui charge GA4.
  const ga4Ids = ids(/\b(GT?-[A-Z0-9]{6,12})\b/g);
  const uaIds = ids(/\b(UA-\d{4,10}-\d{1,4})\b/g);
  const trackingMetaTags = [...html.matchAll(/<meta\b[^>]*>/gi)].map(m => m[0]);
  const metaContent = name => trackingMetaTags.filter(t => (tagAttr(t, "name") || "").toLowerCase() === name).map(t => tagAttr(t, "content") || "").filter(Boolean);
  const tracking = {
    gtm: gtmIds,
    ga4: ga4Ids,
    // Universal Analytics ne collecte plus rien depuis juillet 2023.
    ua: uaIds,
    gtmScript: /googletagmanager\.com\/gtm\.js/i.test(trackingZone),
    gtagScript: /googletagmanager\.com\/gtag\/js/i.test(trackingZone),
    googleSiteVerification: metaContent("google-site-verification").length > 0,
    bingSiteVerification: metaContent("msvalidate.01").length > 0,
    siteKit: /google-site-kit|googlesitekit|site kit by google/i.test(html),
  };
  const analytics = [
    gtmIds.length || tracking.gtmScript ? "Google Tag Manager" : null,
    ga4Ids.length || tracking.gtagScript ? "Google Analytics 4" : null,
    uaIds.length ? "Universal Analytics (obsolète)" : null,
    /matomo\.js|piwik\.js/i.test(html) ? "Matomo" : null,
  ].filter(Boolean);

  const ld = all(/<script[^>]*application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi, html);
  const schema = inspectStructuredData(ld);
  const schemaTypes = schema.types;
  // Un Winery couvre Organization et LocalBusiness, un BlogPosting couvre Article.
  const schemaCovers = new Set([...schemaTypes, ...(schema.nestedTypes || [])].flatMap(schemaLineage));

  const og = {
    title: !!metaNamed("og:title"),
    desc: !!metaNamed("og:description"),
    image: !!metaNamed("og:image"),
    twitter: !!metaNamed("twitter:card"),
  };

  const origin = new URL(finalUrl).origin;
  const rawHrefs = [...dom.matchAll(/<a\b[^>]*>/gi)]
    .map(match => [match[0], tagAttr(match[0], "href")])
    .filter(([, href]) => href)
    .filter(([tag, href]) => {
      // Les hébergeurs injectent parfois un lien-piège invisible qui doit
      // volontairement répondre 403. Ce n'est ni une navigation pour les
      // visiteurs ni un lien que les moteurs doivent suivre.
      const hiddenTrap = tagAttr(tag, "aria-hidden") === "true"
        || (tagAttr(tag, "tabindex") === "-1" && /display\s*:\s*none/i.test(tag));
      return !hiddenTrap && !/\/imunify-bot-check(?:[/?#]|$)/i.test(href);
    })
    .map(([, href]) => href);
  const emails = [...new Set(rawHrefs
    .filter(h => /^mailto:/i.test(h))
    .map(h => h.replace(/^mailto:/i, "").split("?")[0].trim().toLowerCase())
    .filter(h => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(h)))].slice(0, 8);
  const phones = [...new Set(rawHrefs
    .filter(h => /^tel:/i.test(h))
    .map(h => h.replace(/^tel:/i, "").split("?")[0].trim())
    .filter(Boolean))].slice(0, 8);
  const socials = [...new Set(rawHrefs
    .filter(h => /^https?:\/\//i.test(h) && /(?:facebook|instagram|linkedin|tiktok|youtube)\.com/i.test(h))
    .map(h => h.split("#")[0]))].slice(0, 12);
  const ctas = all(/<(?:a|button)\b[^>]*>([\s\S]*?)<\/(?:a|button)>/gi, dom)
    .map(x => decode(strip(x)).replace(/\s+/g, " ").trim())
    .filter(x => x && /contact|joindre|réserv|reserve|devis|soumission|appel|call|acheter|commander|prendre rendez-vous/i.test(x));
  const links = [...new Set(
    rawHrefs
      .filter(h => !brokenTemplateHref(h))
      .map(h => { try { return new URL(h, finalUrl).href.split("#")[0]; } catch { return null; } })
      .filter(h => h && sameSite(h, origin) && isPagePath(h)
        // Lien de protection d'adresse courriel Cloudflare : décodé par le
        // navigateur, ce n'est pas un lien brisé.
        && !/\/cdn-cgi\//i.test(h))
  )].slice(0, 400);

  // Maillage interne : texte cliquable, zone de la page et nofollow de chaque
  // lien interne. La zone est DÉDUITE des balises <nav>, <header> et <footer>
  // (hors <main>/<article>) : sans ces balises, le tri n'est pas concluant.
  const rangesOf = tag => [...dom.matchAll(new RegExp(`<${tag}\\b[^>]*>[\\s\\S]*?<\\/${tag}>`, "gi"))].map(m => [m.index, m.index + m[0].length]);
  const inside = (ranges, at) => ranges.some(([a, b]) => at >= a && at < b);
  const navRanges = rangesOf("nav"), mainRanges = [...rangesOf("main"), ...rangesOf("article")];
  const headerRanges = rangesOf("header").filter(([a]) => !inside(mainRanges, a));
  const footerRanges = rangesOf("footer").filter(([a]) => !inside(mainRanges, a));
  const linkDetails = [];
  for (const m of dom.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi)) {
    if (linkDetails.length >= 250) break;
    const tag = "<a" + m[1] + ">";
    const href = tagAttr(tag, "href");
    if (!href || /^(?:mailto:|tel:|javascript:|#)/i.test(href) || brokenTemplateHref(href)) continue;
    let resolved; try { resolved = new URL(href, finalUrl).href.split("#")[0]; } catch { continue; }
    if (!sameSite(resolved, origin) || !isPagePath(resolved) || /\/cdn-cgi\//i.test(resolved)) continue;
    if (tagAttr(tag, "aria-hidden") === "true") continue;
    const imgAlt = (m[2].match(/<img\b[^>]*>/i) || [null])[0];
    const text = decode(strip(m[2])).replace(/\s+/g, " ").trim();
    const anchor = (text || (imgAlt ? decode(tagAttr(imgAlt, "alt") || "").trim() : "") || decode(tagAttr(tag, "aria-label") || tagAttr(tag, "title") || "").trim()).slice(0, 80);
    const zone = inside(footerRanges, m.index) ? "footer" : inside(navRanges, m.index) || inside(headerRanges, m.index) ? "nav" : "content";
    linkDetails.push({ u: resolved, a: anchor, z: zone, nf: /\bnofollow\b/i.test(tagAttr(tag, "rel") || ""), img: !text && !!imgAlt });
  }
  const linkZones = { nav: navRanges.length + headerRanges.length > 0, footer: footerRanges.length > 0 };

  // Liens vers d'autres sites, vérifiés ensuite par le client : un lien mort
  // vers un partenaire ou une source nuit à la crédibilité. Les réseaux sociaux
  // sont exclus (ils refusent les robots, donc invérifiables).
  const externalLinks = [...new Set(
    rawHrefs
      .map(h => { try { return new URL(h, finalUrl).href.split("#")[0]; } catch { return null; } })
      .filter(h => h && /^https?:\/\//i.test(h) && !sameSiteLoose(h, origin)
        && !/(?:facebook|instagram|linkedin|tiktok|youtube|twitter|x|pinterest|threads)\.(?:com|net|ca)\//i.test(h)
        && !/\/cdn-cgi\//i.test(h)
        && !/\.(?:jpe?g|png|gif|svg|webp|avif|css|js|woff2?|ico)(?:\?|$)/i.test(h))
  )].slice(0, 40);

  const bodyText = decode(strip(usefulContentHtml(html)));
  // Coordonnées visibles (téléphone, code postal, adresse) et balisées : en
  // référencement local, Google relie le site à la fiche d'entreprise par
  // leur cohérence. Les numéros sont ramenés à dix chiffres.
  // Sources admises seulement : en-tête et pied de page du site, page de
  // contact, liens tel: et Schema.org. Un numéro cité dans un article (un
  // organisme, un fournisseur) n'est pas celui de l'entreprise.
  const isContactPage = /contact|joindre|coordonn/i.test(decodeURIComponent(new URL(finalUrl).pathname));
  const chromeHtml = [...headerRanges, ...footerRanges].map(([from, to]) => dom.slice(from, to)).join(" ");
  const fullText = decode(strip(chromeHtml + (isContactPage ? " " + dom : "")));
  // Plan de numérotation nord-américain : indicatif NXX (N = 2 à 9, jamais
  // N9X ni N11), central NXX (jamais N11). Une suite de chiffres quelconque
  // n'est pas un numéro de téléphone.
  const validNanp = d => /^[2-9][0-8]\d[2-9]\d{6}$/.test(d) && !/^.11/.test(d) && !/^...\d11/.test(d) && !/^(\d)\1{9}$/.test(d);
  const normalizePhone = value => { const digits = String(value || "").replace(/\D/g, ""); const d = digits.length === 11 && digits[0] === "1" ? digits.slice(1) : digits.length === 10 ? digits : null; return d && validNanp(d) ? d : null; };
  const textPhones = [...fullText.matchAll(/(?:\+?1[\s.-]?)?\(?([2-9]\d{2})\)?[\s.-]?(\d{3})[\s.-]?(\d{4})\b/g)].map(m => m[1] + m[2] + m[3]).filter(validNanp);
  const postalCodes = [...new Set([...fullText.matchAll(/\b([A-Z]\d[A-Z])\s?(\d[A-Z]\d)\b/g)].map(m => m[1] + " " + m[2]))].slice(0, 4);
  const addressSnippets = postalCodes.map(code => {
    const i = Math.max(fullText.indexOf(code), fullText.indexOf(code.replace(" ", "")));
    return i >= 0 ? fullText.slice(Math.max(0, i - 90), i + 7).replace(/\s+/g, " ").trim() : "";
  }).filter(Boolean);
  const schemaContact = (schema.entities || []).find(e => e.telephone || e.address) || null;
  const nap = {
    contact: isContactPage,
    phones: [...new Set([...phones.map(normalizePhone), ...textPhones].filter(Boolean))].slice(0, 6),
    postalCodes,
    addressSnippets,
    schema: schemaContact ? { name: schemaContact.name || null, types: schemaContact.types || [], telephone: normalizePhone(schemaContact.telephone), telephoneRaw: schemaContact.telephone || null, address: schemaContact.address || null } : null,
  };
  const keywords = extractKeywords(bodyText);
  inferFocusKeyword.lastSource = "headings";
  const focusKeyword = inferFocusKeyword(title, h1, finalUrl, keywords);
  const focusSource = inferFocusKeyword.lastSource;
  const focusLabel = focusKeyword ? (keywords.top.find(k => k.term === focusKeyword)?.label || surfaceForStems(focusKeyword, [title || "", (h1 || []).join(" ")])) : null;
  // Extension SEO réellement installée, d'après sa signature dans le code.
  const seoPlugin = /yoast seo|yoast-schema-graph|wpseo/i.test(html) ? "Yoast SEO" : /rank math|rank-math|rankmath/i.test(html) ? "Rank Math" : /seopress/i.test(html) ? "SEOPress" : /all in one seo|aioseo/i.test(html) ? "All in One SEO" : /the seo framework/i.test(html) ? "The SEO Framework" : null;
  const focusTokens = topicTokens(focusKeyword);
  const inField = field => {
    if (!focusTokens.length) return false;
    const fieldTokens = new Set(topicTokens(field));
    return focusTokens.every(token => fieldTokens.has(token));
  };
  const pageState = detectPageState(title, h1, html, bodyText);
  const words = bodyText ? bodyText.split(" ").length : 0;
  // Page « coquille » : le HTML reçu ne contient qu'un point de montage vide
  // que le JavaScript remplit dans le navigateur. Googlebot exécute ce
  // JavaScript, mais pas GPTBot, ClaudeBot ni PerplexityBot (étude
  // Vercel/MERJ, déc. 2024) : pour eux la page est vide. Ce n'est donc pas un
  // contenu « trop court », et conseiller d'écrire davantage serait faux.
  const emptyMountPoint = /<div\b[^>]*\bid=["'](?:root|app|__next|__nuxt|___gatsby|svelte)["'][^>]*>\s*<\/div>/i.test(html);
  const noscriptAsksForJs = /<noscript\b[^>]*>(?:(?!<\/noscript>)[\s\S]){0,400}?javascript/i.test(html);
  const jsOnly = pageState.kind === "normal" && words < 50 && headings.length === 0
    && (emptyMountPoint || noscriptAsksForJs);
  const signatureBasis = plain(`${title || ""} ${(h1 || []).join(" ")} ${bodyText}`).slice(0, 24000);

  return {
    url, finalUrl, redirected: finalUrl.replace(/\/$/, "") !== url.replace(/\/$/, ""),
    https: finalUrl.startsWith("https:"),
    title, titleLen: title ? title.length : 0,
    desc, descLen: desc ? desc.length : 0,
    canonical, canonicalMatches,
    viewport: !!metaNamed("viewport"),
    lang: tagAttr(head.match(/<html\b[^>]*>/i)?.[0] || "", "lang") || null,
    h1, h1Count: h1.length, h2Count: h2.length, headings, headingCounts, emptyHeadings, headingSkips,
    images, og, schemaTypes, schema, expectedSchema: inferExpectedSchema(finalUrl, title, h1, bodyText)
      .filter(item => !schemaCovers.has(item.type)),
    isWordPress: /wp-content|wp-json/i.test(html),
    words,
    excerpt: bodyText.slice(0, 700),
    jsOnly,
    contentSignature: hashText(signatureBasis),
    pageState,
    keywords: keywords.top, focusKeyword, focusLabel, focusSource, seoPlugin,
    keywordAlignment: { title: inField(title), h1: inField(h1.join(" ")), desc: inField(desc) },
    contact: { emails, phones, socials, hasForm: /<form\b/i.test(html), ctas: [...new Set(ctas)].slice(0, 10) },
    sizeKB: Math.round(html.length / 1024),
    indexability: { noindex, nofollow, nosnippet, maxSnippetZero, snippetBlocked, robotsDirectives, xRobotsTag },
    hreflang,
    faviconDeclared,
    iframes: { total: iframes.length, missingTitle: iframeMissingTitle },
    resources,
    analytics: [...new Set(analytics)],
    tracking,
    inlineStyles: (html.match(/\sstyle\s*=\s*["']/gi) || []).length,
    obsoleteElements: (html.match(/<(?:font|center|marquee|frameset|frame)\b/gi) || []).length,
    response: {
      elapsedMs: response.elapsedMs || null,
      contentEncoding: response.headers?.contentEncoding || "",
      contentType: response.headers?.contentType || "",
      cacheControl: response.headers?.cacheControl || "",
    },
    links,
    linkDetails,
    linkZones,
    externalLinks,
    textFingerprint: simhash64(bodyText),
    nap,
  };
}

// ---------- MODE: discover ----------
function parseRobots(txt) {
  // Découpe en blocs user-agent (les agents groupés partagent les règles).
  // Règle de Google (RFC 9309) : la règle la plus longue qui correspond
  // l'emporte, et à longueur égale « Allow » gagne. « Allow: / » placé avant
  // « Disallow: / » laisse donc le site ouvert.
  const lines = String(txt || "").replace(/^﻿/, "").split(/\r?\n|\r/);
  const groups = {}; // agent(min) -> [{allow, path}]
  let agents = [];
  let sawRule = false;
  for (const raw of lines) {
    const line = raw.replace(/#.*$/, "").trim();
    if (!line) continue;
    const field = line.match(/^([a-z-]+)\s*:\s*(.*)$/i);
    if (!field) continue;
    const key = field[1].toLowerCase();
    const value = field[2].trim();
    if (key === "user-agent") {
      if (sawRule) { agents = []; sawRule = false; }
      const agent = value.toLowerCase();
      agents.push(agent);
      groups[agent] ??= [];
      continue;
    }
    if (key === "allow" || key === "disallow") {
      sawRule = true;
      if (!value) continue; // « Disallow: » vide = tout est permis
      for (const agent of agents) groups[agent].push({ allow: key === "allow", path: value });
    }
  }
  const patternMatches = (pattern, path) => {
    const anchored = pattern.endsWith("$");
    const body = (anchored ? pattern.slice(0, -1) : pattern)
      .split("*").map(part => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*");
    return new RegExp("^" + body + (anchored ? "$" : "")).test(path);
  };
  const specificity = pattern => pattern.replace(/\*/g, "").length;
  const blocks = (list, path) => {
    let best = null;
    for (const rule of list) {
      if (!patternMatches(rule.path, path)) continue;
      const len = specificity(rule.path);
      if (!best || len > best.len || (len === best.len && rule.allow)) best = { len, allow: rule.allow };
    }
    return !!best && !best.allow;
  };
  const rules = {};
  for (const [agent, list] of Object.entries(groups)) {
    const rootBlocked = blocks(list, "/");
    const allowExceptions = list.filter(rule => rule.allow && !patternMatches(rule.path, "/")).map(rule => rule.path);
    const allowPaths = new Set(list.filter(rule => rule.allow).map(rule => rule.path));
    const disallowed = list.filter(rule => !rule.allow && !patternMatches(rule.path, "/") && !allowPaths.has(rule.path))
      .map(rule => rule.path);
    if (rootBlocked && allowExceptions.length) {
      // « Disallow: / » + « Allow: /fr/ » : fermé sauf quelques sections.
      rules[agent] = { disallowAll: false, mentioned: true, partial: ["tout le site sauf " + allowExceptions.slice(0, 5).join(", ")] };
    } else if (!rootBlocked && blocks(list, "/paparmane-exemple/page")) {
      // « Allow: /$ » + « Disallow: / » : seule la page d'accueil reste ouverte.
      rules[agent] = { disallowAll: false, mentioned: true, partial: ["tout le site sauf la page d'accueil"] };
    } else {
      rules[agent] = { disallowAll: rootBlocked, mentioned: true, partial: rootBlocked ? [] : [...new Set(disallowed)] };
    }
  }
  return rules;
}

// Balise XML avec ou sans préfixe d'espace de noms (<loc>, <sm:loc>).
const xmlLocs = body => [...String(body).matchAll(/<(?:[\w-]+:)?loc\b[^>]*>\s*(?:<!\[CDATA\[)?\s*([\s\S]*?)\s*(?:\]\]>)?\s*<\/(?:[\w-]+:)?loc>/gi)]
  .map(match => decode(match[1].trim()))
  .filter(Boolean);

// Signatures propres aux pages de vérification anti-robot servies À LA PLACE du
// contenu (Cloudflare, SiteGround, Sucuri, Wordfence, Imperva…). Les simples noms
// de fournisseurs sont exclus : Cloudflare, Imperva ou Wordfence injectent leurs
// scripts dans toutes les pages ordinaires, y compris une vraie page 404.
const CHALLENGE_MARKERS = /<title>\s*just a moment|cf_chl_|__cf_chl|orchestrate\/chl_page|checking your browser before accessing|verifying you are human|verify (?:that )?you are (?:a )?human|please wait while your request is being verified|sgcaptcha|sucuri website firewall|generated by wordfence|your access to this site has been limited|incapsula incident id|bot verification|v[ée]rification humaine|prouvez que vous (?:êtes|n'êtes pas) (?:un )?(?:humain|robot)/i;

function looksLikeChallenge(r) {
  if (r.headers?.cfMitigated) return true;
  const head = String(r.body || "").slice(0, 8000);
  if (!/<html|<!doctype|<body|<head|<title/i.test(head)) return false;
  return CHALLENGE_MARKERS.test(head);
}

// Sitemap au format texte (sitemaps.org) : une adresse par ligne, rien d'autre.
function textSitemapUrls(body) {
  const lines = String(body).split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  if (!lines.length || lines.length > 50000) return null;
  return lines.every(l => /^https?:\/\/\S+$/i.test(l)) ? lines : null;
}

// Lit un sitemap et qualifie la réponse. « outcome » :
//   found          sitemap lu (index, liste XML ou liste texte)
//   missing        404 ou 410 : preuve d'absence à cette adresse
//   not-xml        page ordinaire servie à la place, à cette adresse ou à la racine
//   invalid        adresse inutilisable (réseau interne, protocole inconnu)
//   unreachable    hôte inexistant ou interdit : l'adresse ne mène nulle part
//   redirect-loop  redirections épuisées ou sans destination
//   blocked        401/403/406/429/451 : pare-feu, rien n'est prouvé
//   challenge      page de vérification anti-robot, rien n'est prouvé
//   interstitial   redirigé vers une page intermédiaire, rien n'est prouvé
//   empty          réponse 2xx vide, rien n'est prouvé
//   timeout        pas de réponse dans le délai, rien n'est prouvé
//   server-error   5xx, rien n'est prouvé
//   error          autre erreur réseau (TLS, connexion coupée), rien n'est prouvé
// Seuls les cinq premiers cas hors « found » autorisent à conclure « pas de sitemap ici ».
const SITEMAP_ABSENT_OUTCOMES = new Set(["missing", "not-xml", "invalid", "unreachable", "redirect-loop"]);
async function readSitemap(url, origin, { timeout = FETCH_TIMEOUT } = {}) {
  const base = { url, finalUrl: url, pages: [], sitemaps: [], locs: [], found: false, status: 0 };
  if (!isSafeUrl(url)) return { ...base, outcome: "invalid" };
  const r = await grab(url, { timeout });
  const status = r.status || 0;
  const finalUrl = cleanAuditUrl(r.finalUrl || url);
  const retryAfter = r.headers?.retryAfter || "";
  if (!r.ok || !status) {
    const outcome = r.timedOut ? "timeout" : /non publique ou introuvable/i.test(r.error || "") ? "unreachable" : "error";
    return { ...base, finalUrl, outcome, error: r.error || "" };
  }
  const body = r.body || "";
  const keep = list => [...new Set(list.filter(l => sameSiteLoose(l, origin) && isPagePath(l)))].slice(0, MAX_SITEMAP_URLS);
  if (status >= 200 && status < 300) {
    if (/<(?:[\w-]+:)?(urlset|sitemapindex)\b/i.test(body)) {
      const locs = xmlLocs(body);
      if (/<(?:[\w-]+:)?sitemapindex\b/i.test(body)) {
        return { ...base, finalUrl, status, found: true, outcome: "found", kind: "index",
          sitemaps: [...new Set(locs.filter(isSafeUrl))].slice(0, MAX_SITEMAP_URLS) };
      }
      return { ...base, finalUrl, status, found: true, outcome: "found", kind: "urlset", listed: locs.length, locs: locs.slice(0, MAX_SITEMAP_URLS * 2), pages: keep(locs) };
    }
    const textUrls = /<html|<!doctype/i.test(body.slice(0, 300)) ? null : textSitemapUrls(body);
    if (textUrls) return { ...base, finalUrl, status, found: true, outcome: "found", kind: "text", listed: textUrls.length, locs: textUrls.slice(0, MAX_SITEMAP_URLS * 2), pages: keep(textUrls) };
    if (!body.trim()) return { ...base, finalUrl, status, outcome: "empty" };
    if (looksLikeChallenge(r)) return { ...base, finalUrl, status, outcome: "challenge", retryAfter };
    // Redirigé vers une autre page que la racine (ex. /.well-known/sgcaptcha/) :
    // page intermédiaire d'un pare-feu, rien n'est prouvé. Vers la racine : le
    // site renvoie son accueil pour toute adresse inconnue, il n'y a rien ici.
    try {
      const from = new URL(url), to = new URL(finalUrl);
      if (to.pathname !== from.pathname && to.pathname !== "/" && !/sitemap/i.test(to.pathname)) return { ...base, finalUrl, status, outcome: "interstitial" };
    } catch { /* garder not-xml */ }
    return { ...base, finalUrl, status, outcome: "not-xml" };
  }
  // Une page de vérification n'est jamais servie en 404 : ce statut prouve l'absence.
  if (status === 404 || status === 410) return { ...base, finalUrl, status, outcome: "missing" };
  if (looksLikeChallenge(r)) return { ...base, finalUrl, status, outcome: "challenge", retryAfter };
  if ([401, 403, 406, 429, 451].includes(status)) return { ...base, finalUrl, status, outcome: "blocked", retryAfter };
  if (status >= 500) return { ...base, finalUrl, status, outcome: "server-error", retryAfter };
  if (status >= 300 && status < 400) return { ...base, finalUrl, status, outcome: "redirect-loop" };
  return { ...base, finalUrl, status, outcome: "error" };
}

// Budget total d'un appel : la fonction Netlify est coupée au bout d'environ
// 10 secondes, avec une erreur brute au lieu d'un message clair.
const CALL_BUDGET = 8500;
const remaining = deadline => Math.max(0, deadline - Date.now());

async function discover(site) {
  const deadline = Date.now() + CALL_BUDGET;
  const typedOrigin = new URL(site).origin;
  let origin = typedOrigin;
  const out = { origin, pages: [], robots: null, aiBots: [], llms: null, sitemapFound: false, sitemapProbes: [] };

  // 1. Tout part en parallèle dès la première milliseconde : accueil, robots.txt,
  // favicon, page 404, llms.txt et /sitemap.xml. Attendre l'accueil avant le
  // reste laissait parfois moins d'une seconde au sitemap d'un serveur lent,
  // qui passait alors pour absent. Les redirections (www, https) sont suivies
  // requête par requête : l'adresse saisie suffit pour lancer les lectures.
  // Lancée dès le départ, en parallèle du reste : ne rallonge pas l'appel.
  const dnsTxtPromise = (() => {
    const host = new URL(typedOrigin).hostname.replace(/^www\./i, "");
    return Promise.race([
      Promise.allSettled([resolveTxt(host), resolveTxt("www." + host)]),
      new Promise(resolve => setTimeout(() => resolve(null), 3000)),
    ]);
  })();
  // Courriels du domaine (SPF, DMARC, DKIM, MX), en parallèle aussi.
  const DKIM_SELECTORS = ["google", "default", "selector1", "selector2", "k1", "dkim", "mail", "s1"];
  const emailDnsPromise = (() => {
    const host = new URL(typedOrigin).hostname.replace(/^www\./i, "");
    return Promise.race([
      Promise.allSettled([resolveTxt("_dmarc." + host), resolveMx(host), ...DKIM_SELECTORS.map(sel => resolveTxt(sel + "._domainkey." + host))]),
      new Promise(resolve => setTimeout(() => resolve(null), 3000)),
    ]);
  })();
  let probe404 = typedOrigin + "/paparmane-audit-" + hashText(typedOrigin) + "-page-inexistante/";
  const SITEMAP_RESERVE = 3000; // budget gardé pour la seconde vague de sitemaps
  const step = () => Math.max(1500, Math.min(FETCH_TIMEOUT, remaining(deadline) - SITEMAP_RESERVE));
  let [home, rb, favicon, missing, lm, firstSitemap] = await Promise.all([
    grab(typedOrigin + "/", { asText: false, timeout: step() }),
    grab(typedOrigin + "/robots.txt", { timeout: step() }),
    grab(typedOrigin + "/favicon.ico", { asText: false, timeout: step() }),
    grab(probe404, { asText: false, timeout: step() }),
    grab(typedOrigin + "/llms.txt", { timeout: step() }),
    readSitemap(typedOrigin + "/sitemap.xml", typedOrigin, { timeout: step() }),
  ]);
  // Adresse officielle du site : si « ex.com » redirige vers « www.ex.com »,
  // c'est cette dernière que le sitemap et les liens utilisent. Sans cela, tout
  // le sitemap était filtré et l'audit se réduisait à la page d'accueil.
  if (home.ok && home.status < 400) {
    try {
      const landed = new URL(home.finalUrl);
      const bareHost = host => host.replace(/^www\./i, "").toLowerCase();
      if (landed.origin !== origin && bareHost(landed.hostname) === bareHost(new URL(origin).hostname) && isSafeUrl(landed.origin)) origin = landed.origin;
    } catch { /* garder l'adresse saisie */ }
  }
  out.origin = origin;
  // Redirection d'apex qui perd le chemin (redirecteur de registraire vers
  // https://www.site/) : les réponses ont atterri ailleurs que sur le fichier
  // demandé. On relit alors ces fichiers sur l'adresse officielle, sinon
  // robots.txt passait pour absent et la page 404 pour une redirection.
  const pathOf = value => { try { return new URL(value).pathname; } catch { return ""; } };
  const lostPath = (r, path) => origin !== typedOrigin && !!r.finalUrl && pathOf(r.finalUrl) !== path;
  if (lostPath(rb, "/robots.txt") || lostPath(favicon, "/favicon.ico") || lostPath(missing, pathOf(probe404)) || lostPath(lm, "/llms.txt")) {
    const again = () => Math.max(1000, Math.min(FETCH_TIMEOUT, remaining(deadline) - 2000));
    probe404 = origin + "/paparmane-audit-" + hashText(origin) + "-page-inexistante/";
    [rb, favicon, missing, lm] = await Promise.all([
      grab(origin + "/robots.txt", { timeout: again() }),
      grab(origin + "/favicon.ico", { asText: false, timeout: again() }),
      grab(probe404, { asText: false, timeout: again() }),
      grab(origin + "/llms.txt", { timeout: again() }),
    ]);
  }
  const robotsTxt = rb.ok && rb.status === 200 && !/<html/i.test(rb.body.slice(0, 300)) ? rb.body : "";
  const rules = robotsTxt ? parseRobots(robotsTxt) : {};
  const wildcard = rules["*"];
  // Une règle nommée l'emporte sur « * », dans un sens comme dans l'autre :
  // « User-agent: Googlebot / Disallow: / » ferme Google même si « * » est
  // ouvert, et un site fermé à tous sauf Googlebot reste visible dans Google.
  const engines = SEARCH_ENGINES.map(([agent, role, cost]) => {
    const r = rules[agent.toLowerCase()];
    return { agent, role, cost, blocked: r ? r.disallowAll : !!wildcard?.disallowAll, via: r ? "nomme" : "general" };
  });
  // robots.txt illisible (délai, pare-feu, page anti-robot, erreur serveur) :
  // ce n'est pas un fichier absent. Le rapport le dit au lieu de supposer
  // « aucune règle » et de présenter tous les robots comme autorisés.
  const robotsUnverifiable = robotsTxt ? null
    : (!rb.ok || !rb.status) ? (rb.timedOut ? "timeout" : "error")
    : (rb.status === 404 || rb.status === 410) ? null
    : looksLikeChallenge(rb) ? "challenge"
    : [401, 403, 406, 429, 451].includes(rb.status) ? "blocked"
    : rb.status >= 500 ? "server-error" : null;
  out.robots = {
    exists: !!robotsTxt,
    status: rb.status || 0,
    ...(robotsUnverifiable ? { unverifiable: robotsUnverifiable } : {}),
    // Google est le moteur visé par l'audit : son blocage fait tomber l'indexation.
    searchBlocked: engines[0].blocked,
    wildcardBlocked: !!wildcard?.disallowAll,
    engines,
  };
  out.aiBots = AI_BOTS.map(([agent, role, cost]) => {
    const r = rules[agent.toLowerCase()];
    // Une règle nommée l'emporte toujours sur la règle générale « * ».
    if (r) return { agent, role, cost, state: r.disallowAll ? "blocked" : "allowed", via: "nomme", partial: r.disallowAll ? [] : r.partial.slice(0, 10) };
    // Sans règle nommée, le robot hérite de « User-agent: * ». Sans ce repli,
    // un site entièrement bloqué était présenté comme ouvert à toutes les IA.
    if (wildcard?.disallowAll) return { agent, role, cost, state: "blocked", via: "general" };
    return { agent, role, cost, state: "default", via: null };
  });

  // Un favicon peut être déclaré dans le HTML ou servi implicitement à la
  // racine. Ce second cas évite un faux positif dans le rapport client.
  // Certains serveurs l'envoient en « application/octet-stream ».
  out.favicon = {
    fallbackExists: !!(favicon.ok && favicon.status === 200 && /^(?:image\/|application\/octet-stream)/i.test(favicon.headers?.contentType || "")),
  };
  // Une adresse inventée DOIT répondre 404 (ou 410). Un site qui répond 200 dit
  // à Google que toutes les adresses existent : pages fantômes à l'infini.
  const finalMissing = cleanAuditUrl(missing.finalUrl || probe404);
  out.notFound = {
    probe: probe404,
    status: missing.status,
    finalUrl: finalMissing,
    correct: missing.status === 404 || missing.status === 410,
    redirectsHome: missing.status > 0 && missing.status < 400
      && finalMissing.replace(/\/$/, "") === origin.replace(/\/$/, ""),
    softOk: missing.status >= 200 && missing.status < 300,
    unreachable: missing.status === 0,
  };

  // 2. Sitemaps. Première vague : /sitemap.xml, déjà lu ci-dessus (Yoast et
  // Rank Math y redirigent vers sitemap_index.xml). Seconde vague, en parallèle,
  // seulement s'il n'a rien donné : les adresses déclarées dans robots.txt
  // (lignes commentées exclues, adresses relatives résolues), puis les
  // emplacements habituels : sitemap_index.xml (Yoast, Rank Math),
  // wp-sitemap.xml (WordPress natif), sitemaps.xml (SEOPress).
  const declared = robotsTxt.split(/\r?\n|\r/)
    .map(line => line.replace(/#.*$/, "").match(/^\s*sitemap\s*:\s*(\S+)/i)?.[1])
    .filter(Boolean)
    .map(value => { try { return new URL(value, origin).href; } catch { return null; } })
    .filter(Boolean);
  const defaults = [origin + "/sitemap_index.xml", origin + "/wp-sitemap.xml", origin + "/sitemaps.xml"];
  // L'accueil a redirigé vers www (ou l'inverse) : /sitemap.xml n'a été lu que sur
  // l'adresse saisie, il faut aussi l'essayer sur l'adresse officielle.
  if (origin !== typedOrigin) defaults.unshift(origin + "/sitemap.xml");
  const pages = new Set();
  const sitemapQueue = [];
  const probes = [firstSitemap];
  const probedUrls = new Set([firstSitemap.url]);
  const absorb = parsed => {
    if (!parsed.found) return;
    out.sitemapFound = true;
    out.sitemapUrl ??= parsed.finalUrl;
    // Filtre avec l'adresse officielle (connue seulement après la première vague),
    // pas avec l'adresse saisie : « http://site » redirigé vers https gardait
    // un sitemap « trouvé » dont toutes les pages étaient écartées.
    for (const l of (parsed.locs?.length ? parsed.locs : parsed.pages)) if (sameSiteLoose(l, origin) && isPagePath(l)) pages.add(l);
    sitemapQueue.push(...parsed.sitemaps);
  };
  absorb(firstSitemap);
  // /sitemap.xml a redirigé vers une adresse candidate (Yoast → sitemap_index.xml) :
  // le résultat vaut pour elle, on l'inscrit sous son propre nom pour le rapport
  // et pour la seconde tentative.
  if (firstSitemap.finalUrl !== firstSitemap.url && [...declared, ...defaults].includes(firstSitemap.finalUrl)) {
    probes.push({ ...firstSitemap, url: firstSitemap.finalUrl, via: firstSitemap.url });
    probedUrls.add(firstSitemap.finalUrl);
  }
  const candidates = [...new Set([...declared, ...defaults])].filter(u => !probedUrls.has(u));
  let skipped = [];
  if (!out.sitemapFound && candidates.length) {
    const wave = candidates.slice(0, 5);
    skipped = candidates.slice(5);
    if (remaining(deadline) > 800) {
      const results = await Promise.all(wave.map(sm => readSitemap(sm, origin, { timeout: Math.max(500, remaining(deadline) - 200) })));
      for (const parsed of results) { probes.push(parsed); probedUrls.add(parsed.url); absorb(parsed); }
    } else skipped = candidates; // budget épuisé : le client réessaiera avec un appel dédié
  } else if (out.sitemapFound) {
    // Sitemap trouvé, mais robots.txt en déclare d'autres (blogue, langue,
    // actualités) : le client les lit un à un avec un budget neuf.
    sitemapQueue.push(...declared.filter(u => !probedUrls.has(u) && u !== out.sitemapUrl));
  }
  out.sitemapProbes = probes.map(p => ({ url: p.url, finalUrl: p.finalUrl, status: p.status, outcome: p.outcome, ...(p.via ? { via: p.via } : {}) }));
  out.sitemapDeclared = declared;
  // Adresses annoncées par robots.txt qui ne mènent à rien : signalé même quand
  // un autre sitemap existe, Google les demande pour rien.
  out.sitemapDeclaredMissing = declared.filter(d => probes.some(p => p.url === d && SITEMAP_ABSENT_OUTCOMES.has(p.outcome)));
  if (!out.sitemapFound) {
    // Rien de lu. « Absent » ne se conclut que si CHAQUE adresse essayée a
    // répondu introuvable (ou par une page ordinaire). Un délai, une erreur
    // serveur ou un pare-feu ne prouvent rien : le client réessaie ces
    // adresses avec un budget neuf, puis le rapport dit « non vérifiable ».
    const inconclusive = probes.filter(p => !SITEMAP_ABSENT_OUTCOMES.has(p.outcome));
    // Les adresses déclarées dans robots.txt d'abord : c'est la parole du site,
    // et sitemap_index.xml répond sans la redirection qui double le délai de /sitemap.xml.
    const retryOrder = url => declared.includes(url) ? 0 : /\/sitemap\.xml$/.test(url) ? 2 : 1;
    out.sitemapRetry = [...new Set([...inconclusive.map(p => p.url), ...skipped])].sort((x, y) => retryOrder(x) - retryOrder(y)).slice(0, 6);
    const blocked = inconclusive.find(p => p.outcome === "blocked" || p.outcome === "challenge");
    if (blocked) { out.sitemapBlocked = blocked.status; out.sitemapBlockedKind = blocked.outcome; }
    else if (inconclusive.length) out.sitemapUnverifiable = inconclusive[0].outcome;
    else if (skipped.length) out.sitemapUnverifiable = "budget";
  }
  if (!pages.size) pages.add(origin + "/"); // repli : on partira de l'accueil (BFS côté client)
  out.pages = [...pages];
  out.sitemapQueue = [...new Set(sitemapQueue)];

  // 3. Validation Google Search Console par enregistrement DNS TXT (méthode
  // « domaine »). Les validations par balise sont lues page par page ; celles
  // par fichier HTML ou via Analytics ne sont pas observables de l'extérieur.
  // Une réponse « pas d'enregistrement » (ENODATA/ENOTFOUND) prouve l'absence ;
  // un délai ou une erreur de résolveur ne prouve rien.
  const dnsConclusive = r => !!r && (r.status === "fulfilled" || /ENODATA|ENOTFOUND/.test(r.reason?.code || ""));
  const dnsRecords = r => r?.status === "fulfilled" ? r.value.map(parts => parts.join("")) : [];
  let hostTxtRecords = null; // null = non vérifiable
  try {
    const txt = await dnsTxtPromise;
    if (txt) {
      const records = txt.filter(r => r.status === "fulfilled").flatMap(r => r.value.map(parts => parts.join("")));
      if (dnsConclusive(txt[0])) hostTxtRecords = dnsRecords(txt[0]);
      out.dns = {
        checked: txt.some(r => r.status === "fulfilled") || txt.every(r => /ENODATA|ENOTFOUND/.test(r.reason?.code || "")),
        googleSiteVerification: records.some(r => /^google-site-verification=/i.test(r)),
        bingSiteVerification: records.some(r => /^ms=ms\d+/i.test(r)),
      };
    } else out.dns = { checked: false };
  } catch { out.dns = { checked: false }; }

  // 3b. Courriels du domaine. Sans SPF ni DMARC, les courriels du client
  // tombent dans les indésirables et n'importe qui peut écrire en son nom.
  try {
    const em = await emailDnsPromise;
    const [dmarcRes, mxRes, ...dkimRes] = em || [];
    const spfRecords = (hostTxtRecords || []).filter(r => /^v=spf1\b/i.test(r.trim()));
    const dmarcRecords = dnsRecords(dmarcRes).filter(r => /^v=DMARC1\b/i.test(r.trim()));
    const dmarc = dmarcRecords[0] || "";
    out.email = {
      checked: !!em && hostTxtRecords !== null,
      mx: mxRes?.status === "fulfilled" ? mxRes.value.length : (dnsConclusive(mxRes) ? 0 : null),
      spf: {
        conclusive: hostTxtRecords !== null,
        present: spfRecords.length > 0,
        count: spfRecords.length,
        record: (spfRecords[0] || "").slice(0, 300),
        all: spfRecords[0]?.match(/(?:^|\s)([-~+?])all\b/)?.[1] || null,
      },
      dmarc: {
        conclusive: dnsConclusive(dmarcRes),
        present: dmarcRecords.length > 0,
        record: dmarc.slice(0, 300),
        policy: dmarc.match(/\bp=(none|quarantine|reject)\b/i)?.[1]?.toLowerCase() || null,
        percent: dmarc.match(/\bpct=(\d{1,3})\b/i)?.[1] ? Number(dmarc.match(/\bpct=(\d{1,3})\b/i)[1]) : (dmarcRecords.length ? 100 : null),
        reports: /\brua=/i.test(dmarc),
      },
      dkim: {
        selectors: DKIM_SELECTORS.filter((sel, i) => dkimRes[i]?.status === "fulfilled" && dkimRes[i].value.some(parts => /v=DKIM1|\bp=[A-Za-z0-9+/]/.test(parts.join("")))),
        tested: DKIM_SELECTORS.length,
      },
    };
  } catch { out.email = { checked: false }; }

  // 4. llms.txt
  const isReal = lm.ok && lm.status === 200 && !/<html|<!doctype/i.test(lm.body.slice(0, 300)) && lm.body.trim().length > 40;
  out.llms = { exists: isReal };
  if (isReal) {
    const links = [...new Set(all(/\((https?:\/\/[^\)\s]+)\)/g, lm.body).filter(u => sameSite(u, origin)))].slice(0, 25);
    const prices = (lm.body.match(/\$\s?\d[\d\s,.]*|\d[\d\s,.]*\s?\$/g) || []).length;
    out.llms.lines = lm.body.split("\n").length;
    out.llms.links = links;
    out.llms.prices = prices;
  }
  return out;
}

// ---------- MODE: verify ----------
async function verify(urls) {
  // Cinq vérifications à la fois, dans le budget d'un appel : quinze liens
  // lus l'un après l'autre pouvaient dépasser la limite de la fonction.
  const deadline = Date.now() + CALL_BUDGET;
  const list = urls.slice(0, MAX_VERIFY);
  const results = new Array(list.length);
  let next = 0;
  const worker = async () => {
    while (next < list.length) {
      const index = next++;
      const u = list[index];
      if (!isSafeUrl(u) || remaining(deadline) < 600) { results[index] = { url: u, status: 0, finalUrl: u, redirected: false, error: isSafeUrl(u) ? "timeout" : "invalid" }; continue; }
      const r = await grab(u, { asText: false, timeout: Math.min(6000, remaining(deadline)) });
      // Un domaine inexistant est un lien mort prouvé, pas un délai : l'erreur est transmise.
      results[index] = { url: u, status: r.status, finalUrl: r.finalUrl, redirected: r.redirected || r.finalUrl.replace(/\/$/, "") !== u.replace(/\/$/, ""), ...(r.status ? {} : { error: r.timedOut ? "timeout" : /non publique ou introuvable/i.test(r.error || "") ? "unreachable" : "error" }) };
    }
  };
  await Promise.all(Array.from({ length: 5 }, worker));
  return results;
}

// ---------- LES QUATRE ADRESSES (http/https, avec et sans www) ----------
// Chaque variante est suivie pas à pas. Seuls les faits prouvés sont nommés :
// un délai dépassé ou un refus du pare-feu reste « non vérifié ».
async function followVariant(start, deadline) {
  const chain = [];
  let current = start;
  for (let hop = 0; hop <= 5; hop++) {
    const left = deadline - Date.now();
    if (left < 400) return { url: start, chain, error: "timeout" };
    let host; try { host = new URL(current).hostname; } catch { return { url: start, chain, error: "invalid" }; }
    try { await lookup(host); } catch (e) { return { url: start, chain, error: /ENOTFOUND|ENODATA|EAI_NONAME/i.test(e?.code || "") ? "dns" : "timeout" }; }
    if (!(await resolvesPublic(current))) return { url: start, chain, error: "invalid" };
    let res;
    try {
      res = await fetch(current, { headers: { "User-Agent": UA, "Accept": "text/html,*/*" }, redirect: "manual", signal: AbortSignal.timeout(Math.min(4500, left)) });
    } catch (e) {
      const code = String(e?.cause?.code || e?.code || "");
      const error = e?.name === "TimeoutError" || e?.name === "AbortError" ? "timeout"
        : /CERT|SSL|TLS|ALTNAME|SELF_SIGNED/i.test(code) ? "tls"
        : /ECONNREFUSED/i.test(code) ? "refused" : "unreachable";
      return { url: start, chain, error, at: current };
    }
    res.body?.cancel().catch(() => {});
    const location = res.headers.get("location");
    chain.push({ url: current, status: res.status });
    if (res.status >= 300 && res.status < 400 && location) {
      try { current = new URL(location, current).href; } catch { return { url: start, chain, error: "invalid" }; }
      continue;
    }
    return { url: start, chain, finalUrl: current, status: res.status, hops: chain.length - 1 };
  }
  return { url: start, chain, error: "loop" };
}
async function siteVariants(site) {
  const bare = new URL(site).hostname.replace(/^www\./i, "").toLowerCase();
  const deadline = Date.now() + CALL_BUDGET - 500;
  const starts = [`http://${bare}/`, `http://www.${bare}/`, `https://${bare}/`, `https://www.${bare}/`];
  const variants = await Promise.all(starts.map(u => followVariant(u, deadline)));
  return { checked: true, host: bare, variants };
}

// ---------- POSITIONS GOOGLE RÉELLES (DataForSEO SERP, file prioritaire) ----------
// Une recherche Google prend plus de 10 s : les tâches sont déposées, puis
// relues. Chaque mesure porte sa date, sa ville et l'appareil.
function dfsAuth() {
  const login = process.env.DATAFORSEO_LOGIN, password = process.env.DATAFORSEO_PASSWORD;
  return login && password ? "Basic " + btoa(`${login}:${password}`) : null;
}
async function serpPost({ keywords = [], city = "", language = "fr" } = {}) {
  const authorization = dfsAuth();
  if (!authorization) return { configured: false, available: false, reason: "provider_credentials_missing" };
  const list = [...new Set(keywords.map(k => String(k || "").replace(/\s+/g, " ").trim().slice(0, 80)).filter(Boolean))].slice(0, 10);
  if (!list.length) return { configured: true, available: false, reason: "no_keywords" };
  const town = String(city || "").replace(/\s+/g, " ").trim().slice(0, 60);
  // Jamais de repli silencieux : sans ville, la mesure est dite « Canada ».
  const location = town ? (/,/.test(town) ? town : town + ",Quebec,Canada") : "Canada";
  try {
    const res = await fetch("https://api.dataforseo.com/v3/serp/google/organic/task_post", {
      method: "POST", headers: { Authorization: authorization, "Content-Type": "application/json" },
      body: JSON.stringify(list.map(keyword => ({ keyword, location_name: location, language_code: /^en/i.test(language) ? "en" : "fr", device: "mobile", os: "android", depth: 20, priority: 2 }))),
      signal: AbortSignal.timeout(8000),
    });
    const payload = await res.json().catch(() => ({}));
    if (!res.ok || !Array.isArray(payload.tasks)) return { configured: true, ...unavailableProviderResult(Object.assign(new Error(payload.status_message || ("Erreur " + res.status)), { reason: res.status === 401 || res.status === 403 ? "provider_unauthorized" : "provider_error" })) };
    const tasks = payload.tasks.map((t, i) => ({ keyword: list[i], id: t.id || "", ok: t.status_code === 20100, error: t.status_code === 20100 ? "" : String(t.status_message || "") }));
    const locationUnknown = tasks.some(t => !t.ok && /location/i.test(t.error));
    if (!tasks.some(t => t.ok)) {
      if (locationUnknown) return { configured: true, available: false, reason: "location_unknown", location, error: "Ville non reconnue par DataForSEO : " + location };
      return { configured: true, ...unavailableProviderResult(new Error(tasks[0]?.error || "Tâches refusées")) };
    }
    return { configured: true, available: true, location, device: "mobile", language: /^en/i.test(language) ? "en" : "fr", tasks, providerCostUsd: Number(payload.cost || 0) || 0 };
  } catch (error) {
    return { configured: true, available: false, reason: error?.name === "TimeoutError" ? "provider_timeout" : "provider_error", error: error?.message || "Erreur DataForSEO" };
  }
}
const normPhone10 = v => { const d = String(v || "").replace(/\D/g, ""); return d.length === 11 && d[0] === "1" ? d.slice(1) : d.length === 10 ? d : ""; };
async function serpGet({ ids = [], site = "", phones = [] } = {}) {
  const authorization = dfsAuth();
  if (!authorization) return { configured: false, available: false, reason: "provider_credentials_missing" };
  const host = (() => { try { return new URL(site).hostname.replace(/^www\./i, "").toLowerCase(); } catch { return ""; } })();
  const mine = d => !!host && String(d || "").replace(/^www\./i, "").toLowerCase() === host;
  const clientPhones = phones.map(normPhone10).filter(Boolean);
  const list = ids.map(x => String(x || "")).filter(x => /^[\w-]{8,64}$/.test(x)).slice(0, 10);
  const results = await Promise.all(list.map(async id => {
    try {
      const res = await fetch("https://api.dataforseo.com/v3/serp/google/organic/task_get/regular/" + id, { headers: { Authorization: authorization }, signal: AbortSignal.timeout(7000) });
      const payload = await res.json().catch(() => ({}));
      const task = payload.tasks?.[0];
      if (!task) return { id, ready: false, error: payload.status_message || ("Erreur " + res.status) };
      // 40601 / 40602 : tâche remise ou en file — pas encore de résultat.
      if (task.status_code === 40601 || task.status_code === 40602 || (task.status_code === 20000 && !task.result)) return { id, ready: false, pending: true };
      if (task.status_code !== 20000) return { id, ready: false, error: String(task.status_message || "Erreur") };
      const r = task.result[0] || {};
      const items = Array.isArray(r.items) ? r.items : [];
      const organic = items.filter(x => x.type === "organic");
      const own = organic.find(x => mine(x.domain));
      const pack = items.filter(x => x.type === "local_pack");
      const packInfo = pack.map(x => ({ title: String(x.title || "").slice(0, 80), domain: String(x.domain || "").replace(/^www\./i, "").toLowerCase(), phone: normPhone10(x.phone) }));
      const packMatch = packInfo.some(x => mine(x.domain) || (x.phone && clientPhones.includes(x.phone)));
      const packKnown = packInfo.length > 0 && packInfo.every(x => x.domain || x.phone);
      return {
        id, ready: true, keyword: String(r.keyword || task.data?.keyword || ""), checkedAt: String(r.datetime || "").slice(0, 16),
        observed: organic.length,
        position: own ? Number(own.rank_group) : null, url: own ? String(own.url || "") : "",
        top: organic.slice(0, 3).map(x => ({ position: Number(x.rank_group), domain: String(x.domain || "").replace(/^www\./i, ""), title: String(x.title || "").slice(0, 90) })),
        localPack: { present: pack.length > 0, names: packInfo.slice(0, 3).map(x => x.title), client: !pack.length ? "none" : packMatch ? "yes" : packKnown && (host || clientPhones.length) ? "no" : "unknown" },
        costUsd: Number(task.cost || 0) || 0,
      };
    } catch (error) { return { id, ready: false, error: error?.name === "TimeoutError" ? "délai dépassé" : (error?.message || "Erreur") }; }
  }));
  return { configured: true, available: true, results };
}

// ---------- INTELLIGENCE EXTERNE (DataForSEO, identifiants serveur seulement) ----------
async function dataForSeoPost(path, taskBody, authorization, timeoutMs = 8000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch("https://api.dataforseo.com" + path, {
      method: "POST",
      headers: { "Authorization": authorization, "Content-Type": "application/json" },
      body: JSON.stringify([taskBody]),
      signal: controller.signal,
    });
    const payload = await res.json().catch(() => ({}));
    const task = payload.tasks?.[0] || null;
    if (!res.ok || payload.status_code !== 20000 || (task && task.status_code !== 20000)) {
      const error = new Error(task?.status_message || payload.status_message || `Erreur ${res.status}`);
      error.reason = res.status === 401 || res.status === 403 ? "provider_unauthorized" : "provider_error";
      error.providerCostUsd = payload.cost ?? task?.cost ?? 0;
      throw error;
    }
    return {
      result: task?.result?.[0] || null,
      providerCostUsd: Number(payload.cost ?? task?.cost ?? 0) || 0,
    };
  } catch (error) {
    if (error?.name === "AbortError") {
      const timeoutError = new Error("La source a dépassé le délai de réponse.");
      timeoutError.reason = "provider_timeout";
      throw timeoutError;
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

function unavailableProviderResult(error) {
  const paymentRequired = /payment required|insufficient balance|not enough funds/i.test(error?.message || "");
  return {
    available: false,
    reason: paymentRequired ? "provider_payment_required" : error?.reason || "provider_error",
    error: paymentRequired ? "Solde DataForSEO insuffisant — ajouter des crédits API." : error?.message || "La source DataForSEO a retourné une erreur.",
    providerCostUsd: Number(error?.providerCostUsd || 0),
  };
}

// Codes de marché DataForSEO = 2000 + code pays ISO 3166 numérique.
// « 2854 · ar » devient « Burkina Faso · arabe ».
const MARKET_NAMES = {
  124: "Canada", 840: "États-Unis", 250: "France", 56: "Belgique", 756: "Suisse", 442: "Luxembourg",
  492: "Monaco", 504: "Maroc", 12: "Algérie", 788: "Tunisie", 384: "Côte d'Ivoire", 686: "Sénégal",
  854: "Burkina Faso", 466: "Mali", 120: "Cameroun", 180: "RD Congo", 178: "Congo", 204: "Bénin",
  768: "Togo", 562: "Niger", 324: "Guinée", 450: "Madagascar", 332: "Haïti", 826: "Royaume-Uni",
  36: "Australie", 484: "Mexique", 276: "Allemagne", 724: "Espagne", 380: "Italie", 76: "Brésil",
  818: "Égypte", 682: "Arabie saoudite", 784: "Émirats arabes unis", 422: "Liban", 356: "Inde",
};
const LANGUAGE_NAMES = { fr: "français", en: "anglais", ar: "arabe", es: "espagnol", de: "allemand", it: "italien", pt: "portugais", nl: "néerlandais" };
function marketName(code) {
  const n = Number(code);
  if (Number.isFinite(n) && n > 2000) return MARKET_NAMES[n - 2000] || "autre marché";
  return code ? String(code) : "Portée DataForSEO";
}

// Un même marché peut couvrir plusieurs langues (Canada : français ET anglais).
// Semrush et Ahrefs comptent toutes les langues d'un pays ensemble ; DataForSEO
// sépare chaque langue. Interroger le français seul faisait disparaître les
// recherches en anglais, souvent la majorité (nom de marque en anglais, pages
// /en) : 2 visites estimées là où Semrush en voyait plus de 100.
const parseLanguages = value => [...new Set(String(value || "fr").split(/[,\s]+/).map(l => l.trim().toLowerCase()).filter(l => /^[a-z]{2}$/.test(l)))].slice(0, 3);

// Appelle le même point d'accès pour chaque langue et fusionne les résultats
// bruts. Une langue en erreur n'efface pas les autres ; si toutes échouent,
// la première erreur remonte comme avant.
async function perLanguage(languages, path, bodyFor, authorization, merge, timeoutMs) {
  const settled = await Promise.allSettled(languages.map(language => dataForSeoPost(path, bodyFor(language), authorization, timeoutMs)));
  const ok = settled.filter(s => s.status === "fulfilled").map(s => s.value);
  const covered = languages.filter((_, i) => settled[i].status === "fulfilled");
  const cost = settled.reduce((sum, s) => sum + Number((s.status === "fulfilled" ? s.value.providerCostUsd : s.reason?.providerCostUsd) || 0), 0);
  if (!ok.length) { const error = settled[0].reason; if (error) error.providerCostUsd = cost; throw error; }
  const results = ok.map(v => v.result).filter(Boolean);
  return { result: results.length ? (results.length === 1 ? results[0] : merge(results)) : null, providerCostUsd: cost, languages: covered };
}

const num = v => Number(v) || 0;
function sumMetrics(list) {
  const out = {};
  for (const m of list) for (const [k, v] of Object.entries(m || {})) if (typeof v === "number") out[k] = (out[k] || 0) + v;
  return out;
}
const mergeTraffic = results => {
  const items = results.map(r => r.items?.[0] || r);
  return { items: [{ metrics: {
    organic: sumMetrics(items.map(i => i.metrics?.organic || i.organic)),
    paid: sumMetrics(items.map(i => i.metrics?.paid || i.paid)),
  } }] };
};
const mergeRanked = results => {
  const byKeyword = new Map();
  for (const r of results) for (const item of r.items || []) {
    const key = (item.keyword_data?.keyword || item.keyword || "").toLowerCase();
    const prev = byKeyword.get(key);
    if (!prev || num(item.ranked_serp_element?.serp_item?.etv) > num(prev.ranked_serp_element?.serp_item?.etv)) byKeyword.set(key, item);
  }
  const items = [...byKeyword.values()].sort((a, b) => num(b.keyword_data?.keyword_info?.search_volume) - num(a.keyword_data?.keyword_info?.search_volume));
  return { total_count: results.reduce((s, r) => s + num(r.total_count), 0), items };
};
const mergeCompetitors = results => {
  const byDomain = new Map();
  for (const r of results) for (const item of r.items || []) {
    const prev = byDomain.get(item.domain);
    if (!prev) { byDomain.set(item.domain, JSON.parse(JSON.stringify(item))); continue; }
    // Les chevauchements et le trafic partagé s'additionnent d'une langue à
    // l'autre ; la taille totale du concurrent aussi, chaque langue étant un
    // sous-ensemble distinct de ses mots-clés au Canada.
    const total = num(prev.intersections) + num(item.intersections);
    if (prev.avg_position != null && item.avg_position != null && total) prev.avg_position = (num(prev.avg_position) * num(prev.intersections) + num(item.avg_position) * num(item.intersections)) / total;
    prev.intersections = total;
    for (const block of ["metrics", "competitor_metrics", "full_domain_metrics"]) {
      prev[block] ??= {};
      for (const kind of ["organic", "paid"]) prev[block][kind] = sumMetrics([prev[block]?.[kind], item[block]?.[kind]]);
    }
  }
  const items = [...byDomain.values()].sort((a, b) => num(b.intersections) - num(a.intersections));
  return { total_count: Math.max(...results.map(r => num(r.total_count))), items };
};
const mergePages = results => {
  const byPage = new Map();
  for (const r of results) for (const item of r.items || []) {
    const prev = byPage.get(item.page_address);
    if (!prev) { byPage.set(item.page_address, JSON.parse(JSON.stringify(item))); continue; }
    prev.metrics ??= {};
    prev.metrics.organic = sumMetrics([prev.metrics.organic, item.metrics?.organic]);
  }
  const items = [...byPage.values()].sort((a, b) => num(b.metrics?.organic?.etv) - num(a.metrics?.organic?.etv));
  return { total_count: results.reduce((s, r) => s + num(r.total_count), 0), items };
};

async function externalIntelligence(site, location = "Canada", language = "fr") {
  const languages = parseLanguages(language);
  const login = process.env.DATAFORSEO_LOGIN;
  const password = process.env.DATAFORSEO_PASSWORD;
  if (!login || !password) return {
    configured: false,
    available: false,
    reason: "provider_credentials_missing",
    source: "DataForSEO",
    error: "Les identifiants DataForSEO ne sont pas configurés sur le serveur.",
  };
  const target = new URL(site).hostname.replace(/^www\./, "");
  const authorization = "Basic " + btoa(`${login}:${password}`);

  const requests = await Promise.allSettled([
    perLanguage(languages, "/v3/dataforseo_labs/google/bulk_traffic_estimation/live", lang => ({
      targets: [target], location_name: location, language_code: lang,
      item_types: ["organic", "paid", "featured_snippet", "local_pack"],
    }), authorization, mergeTraffic),
    perLanguage(languages, "/v3/dataforseo_labs/google/ranked_keywords/live", lang => ({
      target, location_name: location, language_code: lang,
      item_types: ["organic", "featured_snippet", "local_pack"],
      ignore_synonyms: true,
      limit: 20,
      order_by: ["keyword_data.keyword_info.search_volume,desc"],
    }), authorization, mergeRanked),
    dataForSeoPost("/v3/backlinks/summary/live", {
      target,
      include_subdomains: true,
      include_indirect_links: true,
      exclude_internal_backlinks: true,
      backlinks_status_type: "live",
      rank_scale: "one_hundred",
      internal_list_limit: 10,
    }, authorization),
    // Une requête sans plateforme renvoie les plateformes prises en charge.
    // DataForSEO limite actuellement ChatGPT aux États-Unis et à l'anglais :
    // cette portée est exposée clairement dans le rapport, jamais confondue
    // avec l'indice technique de préparation IA calculé par Paparmane.
    dataForSeoPost("/v3/ai_optimization/llm_mentions/target_metrics_lite/live", {
      target: [{
        domain: target,
        search_filter: "include",
        search_scope: ["any"],
        include_subdomains: true,
      }],
      limit: 20,
    }, authorization),
    perLanguage(languages, "/v3/dataforseo_labs/google/competitors_domain/live", lang => ({
      target,
      location_name: location,
      language_code: lang,
      item_types: ["organic", "paid"],
      exclude_top_domains: true,
      ignore_synonyms: true,
      limit: 10,
    }), authorization, mergeCompetitors),
    perLanguage(languages, "/v3/dataforseo_labs/google/relevant_pages/live", lang => ({
      target,
      location_name: location,
      language_code: lang,
      item_types: ["organic", "featured_snippet", "local_pack"],
      historical_serp_mode: "live",
      ignore_synonyms: true,
      limit: 10,
      order_by: ["metrics.organic.etv,desc"],
    }), authorization, mergePages),
  ]);

  // Listes détaillées : les 100 domaines référents et les 100 backlinks les plus
  // forts (un lien par domaine, sinon un seul annuaire remplit tout le tableau).
  const [refDomainsRequest, backlinkListRequest] = await Promise.allSettled([
    dataForSeoPost("/v3/backlinks/referring_domains/live", {
      target,
      include_subdomains: true,
      include_indirect_links: true,
      exclude_internal_backlinks: true,
      backlinks_status_type: "live",
      rank_scale: "one_hundred",
      order_by: ["rank,desc"],
      limit: 100,
    }, authorization),
    dataForSeoPost("/v3/backlinks/backlinks/live", {
      target,
      mode: "one_per_domain",
      include_subdomains: true,
      include_indirect_links: true,
      exclude_internal_backlinks: true,
      backlinks_status_type: "live",
      rank_scale: "one_hundred",
      order_by: ["domain_from_rank,desc"],
      limit: 100,
    }, authorization),
  ]);
  const [trafficRequest, keywordRequest, backlinkRequest, aiRequest, competitorRequest, topPagesRequest] = requests;
  let traffic = trafficRequest.status === "fulfilled" ? trafficRequest.value : unavailableProviderResult(trafficRequest.reason);
  let strategicKeywords = keywordRequest.status === "fulfilled" ? keywordRequest.value : unavailableProviderResult(keywordRequest.reason);
  let backlinks = backlinkRequest.status === "fulfilled" ? backlinkRequest.value : unavailableProviderResult(backlinkRequest.reason);
  let aiMentions = aiRequest.status === "fulfilled" ? aiRequest.value : unavailableProviderResult(aiRequest.reason);
  let competitors = competitorRequest.status === "fulfilled" ? competitorRequest.value : unavailableProviderResult(competitorRequest.reason);
  let topPages = topPagesRequest.status === "fulfilled" ? topPagesRequest.value : unavailableProviderResult(topPagesRequest.reason);

  // Langues réellement mesurées : si l'anglais échoue, le rapport ne doit pas
  // prétendre l'avoir compté.
  const coveredLanguages = trafficRequest.status === "fulfilled" ? trafficRequest.value.languages || languages : languages;
  if (traffic.result) {
    const item = traffic.result.items?.[0] || traffic.result;
    const organic = item.metrics?.organic || item.organic || {};
    const paid = item.metrics?.paid || item.paid || {};
    traffic = {
      available: true,
      organic: Math.round(organic.etv ?? organic.estimated_traffic_volume ?? item.organic_etv ?? 0),
      paid: Math.round(paid.etv ?? paid.estimated_traffic_volume ?? item.paid_etv ?? 0),
      organicKeywords: organic.count ?? item.organic_count ?? null,
      paidKeywords: paid.count ?? item.paid_count ?? null,
      estimated: true,
      providerCostUsd: traffic.providerCostUsd,
    };
  } else if (traffic.available !== false) {
    traffic = { available: false, reason: "no_data", error: "Aucune estimation disponible pour ce domaine.", providerCostUsd: traffic.providerCostUsd };
  }

  if (strategicKeywords.result) {
    const items = Array.isArray(strategicKeywords.result.items) ? strategicKeywords.result.items : [];
    strategicKeywords = {
      available: true,
      totalCount: strategicKeywords.result.total_count ?? items.length,
      items: items.map(entry => {
        const keyword = entry.keyword_data || {};
        const info = keyword.keyword_info || {};
        const serp = entry.ranked_serp_element?.serp_item || {};
        return {
          keyword: keyword.keyword || entry.keyword || "",
          searchVolume: Math.round(info.search_volume ?? 0),
          cpc: info.cpc ?? null,
          competition: info.competition ?? null,
          rank: serp.rank_group ?? serp.rank_absolute ?? null,
          url: serp.url || serp.relative_url || "",
          estimatedVisits: Math.round(serp.etv ?? 0),
        };
      }).filter(item => item.keyword).slice(0, 20),
      providerCostUsd: strategicKeywords.providerCostUsd,
    };
  } else if (strategicKeywords.available !== false) {
    strategicKeywords = { available: true, totalCount: 0, items: [], providerCostUsd: strategicKeywords.providerCostUsd };
  }

  // Domaines référents et backlinks détaillés. Une liste en erreur n'empêche
  // pas le résumé ; elle est simplement absente du rapport.
  const listCost = [refDomainsRequest, backlinkListRequest].reduce((sum, r) => sum + Number((r.status === "fulfilled" ? r.value.providerCostUsd : r.reason?.providerCostUsd) || 0), 0);
  const cleanUrl = value => { try { const u = new URL(value); return /^https?:$/.test(u.protocol) ? u.href : ""; } catch { return ""; } };
  const referringDomainList = refDomainsRequest.status === "fulfilled" && Array.isArray(refDomainsRequest.value.result?.items)
    ? refDomainsRequest.value.result.items.map(d => ({
      domain: String(d.domain || ""),
      rank: d.rank ?? null,
      backlinks: Number(d.backlinks || 0),
      // Champ absent selon la version de l'API : on n'invente pas de chiffre.
      nofollow: d.backlinks_nofollow ?? d.referring_links_attributes?.nofollow ?? null,
      spamScore: d.backlinks_spam_score ?? null,
      firstSeen: String(d.first_seen || "").slice(0, 10),
    })).filter(d => d.domain)
    : null;
  const backlinkList = backlinkListRequest.status === "fulfilled" && Array.isArray(backlinkListRequest.value.result?.items)
    ? backlinkListRequest.value.result.items.map(b => ({
      from: cleanUrl(b.url_from),
      domainFrom: String(b.domain_from || ""),
      to: cleanUrl(b.url_to),
      anchor: String(b.anchor || "").slice(0, 160),
      dofollow: b.dofollow !== false,
      domainRank: b.domain_from_rank ?? null,
      type: String(b.item_type || ""),
      firstSeen: String(b.first_seen || "").slice(0, 10),
    })).filter(b => b.from)
    : null;
  if (backlinks.result) {
    const item = backlinks.result.items?.[0] || backlinks.result;
    backlinks = {
      referringDomainList,
      backlinkList,
      listsCostUsd: listCost,
      available: true,
      rank: item.rank ?? null,
      backlinks: item.backlinks ?? 0,
      referringDomains: item.referring_domains ?? 0,
      referringMainDomains: item.referring_main_domains ?? 0,
      referringPages: item.referring_pages ?? 0,
      nofollow: item.backlinks_nofollow ?? 0,
      brokenBacklinks: item.broken_backlinks ?? 0,
      spamScore: item.backlinks_spam_score ?? null,
      providerCostUsd: backlinks.providerCostUsd,
    };
  } else if (backlinks.available !== false) {
    backlinks = { available: true, rank: 0, backlinks: 0, referringDomains: 0, referringMainDomains: 0, referringPages: 0, nofollow: 0, brokenBacklinks: 0, spamScore: null, providerCostUsd: backlinks.providerCostUsd };
  }

  // Règle d'honnêteté : ne JAMAIS afficher « 0 mention » quand rien n'a pu être
  // mesuré. Un zéro fabriqué se lit « vous êtes invisible dans les IA », ce qui
  // est une affirmation que l'outil n'a pas les moyens de faire. DataForSEO
  // limite aujourd'hui ChatGPT aux États-Unis et à l'anglais : pour une PME
  // québécoise, l'absence de couverture est le cas NORMAL, pas un résultat.
  if (aiMentions.result) {
    const items = Array.isArray(aiMentions.result.items) ? aiMentions.result.items : [];
    const platforms = items.map(item => ({
      platform: item.platform || "inconnue",
      location: item.location_name || marketName(item.location),
      language: LANGUAGE_NAMES[String(item.language || "").toLowerCase()] || item.language || "langue disponible",
      mentions: Number(item.metrics?.mentions ?? item.mentions ?? 0),
      aiSearchVolume: Number(item.metrics?.ai_search_volume ?? item.ai_search_volume ?? 0),
    }));
    platforms.sort((a, b) => b.mentions - a.mentions);
    const scope = [...new Set(platforms.map(item => item.location))].join(", ");
    if (!platforms.length) {
      // La requête a abouti, mais la base ne couvre pas ce domaine pour ce
      // marché. Ce n'est pas un zéro : c'est une absence de mesure.
      aiMentions = {
        available: false,
        measured: false,
        reason: "provider_no_coverage",
        error: "Aucune couverture DataForSEO pour ce domaine — la mesure de mentions IA est limitée aux États-Unis et à l'anglais.",
        providerCostUsd: aiMentions.providerCostUsd,
      };
    } else {
      aiMentions = {
        available: true,
        measured: true,
        mentions: platforms.reduce((sum, item) => sum + item.mentions, 0),
        aiSearchVolume: platforms.reduce((sum, item) => sum + item.aiSearchVolume, 0),
        platforms,
        scope: scope || "Portée DataForSEO disponible",
        databaseMeasurement: true,
        providerCostUsd: aiMentions.providerCostUsd,
      };
    }
  } else if (aiMentions.available !== false) {
    // Réponse vide du fournisseur : on ne prétend rien avoir mesuré.
    aiMentions = {
      available: false,
      measured: false,
      reason: "provider_empty_response",
      error: "La source n'a retourné aucune donnée de mentions IA pour ce domaine.",
      providerCostUsd: aiMentions.providerCostUsd,
    };
  }

  if (competitors.result) {
    const items = Array.isArray(competitors.result.items) ? competitors.result.items : [];
    competitors = {
      available: true,
      totalCount: competitors.result.total_count ?? items.length,
      items: items.filter(item => item.domain && item.domain.replace(/^www\./, "") !== target).map(item => {
        const organic = item.full_domain_metrics?.organic || {};
        const paid = item.full_domain_metrics?.paid || {};
        const sharedTarget = item.metrics?.organic || {};
        const sharedCompetitor = item.competitor_metrics?.organic || {};
        return {
          domain: item.domain,
          intersections: Number(item.intersections || 0),
          averagePosition: item.avg_position == null ? null : Number(item.avg_position),
          organicKeywords: Number(organic.count || 0),
          organicTraffic: Math.round(organic.etv || 0),
          paidKeywords: Number(paid.count || 0),
          paidTraffic: Math.round(paid.etv || 0),
          targetSharedTraffic: Math.round(sharedTarget.etv || 0),
          competitorSharedTraffic: Math.round(sharedCompetitor.etv || 0),
        };
      }).slice(0, 10),
      weeklyData: true,
      providerCostUsd: competitors.providerCostUsd,
    };
  } else if (competitors.available !== false) {
    competitors = { available: true, totalCount: 0, items: [], weeklyData: true, providerCostUsd: competitors.providerCostUsd };
  }

  if (topPages.result) {
    const items = Array.isArray(topPages.result.items) ? topPages.result.items : [];
    topPages = {
      available: true,
      totalCount: topPages.result.total_count ?? items.length,
      items: items.map(item => {
        const organic = item.metrics?.organic || {};
        return {
          url: item.page_address || "",
          organicKeywords: Number(organic.count || 0),
          organicTraffic: Math.round(organic.etv || 0),
          estimatedTrafficValueUsd: Number(organic.estimated_paid_traffic_cost || 0),
          top3Keywords: Number(organic.pos_1 || 0) + Number(organic.pos_2_3 || 0),
          top10Keywords: Number(organic.pos_1 || 0) + Number(organic.pos_2_3 || 0) + Number(organic.pos_4_10 || 0),
          positionsUp: Number(organic.is_up || 0),
          positionsDown: Number(organic.is_down || 0),
          newPositions: Number(organic.is_new || 0),
        };
      }).filter(item => item.url).slice(0, 10),
      weeklyData: true,
      providerCostUsd: topPages.providerCostUsd,
    };
  } else if (topPages.available !== false) {
    topPages = { available: true, totalCount: 0, items: [], weeklyData: true, providerCostUsd: topPages.providerCostUsd };
  }

  const sections = [traffic, strategicKeywords, backlinks, aiMentions, competitors, topPages];
  const providerCostUsd = sections.reduce((sum, section) => sum + Number(section.providerCostUsd || 0), 0) + listCost;
  return {
    configured: true,
    available: traffic.available,
    source: "DataForSEO",
    target,
    location,
    language: coveredLanguages.join(","),
    languages: coveredLanguages,
    organic: traffic.organic ?? 0,
    paid: traffic.paid ?? 0,
    organicKeywords: traffic.organicKeywords ?? null,
    paidKeywords: traffic.paidKeywords ?? null,
    estimated: true,
    reason: traffic.reason,
    error: traffic.error,
    strategicKeywords,
    backlinks,
    aiMentions,
    competitors,
    topPages,
    providerCostUsd: Number(providerCostUsd.toFixed(6)),
    providerCosts: {
      traffic: traffic.providerCostUsd || 0,
      strategicKeywords: strategicKeywords.providerCostUsd || 0,
      backlinks: (backlinks.providerCostUsd || 0) + listCost,
      aiMentions: aiMentions.providerCostUsd || 0,
      competitors: competitors.providerCostUsd || 0,
      topPages: topPages.providerCostUsd || 0,
    },
  };
}

async function keywordGapIntelligence(site, competitor, location = "Canada", language = "fr") {
  const login = process.env.DATAFORSEO_LOGIN;
  const password = process.env.DATAFORSEO_PASSWORD;
  if (!login || !password) return {
    configured: false,
    available: false,
    reason: "provider_credentials_missing",
    error: "Les identifiants DataForSEO ne sont pas configurés sur le serveur.",
  };
  const target = new URL(site).hostname.replace(/^www\./, "");
  const competitorUrl = /^https?:\/\//i.test(competitor) ? competitor : "https://" + competitor;
  if (!isSafeUrl(competitorUrl)) return {
    configured: true,
    available: false,
    reason: "invalid_competitor",
    error: "Le domaine concurrent est invalide.",
  };
  const competitorDomain = new URL(competitorUrl).hostname.replace(/^www\./, "");
  if (competitorDomain === target) return {
    configured: true,
    available: false,
    reason: "same_domain",
    error: "Le concurrent doit être différent du site analysé.",
  };
  const authorization = "Basic " + btoa(`${login}:${password}`);
  const languages = parseLanguages(language);
  let response;
  try {
    // target1 = concurrent, target2 = client, intersections=false : mots-clés
    // où le concurrent est présent et le client absent. Une requête par langue.
    response = await perLanguage(languages, "/v3/dataforseo_labs/google/domain_intersection/live", lang => ({
      target1: competitorDomain,
      target2: target,
      location_name: location,
      language_code: lang,
      intersections: false,
      item_types: ["organic", "featured_snippet", "local_pack"],
      limit: 25,
      order_by: ["keyword_data.keyword_info.search_volume,desc"],
    }), authorization, results => ({
      total_count: results.reduce((sum, r) => sum + num(r.total_count), 0),
      items: results.flatMap(r => r.items || []).sort((a, b) => num(b.keyword_data?.keyword_info?.search_volume) - num(a.keyword_data?.keyword_info?.search_volume)).slice(0, 25),
    }), 12000);
  } catch (error) {
    return { configured: true, target, competitor: competitorDomain, ...unavailableProviderResult(error) };
  }
  const result = response.result;
  const items = Array.isArray(result?.items) ? result.items : [];
  return {
    configured: true,
    available: true,
    source: "DataForSEO",
    target,
    competitor: competitorDomain,
    location,
    language: languages.join(","),
    totalCount: result?.total_count ?? items.length,
    items: items.map(entry => {
      const keyword = entry.keyword_data || {};
      const info = keyword.keyword_info || {};
      const serp = entry.first_domain_serp_element?.serp_item || entry.first_domain_serp_element || {};
      return {
        keyword: keyword.keyword || entry.keyword || "",
        searchVolume: Math.round(info.search_volume || 0),
        cpc: info.cpc ?? null,
        competition: info.competition ?? null,
        competitorRank: serp.rank_group ?? serp.rank_absolute ?? null,
        competitorUrl: serp.url || serp.relative_url || "",
        competitorVisits: Math.round(serp.etv || 0),
      };
    }).filter(item => item.keyword),
    estimated: true,
    weeklyData: true,
    providerCostUsd: response.providerCostUsd || 0,
  };
}

// ---------- GOOGLE SEARCH CONSOLE (compte de service, lecture seule) ----------
// Le client ajoute l'adresse du compte de service comme utilisateur de sa
// propriété Search Console ; l'outil lit alors ses vraies données Google.
function gscCredentials() {
  const raw = process.env.GSC_SERVICE_ACCOUNT_JSON;
  if (raw) {
    try { const j = JSON.parse(raw); if (j.client_email && j.private_key) return { email: j.client_email, key: j.private_key }; } catch { /* format invalide : essayer les variables séparées */ }
  }
  const email = process.env.GSC_CLIENT_EMAIL, key = (process.env.GSC_PRIVATE_KEY || "").replace(/\\n/g, "\n");
  return email && key ? { email, key } : null;
}
const base64url = value => Buffer.from(value).toString("base64").replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");
let gscTokenCache = null;
async function gscAccessToken(creds) {
  if (gscTokenCache && gscTokenCache.exp > Date.now() + 60000) return gscTokenCache.token;
  const now = Math.floor(Date.now() / 1000);
  const header = base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claims = base64url(JSON.stringify({ iss: creds.email, scope: "https://www.googleapis.com/auth/webmasters.readonly", aud: "https://oauth2.googleapis.com/token", iat: now, exp: now + 3600 }));
  const signer = createSign("RSA-SHA256");
  signer.update(header + "." + claims);
  const assertion = header + "." + claims + "." + signer.sign(creds.key, "base64url");
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion }),
    signal: AbortSignal.timeout(6000),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.access_token) {
    const error = new Error(data.error_description || data.error || "Jeton Google refusé");
    error.reason = "gsc_auth";
    throw error;
  }
  gscTokenCache = { token: data.access_token, exp: Date.now() + (Number(data.expires_in) || 3600) * 1000 };
  return gscTokenCache.token;
}
async function gscFetch(token, path, body) {
  const res = await fetch("https://www.googleapis.com/webmasters/v3" + path, {
    method: body ? "POST" : "GET",
    headers: { Authorization: "Bearer " + token, ...(body ? { "Content-Type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(6500),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) { const error = new Error(data.error?.message || ("Erreur " + res.status)); error.status = res.status; throw error; }
  return data;
}
const isoDay = date => date.toISOString().slice(0, 10);
// Jeton + propriété Search Console du site : partagé par les trois lectures.
async function gscResolve(site) {
  const creds = gscCredentials();
  if (!creds) return { fail: { configured: false, available: false, reason: "gsc_not_configured" } };
  const host = new URL(site).hostname.replace(/^www\./i, "").toLowerCase();
  let token;
  try { token = await gscAccessToken(creds); }
  catch (error) { return { fail: { configured: true, available: false, reason: "gsc_auth", error: error.message, serviceAccountEmail: creds.email } }; }
  let sites;
  try { sites = (await gscFetch(token, "/sites")).siteEntry || []; }
  catch (error) { return { fail: { configured: true, available: false, reason: "gsc_error", error: error.message, serviceAccountEmail: creds.email } }; }
  const usable = sites.filter(entry => entry.permissionLevel && entry.permissionLevel !== "siteUnverifiedUser");
  const candidates = ["sc-domain:" + host, `https://${host}/`, `https://www.${host}/`, `http://${host}/`, `http://www.${host}/`];
  const property = candidates.map(c => usable.find(entry => String(entry.siteUrl).toLowerCase() === c)).find(Boolean);
  if (!property) return { fail: { configured: true, available: false, reason: "gsc_no_access", serviceAccountEmail: creds.email, properties: usable.length } };
  return { creds, token, property };
}
const gscWindow = (days = 90) => {
  const end = new Date(); end.setUTCDate(end.getUTCDate() - 3);
  const start = new Date(end); start.setUTCDate(start.getUTCDate() - (days - 1));
  return { start, end };
};
// Lecture profonde : jusqu'à 1000 recherches (au lieu de 25) et les couples
// recherche + page, pour les mots-clés visés, les recherches proches de la
// page 1 et les recherches où Google a affiché plusieurs pages.
async function searchConsoleDeep(site) {
  const r = await gscResolve(site);
  if (r.fail) return r.fail;
  const { token, property } = r;
  const { start, end } = gscWindow(90);
  const encoded = encodeURIComponent(property.siteUrl);
  const query = (dimensions, rowLimit) => gscFetch(token, `/sites/${encoded}/searchAnalytics/query`, { startDate: isoDay(start), endDate: isoDay(end), dimensions, rowLimit, type: "web", dataState: "final" });
  const [queries, pairs] = await Promise.allSettled([query(["query"], 1000), query(["query", "page"], 2500)]);
  if (queries.status !== "fulfilled") return { configured: true, available: false, reason: "gsc_error", error: queries.reason?.message || "Lecture impossible", property: property.siteUrl };
  const byQuery = new Map();
  for (const row of pairs.status === "fulfilled" ? (pairs.value.rows || []) : []) {
    const q = String(row.keys?.[0] || ""), u = String(row.keys?.[1] || "");
    if (!q || !u) continue;
    (byQuery.get(q) || byQuery.set(q, []).get(q)).push({ url: u, clicks: Math.round(row.clicks || 0), impressions: Math.round(row.impressions || 0), position: row.position == null ? null : Number(row.position) });
  }
  for (const list of byQuery.values()) list.sort((a, b) => b.impressions - a.impressions);
  const rows = (queries.value.rows || []).map(row => {
    const q = String(row.keys?.[0] || "");
    return { query: q, clicks: Math.round(row.clicks || 0), impressions: Math.round(row.impressions || 0), position: row.position == null ? null : Number(row.position), url: byQuery.get(q)?.[0]?.url || "" };
  }).filter(x => x.query);
  // Plusieurs pages affichées pour une même recherche : fait mesuré, pas un verdict.
  const multi = [...byQuery.entries()].map(([q, list]) => ({ query: q, pages: list.filter(p => p.impressions >= 5).slice(0, 4) }))
    .filter(x => x.pages.length >= 2).sort((a, b) => b.pages[1].impressions - a.pages[1].impressions).slice(0, 60);
  return { configured: true, available: true, property: property.siteUrl, period: { start: isoDay(start), end: isoDay(end), days: 90 },
    queries: rows, sampled: rows.length, pairsAvailable: pairs.status === "fulfilled", multi,
    // Toutes les pages que Google a affichées au moins une fois : elles sont indexées.
    pagesSeen: [...new Set([...byQuery.values()].flat().filter(x => x.impressions > 0).map(x => x.url))].slice(0, 1000) };
}
// Inspection d'index : Google dit lui-même si la page est indexée, et sinon
// pourquoi. Trois adresses par appel au plus ; un refus reste « non vérifié ».
async function searchConsoleInspect(site, urls) {
  const r = await gscResolve(site);
  if (r.fail) return r.fail;
  const { token, property } = r;
  const list = [...new Set((urls || []).map(String).filter(isSafeUrl))].slice(0, 3);
  const results = await Promise.all(list.map(async url => {
    try {
      const res = await fetch("https://searchconsole.googleapis.com/v1/urlInspection/index:inspect", {
        method: "POST", headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
        body: JSON.stringify({ inspectionUrl: url, siteUrl: property.siteUrl, languageCode: "fr-CA" }),
        signal: AbortSignal.timeout(7500),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) return { url, ok: false, status: res.status, reason: res.status === 403 ? "inspect_forbidden" : res.status === 429 ? "inspect_quota" : "inspect_error", error: String(data.error?.message || ("Erreur " + res.status)).slice(0, 200) };
      const x = data.inspectionResult?.indexStatusResult || {};
      return { url, ok: true, verdict: String(x.verdict || ""), coverage: String(x.coverageState || ""), indexing: String(x.indexingState || ""), robots: String(x.robotsTxtState || ""), fetch: String(x.pageFetchState || ""),
        googleCanonical: String(x.googleCanonical || ""), userCanonical: String(x.userCanonical || ""), lastCrawl: String(x.lastCrawlTime || "").slice(0, 10) };
    } catch (error) { return { url, ok: false, reason: error?.name === "TimeoutError" ? "inspect_timeout" : "inspect_error", error: error?.message || "Erreur" }; }
  }));
  return { configured: true, available: true, property: property.siteUrl, permission: property.permissionLevel, results };
}
async function searchConsoleIntelligence(site, { days = 90, lite = false } = {}) {
  const resolved = await gscResolve(site);
  if (resolved.fail) return resolved.fail;
  const { creds, token, property } = resolved;

  // Google publie avec deux à trois jours de retard : fenêtre de 90 jours
  // close trois jours avant aujourd'hui, comparée aux 90 jours précédents.
  const end = new Date(); end.setUTCDate(end.getUTCDate() - 3);
  const span = Math.max(7, Math.min(480, Number(days) || 90));
  const start = new Date(end); start.setUTCDate(start.getUTCDate() - (span - 1));
  const prevEnd = new Date(start); prevEnd.setUTCDate(prevEnd.getUTCDate() - 1);
  const prevStart = new Date(prevEnd); prevStart.setUTCDate(prevStart.getUTCDate() - (span - 1));
  const encoded = encodeURIComponent(property.siteUrl);
  const query = (dimensions, rowLimit, from = start, to = end) => gscFetch(token, `/sites/${encoded}/searchAnalytics/query`, { startDate: isoDay(from), endDate: isoDay(to), dimensions, rowLimit, type: "web", dataState: "final" });
  const [totals, previous, queries, pages, devices, countries, sitemaps] = await Promise.allSettled(lite
    ? [query([], 1), query([], 1, prevStart, prevEnd), query(["query"], 10)]
    : [query([], 1), query([], 1, prevStart, prevEnd), query(["query"], 25), query(["page"], 15), query(["device"], 3), query(["country"], 5), gscFetch(token, `/sites/${encoded}/sitemaps`)]);
  const row = r => r?.status === "fulfilled" ? (r.value.rows?.[0] || {}) : null;
  const rows = r => r?.status === "fulfilled" ? (r.value.rows || []) : [];
  const metrics = x => x ? { clicks: Math.round(x.clicks || 0), impressions: Math.round(x.impressions || 0), ctr: Number(x.ctr || 0), position: x.position == null ? null : Number(x.position) } : null;
  if (totals.status !== "fulfilled") return { configured: true, available: false, reason: "gsc_error", error: totals.reason?.message || "Lecture impossible", serviceAccountEmail: creds.email, property: property.siteUrl };
  return {
    configured: true,
    available: true,
    source: "Google Search Console",
    property: property.siteUrl,
    permission: property.permissionLevel,
    period: { start: isoDay(start), end: isoDay(end), days: span },
    totals: metrics(row(totals)) || { clicks: 0, impressions: 0, ctr: 0, position: null },
    previous: metrics(row(previous)),
    queries: rows(queries).map(r => ({ query: String(r.keys?.[0] || ""), ...metrics(r) })).filter(r => r.query),
    pages: rows(pages).map(r => ({ url: String(r.keys?.[0] || ""), ...metrics(r) })).filter(r => r.url),
    devices: rows(devices).map(r => ({ device: String(r.keys?.[0] || "").toLowerCase(), ...metrics(r) })),
    countries: rows(countries).map(r => ({ country: String(r.keys?.[0] || "").toUpperCase(), ...metrics(r) })),
    sitemaps: sitemaps?.status === "fulfilled" ? (sitemaps.value.sitemap || []).map(entry => ({
      path: String(entry.path || ""),
      lastSubmitted: String(entry.lastSubmitted || "").slice(0, 10),
      lastDownloaded: String(entry.lastDownloaded || "").slice(0, 10),
      isPending: !!entry.isPending,
      errors: Number(entry.errors || 0),
      warnings: Number(entry.warnings || 0),
      submitted: (entry.contents || []).reduce((sum, c) => sum + Number(c.submitted || 0), 0),
      indexed: (entry.contents || []).reduce((sum, c) => sum + Number(c.indexed || 0), 0),
    })) : null,
  };
}

// ---------- GTMETRIX (facultatif : clé API GTMETRIX_API_KEY) ----------
// Un test dure 30 à 90 s : le client le lance puis interroge l'état.
async function gtmetrixRequest(path, { method = "GET", body } = {}) {
  const key = process.env.GTMETRIX_API_KEY;
  const res = await fetch("https://gtmetrix.com/api/2.0" + path, {
    method,
    headers: { Authorization: "Basic " + btoa(key + ":"), ...(body ? { "Content-Type": "application/vnd.api+json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    redirect: "follow",
    signal: AbortSignal.timeout(8000),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok && res.status !== 202) {
    const error = new Error(data.errors?.[0]?.detail || data.errors?.[0]?.title || ("Erreur GTmetrix " + res.status));
    error.status = res.status;
    throw error;
  }
  return { status: res.status, data, creditsLeft: res.headers.get("x-credits-left") };
}
async function gtmetrix(action, { url, id }) {
  if (!process.env.GTMETRIX_API_KEY) return { configured: false, available: false, reason: "gtmetrix_not_configured" };
  try {
    if (action === "start") {
      const { data, creditsLeft } = await gtmetrixRequest("/tests", { method: "POST", body: { data: { type: "test", attributes: { url, report: "lighthouse" } } } });
      return { configured: true, state: data.data?.attributes?.state || "queued", id: String(data.data?.id || ""), creditsLeft };
    }
    if (!/^[A-Za-z0-9_-]{4,64}$/.test(String(id || ""))) return { configured: true, available: false, reason: "invalid_id" };
    const { data, creditsLeft } = await gtmetrixRequest("/tests/" + id);
    const node = data.data || {};
    if (node.type === "report") {
      const a = node.attributes || {};
      return {
        configured: true, available: true, state: "completed", id, creditsLeft,
        grade: a.gtmetrix_grade || null,
        performance: a.performance_score ?? null,
        structure: a.structure_score ?? null,
        lcp: a.largest_contentful_paint ?? null,
        tbt: a.total_blocking_time ?? null,
        cls: a.cumulative_layout_shift ?? null,
        fcp: a.first_contentful_paint ?? null,
        ttfb: a.time_to_first_byte ?? null,
        speedIndex: a.speed_index ?? null,
        fullyLoaded: a.fully_loaded_time ?? null,
        pageBytes: a.page_bytes ?? null,
        pageRequests: a.page_requests ?? null,
        reportUrl: String(data.links?.report_url || "").startsWith("https://gtmetrix.com/") ? data.links.report_url : "",
        location: a.location ?? null,
        browser: a.browser ?? null,
      };
    }
    const a = node.attributes || {};
    if (a.state === "error") return { configured: true, available: false, state: "error", id, error: a.error || "Test GTmetrix en erreur" };
    return { configured: true, state: a.state || "queued", id, creditsLeft };
  } catch (error) {
    return { configured: true, available: false, reason: error.status === 401 || error.status === 403 ? "gtmetrix_unauthorized" : error.status === 402 ? "gtmetrix_no_credits" : "gtmetrix_error", error: error.message };
  }
}

// ---------- FICHE GOOGLE (Places API, facultatif : GOOGLE_PLACES_API_KEY) ----------
// On ne retient une fiche que si son site web est celui audité : un simple
// nom semblable ne prouve rien.
// Cause exacte d'un refus de Google, en clair, avec la correction à faire.
function googleRefusal(data, status, key, apiLabel, envName) {
  const info = (data?.error?.details || []).find(d => d && d.reason) || {};
  const code = String(info.reason || data?.error?.status || "");
  const meta = info.metadata || {};
  const CAUSES = {
    API_KEY_SERVICE_BLOCKED: `la clé n'autorise pas « ${apiLabel} » : dans Google Cloud → Identifiants → la clé → Restrictions relatives aux API, cocher « ${apiLabel} » puis Enregistrer`,
    API_KEY_HTTP_REFERRER_BLOCKED: "la clé est limitée à des sites web : dans Google Cloud → Identifiants → la clé → Restrictions relatives aux applications, choisir « Aucun »",
    API_KEY_IP_ADDRESS_BLOCKED: "la clé est limitée à des adresses IP : dans Google Cloud → Identifiants → la clé → Restrictions relatives aux applications, choisir « Aucun »",
    API_KEY_ANDROID_APP_BLOCKED: "la clé est limitée à une application Android : choisir « Aucun » dans les restrictions d'application",
    API_KEY_IOS_APP_BLOCKED: "la clé est limitée à une application iOS : choisir « Aucun » dans les restrictions d'application",
    SERVICE_DISABLED: `« ${apiLabel} » n'est pas activée dans le projet de la clé : Google Cloud → Bibliothèque → ${apiLabel} → Activer`,
    BILLING_DISABLED: "la facturation n'est pas active pour le projet de la clé : Google Cloud → Facturation → associer ou activer le compte",
    API_KEY_INVALID: `la clé enregistrée dans Netlify (${envName}) n'existe pas ou a été supprimée : y coller la clé actuelle, puis redéployer`,
    RATE_LIMIT_EXCEEDED: "quota de requêtes dépassé pour cette clé",
    CONSUMER_INVALID: "le projet Google Cloud de la clé est fermé ou invalide",
  };
  const project = String(meta.consumer || "").replace(/^projects\//, "");
  const error = (CAUSES[code] || data?.error?.message || ("Erreur " + status))
    + (code ? " [code Google : " + code + (meta.service ? " · " + meta.service : "") + (project ? " · projet " + project : "") + "]" : "")
    + " · clé utilisée : …" + String(key).slice(-4);
  return { code, error };
}

async function placesLookup(query, domain) {
  const key = process.env.GOOGLE_PLACES_API_KEY;
  if (!key) return { configured: false, available: false, reason: "places_not_configured" };
  const host = value => { try { return new URL(value).hostname.replace(/^www\./i, "").toLowerCase(); } catch { return ""; } };
  try {
    const res = await fetch("https://places.googleapis.com/v1/places:searchText", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Goog-Api-Key": key, "X-Goog-FieldMask": "places.id,places.displayName,places.formattedAddress,places.nationalPhoneNumber,places.websiteUri,places.rating,places.userRatingCount,places.googleMapsUri,places.businessStatus" },
      body: JSON.stringify({ textQuery: String(query).slice(0, 120), languageCode: "fr-CA", regionCode: "CA", maxResultCount: 5 }),
      signal: AbortSignal.timeout(6000),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      // Google joint un code précis à son refus (ErrorInfo.reason) : c'est lui
      // qui dit quoi corriger, pas la phrase générale « permission refusée ».
      const { code, error } = googleRefusal(data, res.status, key, "Places API (New)", "GOOGLE_PLACES_API_KEY");
      // Refus sans code précis : l'outil refait la même recherche en version
      // gratuite (identifiants seulement). Si elle passe, la clé est bonne et
      // c'est la facturation qui bloque les données payantes ; sinon c'est la clé.
      let verdict = "";
      if (res.status === 403 && (!code || code === "PERMISSION_DENIED")) {
        try {
          const probe = await fetch("https://places.googleapis.com/v1/places:searchText", {
            method: "POST",
            headers: { "Content-Type": "application/json", "X-Goog-Api-Key": key, "X-Goog-FieldMask": "places.id" },
            body: JSON.stringify({ textQuery: String(query).slice(0, 120), maxResultCount: 1 }),
            signal: AbortSignal.timeout(2500),
          });
          verdict = probe.ok
            ? " · DIAGNOSTIC : la clé est bonne (la recherche gratuite passe), mais Google refuse les données payantes (téléphone, adresse, avis). Cause la plus probable : le compte de facturation est encore en « essai gratuit ». Correction : Google Cloud → Facturation → activer le compte complet (bouton « Activer » ou « Mettre à niveau »)."
            : " · DIAGNOSTIC : Google refuse cette clé même pour une recherche gratuite. Correction : dans Google Cloud → Identifiants, vérifier que la clé affichée se termine par les mêmes quatre caractères ; sinon coller la bonne clé dans Netlify (GOOGLE_PLACES_API_KEY) et redéployer.";
        } catch { verdict = " · diagnostic non concluant (pas de réponse de Google au second essai)"; }
      }
      return { configured: true, available: false, reason: "places_error", code, error: error + verdict };
    }
    const places = (data.places || []).map(p => ({
      id: String(p.id || ""), name: String(p.displayName?.text || ""), address: String(p.formattedAddress || ""), phone: String(p.nationalPhoneNumber || ""),
      website: String(p.websiteUri || ""), rating: p.rating ?? null, reviews: Number(p.userRatingCount || 0),
      mapsUrl: /^https:\/\/(?:maps|www)\.google\.com\//i.test(p.googleMapsUri || "") ? p.googleMapsUri : "", status: String(p.businessStatus || ""),
    }));
    const match = places.find(p => host(p.website) === String(domain).toLowerCase()) || null;
    return { configured: true, available: true, query: String(query).slice(0, 120), match, candidates: places.slice(0, 3).map(p => ({ name: p.name, address: p.address, website: p.website })) };
  } catch (error) { return { configured: true, available: false, reason: "places_error", error: error.message }; }
}

// ---------- RÉSUMÉ RÉDIGÉ (Claude, facultatif : ANTHROPIC_API_KEY) ----------
// Le navigateur prépare un résumé par règles ; si la clé est présente, Claude
// le réécrit à partir des mêmes faits, jamais d'autres. Paparmane relit avant
// d'envoyer. La fonction Netlify a dix secondes : on s'arrête à neuf.
const SUMMARY_SYSTEM = `Tu rédiges pour Paparmane, studio créatif québécois, le résumé qui ouvre un rapport d'audit SEO remis à un client (souvent une PME). Tu reçois des faits en JSON : score, points forts, problèmes classés par gravité, actions prioritaires, parfois des données Google réelles ou une mesure de vitesse.
Écris exactement trois paragraphes en français du Québec, simple et direct, en vouvoyant le client. Pas de titre, pas de liste, pas de gras, pas de formule d'ouverture ni de signature.
Paragraphe 1 : où en est le site aujourd'hui (le score, ce qui va déjà bien).
Paragraphe 2 : ce qui le freine, les deux ou trois problèmes les plus importants, en expliquant concrètement ce que ça change pour ses clients ou pour Google.
Paragraphe 3 : par quoi commencer, trois actions dans l'ordre, avec l'ordre de grandeur de l'effort.
Utilise uniquement les faits fournis : n'invente ni chiffre, ni cause, ni résultat attendu. Si un fait manque, n'en parle pas. Entre 90 et 150 mots par paragraphe. Sépare les paragraphes par une ligne vide.`;
async function writeSummary(facts) {
  if (!process.env.ANTHROPIC_API_KEY) return { configured: false, available: false, reason: "summary_not_configured" };
  const payload = JSON.stringify(facts || {});
  if (payload.length > 16000) return { configured: true, available: false, reason: "summary_too_long" };
  try {
    const { default: Anthropic } = await import("@anthropic-ai/sdk");
    const client = new Anthropic({ timeout: 9000, maxRetries: 0 });
    const response = await client.beta.messages.create({
      model: "claude-opus-5-5",
      max_tokens: 1500,
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
      output_config: { effort: "low" },
      system: SUMMARY_SYSTEM,
      messages: [{ role: "user", content: payload }],
    });
    if (response.stop_reason === "refusal") return { configured: true, available: false, reason: "summary_refused" };
    const text = response.content.filter(block => block.type === "text").map(block => block.text).join("\n").trim();
    if (!text) return { configured: true, available: false, reason: "summary_empty" };
    return { configured: true, available: true, text, model: response.model, truncated: response.stop_reason === "max_tokens" };
  } catch (error) {
    const reason = error?.status === 401 ? "summary_unauthorized" : error?.status === 429 ? "summary_rate_limited" : /timeout|timed out|aborted/i.test(error?.message || "") ? "summary_timeout" : "summary_error";
    return { configured: true, available: false, reason, error: error?.message || String(error) };
  }
}

// ---------- CORRECTIONS PRÊTES À COLLER (Claude) ----------
// Titres et méta descriptions proposés à partir du texte réel de chaque page.
// Rien n'est inventé : pas de prix, de chiffre, de lieu ni de promesse absents
// de la page. Ce sont des propositions à relire, jamais publiées par l'outil.
const FIXES_SYSTEM = `Tu rédiges pour Paparmane, studio créatif québécois, des titres SEO et des méta descriptions prêts à coller dans WordPress.
Tu reçois un objet JSON : le nom du site, puis des pages avec leur adresse, leur titre actuel, leur H1, leur description actuelle, un extrait de leur texte et ce qui est demandé (titre, description ou les deux).
Règles strictes :
- Français du Québec, ton naturel, sans majuscules abusives ni point d'exclamation répété.
- N'utilise que ce que la page dit. N'invente aucun prix, chiffre, délai, lieu, récompense ni promesse. Si l'extrait ne permet pas de rédiger, renvoie null pour ce champ.
- Titre : 30 à 60 caractères, le sujet précis de la page en premier ; garde le nom de l'entreprise à la fin s'il figure dans le titre actuel.
- Description : 120 à 155 caractères, ce que la page offre concrètement, terminée par une invitation simple.
- Chaque titre et chaque description doivent être différents d'une page à l'autre.
Réponds uniquement par un tableau JSON, sans texte autour, de la forme [{"url":"…","title":"…" ou null,"description":"…" ou null}], dans le même ordre que les pages reçues.`;
async function writeFixes({ site = "", pages = [] } = {}) {
  if (!process.env.ANTHROPIC_API_KEY) return { configured: false, available: false, reason: "summary_not_configured" };
  const list = (Array.isArray(pages) ? pages : []).slice(0, 4).map(p => ({
    url: String(p.url || "").slice(0, 300), titre: String(p.title || "").slice(0, 200), h1: String(p.h1 || "").slice(0, 200),
    description: String(p.desc || "").slice(0, 400), extrait: String(p.excerpt || "").slice(0, 700),
    demande: [p.needTitle ? "titre" : "", p.needDesc ? "description" : ""].filter(Boolean),
  })).filter(p => p.url && p.demande.length);
  if (!list.length) return { configured: true, available: false, reason: "fixes_empty" };
  try {
    const { default: Anthropic } = await import("@anthropic-ai/sdk");
    const client = new Anthropic({ timeout: 9000, maxRetries: 0 });
    const response = await client.beta.messages.create({
      model: "claude-opus-5-5",
      max_tokens: 1500,
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
      output_config: { effort: "low" },
      system: FIXES_SYSTEM,
      messages: [{ role: "user", content: JSON.stringify({ site: String(site).slice(0, 120), pages: list }) }],
    });
    if (response.stop_reason === "refusal") return { configured: true, available: false, reason: "summary_refused" };
    const text = response.content.filter(block => block.type === "text").map(block => block.text).join("\n").trim();
    let parsed = null;
    try { parsed = JSON.parse(text.slice(text.indexOf("["), text.lastIndexOf("]") + 1)); } catch { parsed = null; }
    if (!Array.isArray(parsed)) return { configured: true, available: false, reason: "fixes_unreadable" };
    const clean = v => typeof v === "string" && v.trim() ? v.replace(/\s+/g, " ").trim().slice(0, 220) : null;
    const known = new Set(list.map(p => p.url));
    return { configured: true, available: true, model: response.model,
      fixes: parsed.filter(x => x && known.has(x.url)).map(x => ({ url: x.url, title: clean(x.title), description: clean(x.description) })) };
  } catch (error) {
    const reason = error?.status === 401 ? "summary_unauthorized" : error?.status === 429 ? "summary_rate_limited" : /timeout|timed out|aborted/i.test(error?.message || "") ? "summary_timeout" : "summary_error";
    return { configured: true, available: false, reason, error: error?.message || String(error) };
  }
}

// ---------- ÉTAT DES BRANCHEMENTS ----------
// Un appel léger et gratuit par service : dit en clair ce qui est actif, absent
// ou mal réglé, avec la correction à faire. Aucune clé n'est renvoyée.
async function healthCheck() {
  const guard = (label, fn) => Promise.race([
    fn().catch(error => ({ state: "erreur", detail: error?.message || "erreur" })),
    new Promise(resolve => setTimeout(() => resolve({ state: "erreur", detail: "pas de réponse en 7 secondes" }), 7000)),
  ]).then(r => ({ label, ...r }));
  const absent = (envName, usage) => ({ state: "absent", detail: "variable " + envName + " absente dans Netlify", fix: usage });
  const tail = v => "…" + String(v).slice(-4);
  const checks = [
    guard("Google PageSpeed (vitesse)", async () => {
      const key = process.env.PAGESPEED_API_KEY;
      if (!key) return absent("PAGESPEED_API_KEY", "sans clé, Google limite fortement les mesures de vitesse");
      // Adresse volontairement invalide : une clé valide répond « adresse invalide », pas « clé refusée ».
      const res = await fetch("https://www.googleapis.com/pagespeedonline/v5/runPagespeed?url=invalide&key=" + encodeURIComponent(key), { signal: AbortSignal.timeout(6000) });
      const data = await res.json().catch(() => ({}));
      const refused = (data.error?.details || []).some(d => /API_KEY|SERVICE_DISABLED|BILLING|CONSUMER/.test(d?.reason || "")) || /API key not valid/i.test(data.error?.message || "");
      return refused ? { state: "erreur", detail: googleRefusal(/API key not valid/i.test(data.error?.message || "") ? { error: { details: [{ reason: "API_KEY_INVALID" }] } } : data, res.status, key, "PageSpeed Insights API", "PAGESPEED_API_KEY").error }
        : { state: "ok", detail: "clé acceptée par Google · " + tail(key) };
    }),
    guard("Google Places (fiche locale)", async () => {
      const key = process.env.GOOGLE_PLACES_API_KEY;
      if (!key) return absent("GOOGLE_PLACES_API_KEY", "la fiche Google Business Profile ne sera pas comparée");
      const res = await fetch("https://places.googleapis.com/v1/places:searchText", { method: "POST",
        headers: { "Content-Type": "application/json", "X-Goog-Api-Key": key, "X-Goog-FieldMask": "places.id" },
        body: JSON.stringify({ textQuery: "Paparmane", maxResultCount: 1 }), signal: AbortSignal.timeout(6000) });
      const data = await res.json().catch(() => ({}));
      return res.ok ? { state: "ok", detail: "clé acceptée par Google · " + tail(key) }
        : { state: "erreur", detail: googleRefusal(data, res.status, key, "Places API (New)", "GOOGLE_PLACES_API_KEY").error };
    }),
    guard("Google Search Console (données réelles)", async () => {
      const creds = gscCredentials();
      if (!creds) return absent("GSC_SERVICE_ACCOUNT_JSON", "les vrais clics et recherches Google ne seront pas affichés");
      const token = await gscAccessToken(creds);
      const sites = (await gscFetch(token, "/sites")).siteEntry || [];
      const usable = sites.filter(e => e.permissionLevel && e.permissionLevel !== "siteUnverifiedUser").length;
      return { state: "ok", detail: usable + " propriété(s) accessible(s) · compte " + creds.email };
    }),
    guard("DataForSEO (marché, backlinks, positions)", async () => {
      const authorization = dfsAuth();
      if (!authorization) return absent("DATAFORSEO_LOGIN / DATAFORSEO_PASSWORD", "aucune estimation de marché, aucun backlink, aucune position Google");
      const res = await fetch("https://api.dataforseo.com/v3/appendix/user_data", { headers: { Authorization: authorization }, signal: AbortSignal.timeout(6000) });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || data.status_code !== 20000) return { state: "erreur", detail: res.status === 401 ? "identifiants refusés par DataForSEO" : (data.status_message || "Erreur " + res.status) };
      const balance = Number(data.tasks?.[0]?.result?.[0]?.money?.balance);
      return Number.isFinite(balance)
        ? { state: balance < 1 ? "erreur" : "ok", detail: "solde : " + balance.toFixed(2).replace(".", ",") + " $ US" + (balance < 1 ? " — ajouter des crédits" : "") }
        : { state: "ok", detail: "identifiants acceptés" };
    }),
    guard("Claude (résumé et corrections rédigés)", async () => {
      if (!process.env.ANTHROPIC_API_KEY) return absent("ANTHROPIC_API_KEY", "le résumé reste automatique et les corrections ne sont pas rédigées");
      const { default: Anthropic } = await import("@anthropic-ai/sdk");
      const client = new Anthropic({ timeout: 6000, maxRetries: 0 });
      try { await client.models.retrieve("claude-opus-5-5"); return { state: "ok", detail: "clé acceptée · " + tail(process.env.ANTHROPIC_API_KEY) }; }
      catch (error) {
        if (error instanceof Anthropic.AuthenticationError) return { state: "erreur", detail: "clé refusée ou expirée : en créer une nouvelle dans la console Anthropic et la coller dans Netlify" };
        if (error instanceof Anthropic.PermissionDeniedError) return { state: "erreur", detail: "clé sans accès à ce modèle" };
        throw error;
      }
    }),
    guard("Resend (courriels de veille)", async () => {
      const key = process.env.RESEND_API_KEY;
      if (!key) return absent("RESEND_API_KEY", "la veille mensuelle n'envoie aucun courriel");
      if (!process.env.VEILLE_EMAIL) return { state: "erreur", detail: "variable VEILLE_EMAIL absente : aucune adresse pour recevoir la veille" };
      const res = await fetch("https://api.resend.com/domains", { headers: { Authorization: "Bearer " + key }, signal: AbortSignal.timeout(6000) });
      const data = await res.json().catch(() => ({}));
      // Une clé limitée à l'envoi répond « restricted_api_key » : elle est valide.
      if (res.ok || data.name === "restricted_api_key") return { state: "ok", detail: "clé acceptée · envoi vers " + process.env.VEILLE_EMAIL };
      return { state: "erreur", detail: res.status === 401 || res.status === 403 ? "clé refusée par Resend" : (data.message || "Erreur " + res.status) };
    }),
    guard("GTmetrix (second avis sur la vitesse)", async () => {
      if (!process.env.GTMETRIX_API_KEY) return absent("GTMETRIX_API_KEY", "facultatif : PageSpeed suffit");
      const data = await gtmetrixRequest("/status");
      const credits = data?.data?.attributes?.api_credits;
      return { state: credits === 0 ? "erreur" : "ok", detail: credits == null ? "clé acceptée" : credits + " crédit(s) restant(s)" };
    }),
    guard("Historique en ligne (Netlify Blobs)", async () => { await historyStore(); return { state: "ok", detail: "stockage accessible" }; }),
  ];
  return { checkedAt: new Date().toISOString(), checks: await Promise.all(checks) };
}

// ---------- VEILLE MENSUELLE (Netlify Blobs + Resend) ----------
// Chaque client suivi est revérifié tous les 28 jours : accueil, plan de site,
// clics Google réels (si l'accès est accordé), comparés à la fois précédente ;
// un courriel résume ce qui a bougé. La fonction planifiée tourne chaque jour
// et traite les sites dus dans son budget de temps.
async function veilleStore() {
  const { getStore } = await import("@netlify/blobs");
  return getStore({ name: "veille", consistency: "strong" });
}
async function readWatchList(store) {
  const list = await store.get("sites", { type: "json" });
  return Array.isArray(list) ? list : [];
}
async function updateWatch(site, { clientName = "", enabled = true } = {}) {
  const store = await veilleStore();
  const list = await readWatchList(store);
  const key = historyKey(site);
  const existing = list.find(entry => entry.key === key);
  if (!enabled) {
    const next = list.filter(entry => entry.key !== key);
    await store.setJSON("sites", next);
    return next;
  }
  if (existing) { existing.clientName = String(clientName || existing.clientName || "").slice(0, 120); existing.enabled = true; }
  else list.push({ key, site: new URL(site).origin, clientName: String(clientName || "").slice(0, 120), enabled: true, addedAt: new Date().toISOString(), lastRun: null, last: null, previous: null });
  await store.setJSON("sites", list);
  return list;
}
async function veilleCheck(entry, timeout) {
  const origin = new URL(entry.site).origin;
  const t = Math.max(2000, Math.min(4500, timeout));
  const [home, sm, smi, gsc] = await Promise.all([
    grab(origin + "/", { asText: false, timeout: t }),
    readSitemap(origin + "/sitemap.xml", origin, { timeout: t }),
    readSitemap(origin + "/sitemap_index.xml", origin, { timeout: t }),
    gscCredentials() ? searchConsoleIntelligence(origin, { days: 28, lite: true }).catch(error => ({ configured: true, available: false, error: error.message })) : Promise.resolve({ configured: false, available: false }),
  ]);
  let lastAudit = null;
  try { lastAudit = (await readHistory(origin))[0] || null; } catch { lastAudit = null; }
  const found = sm.found ? sm : smi.found ? smi : null;
  return {
    at: new Date().toISOString(),
    homeStatus: home.status || 0,
    homeMs: home.elapsedMs || null,
    sitemap: found ? (found === sm ? "sitemap.xml" : "sitemap_index.xml") : (SITEMAP_ABSENT_OUTCOMES.has(sm.outcome) && SITEMAP_ABSENT_OUTCOMES.has(smi.outcome) ? "absent" : "non vérifiable"),
    sitemapEntries: found ? found.pages.length + found.sitemaps.length : null,
    gsc: gsc.available ? { clicks: gsc.totals.clicks, impressions: gsc.totals.impressions, position: gsc.totals.position, prevClicks: gsc.previous?.clicks ?? null, prevImpressions: gsc.previous?.impressions ?? null, topQueries: gsc.queries.slice(0, 5).map(q => ({ query: q.query, clicks: q.clicks })) } : { available: false, reason: gsc.reason || "gsc_unavailable" },
    lastAudit: lastAudit ? { date: lastAudit.date, global: lastAudit.global } : null,
  };
}
function veilleAlerts(r, prev) {
  const alerts = [];
  if (!r.homeStatus || r.homeStatus >= 400) alerts.push("L'accueil ne répond pas correctement (statut " + (r.homeStatus || "aucune réponse") + ").");
  if (r.sitemap === "absent" && prev && prev.sitemap !== "absent") alerts.push("Le plan de site a disparu (" + prev.sitemap + " avant).");
  if (prev?.sitemapEntries && r.sitemapEntries != null && r.sitemapEntries < prev.sitemapEntries * 0.7) alerts.push("Le plan de site a perdu des entrées : " + r.sitemapEntries + " contre " + prev.sitemapEntries + ".");
  if (r.gsc?.available !== false && r.gsc?.prevClicks >= 20 && r.gsc.clicks < r.gsc.prevClicks * 0.7) alerts.push("Clics Google en baisse de " + Math.round(100 - 100 * r.gsc.clicks / r.gsc.prevClicks) + " % sur 28 jours (" + r.gsc.clicks + " contre " + r.gsc.prevClicks + ").");
  if (r.gsc?.available !== false && prev?.gsc?.clicks >= 20 && r.gsc.clicks < prev.gsc.clicks * 0.7) alerts.push("Clics Google en baisse de " + Math.round(100 - 100 * r.gsc.clicks / prev.gsc.clicks) + " % depuis la veille précédente.");
  return alerts;
}
const escHtml = value => String(value ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
async function sendVeilleEmail(entry, r, prev) {
  const key = process.env.RESEND_API_KEY, to = process.env.VEILLE_EMAIL;
  if (!key || !to) throw new Error("RESEND_API_KEY ou VEILLE_EMAIL manquant");
  const host = new URL(entry.site).hostname.replace(/^www\./i, "");
  const alerts = veilleAlerts(r, prev);
  const good = r.gsc?.available !== false && r.gsc?.prevClicks >= 20 && r.gsc.clicks > r.gsc.prevClicks * 1.2 ? ["Clics Google en hausse de " + Math.round(100 * r.gsc.clicks / r.gsc.prevClicks - 100) + " % sur 28 jours."] : [];
  const subject = "Veille SEO — " + (entry.clientName || host) + " : " + (alerts.length ? alerts.length + " point(s) à regarder" : "rien d'anormal");
  const li = items => items.map(x => "<li>" + escHtml(x) + "</li>").join("");
  const html = `<div style="font-family:Inter,Arial,sans-serif;max-width:620px;color:#1c1b19">
    <p style="font-size:12px;color:#8a867f;margin:0 0 6px">Veille mensuelle Paparmane</p>
    <h2 style="margin:0 0 14px">${escHtml(entry.clientName || host)} <span style="font-weight:400;color:#8a867f">· ${escHtml(host)}</span></h2>
    ${alerts.length ? "<p><b>À regarder</b></p><ul>" + li(alerts) + "</ul>" : "<p>Rien d'anormal ce mois-ci.</p>"}
    ${good.length ? "<p><b>Bonne nouvelle</b></p><ul>" + li(good) + "</ul>" : ""}
    <p><b>État</b></p><ul>
      <li>Accueil : statut ${escHtml(r.homeStatus || "aucune réponse")}${r.homeMs ? " en " + escHtml(r.homeMs) + " ms" : ""}</li>
      <li>Plan de site : ${escHtml(r.sitemap)}${r.sitemapEntries != null ? " (" + escHtml(r.sitemapEntries) + " entrées)" : ""}</li>
      ${r.gsc?.available === false ? "<li>Search Console : " + escHtml(r.gsc.reason === "gsc_no_access" ? "accès non accordé par le client" : r.gsc.reason === "gsc_not_configured" ? "non configurée" : "indisponible") + "</li>"
        : "<li>Clics Google, 28 jours : " + escHtml(r.gsc.clicks) + (r.gsc.prevClicks != null ? " (28 jours précédents : " + escHtml(r.gsc.prevClicks) + ")" : "") + " · " + escHtml(r.gsc.impressions) + " impressions · position moyenne " + escHtml(r.gsc.position == null ? "—" : Number(r.gsc.position).toFixed(1)) + "</li>"
        + (r.gsc.topQueries?.length ? "<li>Recherches qui amènent le plus de clics : " + r.gsc.topQueries.map(q => escHtml(q.query) + " (" + escHtml(q.clicks) + ")").join(", ") + "</li>" : "")}
      ${r.lastAudit ? "<li>Dernier audit complet : " + escHtml(String(r.lastAudit.date).slice(0, 10)) + ", score " + escHtml(r.lastAudit.global) + "/100</li>" : "<li>Aucun audit complet enregistré en ligne pour ce site.</li>"}
    </ul>
    <p style="font-size:12px;color:#8a867f">La vitesse n'est pas mesurée par la veille. Pour un bilan complet, relancer l'audit dans l'outil : ${escHtml(process.env.URL || "https://paparmane.netlify.app")}/outil-seo.html</p>
  </div>`;
  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: "Bearer " + key, "Content-Type": "application/json" },
    body: JSON.stringify({ from: process.env.VEILLE_FROM || "Paparmane veille <onboarding@resend.dev>", to: [to], subject, html }),
    signal: AbortSignal.timeout(5000),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || data.error?.message || ("Resend " + res.status));
  return { id: data.id || null, subject, alerts };
}
async function runVeille({ force = false, budgetMs = 8000, only = "" } = {}) {
  const started = Date.now();
  const store = await veilleStore();
  const list = await readWatchList(store);
  const due = list.filter(entry => entry.enabled !== false && (!only || entry.key === only) && (force || !entry.lastRun || Date.now() - Date.parse(entry.lastRun) > 28 * 86400000))
    .sort((a, b) => String(a.lastRun || "").localeCompare(String(b.lastRun || "")));
  const checked = [];
  for (const entry of due) {
    const left = budgetMs - (Date.now() - started);
    if (left < 3500) break;
    const result = await veilleCheck(entry, left - 1500);
    entry.previous = entry.last || null;
    entry.last = result;
    entry.lastRun = result.at;
    try { entry.lastEmail = await sendVeilleEmail(entry, result, entry.previous); delete entry.lastEmailError; }
    catch (error) { entry.lastEmailError = error.message; }
    checked.push({ site: entry.site, clientName: entry.clientName, alerts: veilleAlerts(result, entry.previous), email: entry.lastEmail?.id ? "envoyé" : (entry.lastEmailError || "non envoyé"), result });
  }
  if (checked.length) await store.setJSON("sites", list);
  return { checked, remaining: due.length - checked.length, watched: list.length };
}

// ---------- HISTORIQUE (Netlify Blobs) ----------
// L'historique vivait dans le navigateur : un autre ordinateur ou un cache
// vidé faisait disparaître l'évolution. Il est maintenant conservé en ligne.
async function historyStore() {
  const { getStore } = await import("@netlify/blobs");
  return getStore({ name: "audits", consistency: "strong" });
}
const historyKey = site => new URL(site).hostname.replace(/^www\./i, "").toLowerCase();
function validSnapshot(x) {
  return x && typeof x === "object" && typeof x.date === "string" && !Number.isNaN(Date.parse(x.date))
    && Number.isFinite(x.global) && x.scores && typeof x.scores === "object" && Number.isFinite(x.pages)
    && typeof x.scoreVersion === "string" && typeof x.confidence === "string";
}
async function readHistory(site) {
  const store = await historyStore();
  const list = await store.get(historyKey(site), { type: "json" });
  return Array.isArray(list) ? list : [];
}
async function appendHistory(site, snapshot) {
  if (!validSnapshot(snapshot)) throw Object.assign(new Error("Instantané invalide."), { status: 400 });
  const store = await historyStore();
  const key = historyKey(site);
  const existing = await store.get(key, { type: "json" });
  const list = [snapshot, ...(Array.isArray(existing) ? existing : []).filter(h => h?.date !== snapshot.date)]
    .sort((a, b) => String(b.date).localeCompare(String(a.date))).slice(0, 24);
  await store.setJSON(key, list);
  return list;
}

// ---------- Point d'entrée ----------
export default async (req) => {
  const cors = {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, X-Paparmane-Key",
  };
  const json = (data, status = 200) => new Response(JSON.stringify(data), {
    status, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...cors },
  });

  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });

  try {
    const q = new URL(req.url).searchParams;
    const mode = q.get("mode");
    const accessKey = process.env.PAPARMANE_ACCESS_KEY;

    if (mode === "auth") {
      const supplied = req.headers.get("x-paparmane-key") || "";
      // Compatibilité temporaire tant que le secret serveur n'est pas configuré.
      return json({ ok: accessKey ? supplied === accessKey : supplied === "paparmane", configured: !!accessKey });
    }

    if (mode === "discover") {
      let site = (q.get("site") || "").trim();
      if (!/^https?:\/\//i.test(site)) site = "https://" + site;
      if (!isSafeUrl(site)) return json({ error: "Adresse invalide." }, 400);
      return json(await discover(site));
    }

    if (mode === "variants") {
      let site = (q.get("site") || "").trim();
      if (!/^https?:\/\//i.test(site)) site = "https://" + site;
      if (!isSafeUrl(site)) return json({ error: "Adresse invalide." }, 400);
      return json(await siteVariants(site));
    }

    if (mode === "sitemap") {
      const url = q.get("url") || "";
      const origin = q.get("origin") || "";
      if (!isSafeUrl(url) || !isSafeUrl(origin)) return json({ error: "Adresse de sitemap invalide." }, 400);
      const normalizedOrigin = new URL(origin).origin;
      const { locs, ...parsed } = await readSitemap(url, normalizedOrigin);
      return json(parsed);
    }

    if (mode === "traffic") {
      if (!accessKey) {
        return json({
          configured: false,
          available: false,
          reason: "server_protection_missing",
          error: "La protection privée du module trafic n'est pas configurée sur le serveur.",
        }, 503);
      }
      if (req.headers.get("x-paparmane-key") !== accessKey) {
        return json({
          configured: false,
          available: false,
          reason: "access_key_invalid",
          error: "Le code d'accès courant ne permet pas d'utiliser le module trafic.",
        }, 401);
      }
      let site = (q.get("site") || "").trim();
      if (!/^https?:\/\//i.test(site)) site = "https://" + site;
      if (!isSafeUrl(site)) return json({ error: "Adresse invalide." }, 400);
      return json(await externalIntelligence(site, q.get("location") || "Canada", q.get("language") || "fr"));
    }

    if (mode === "gap") {
      if (!accessKey) return json({
        configured: false,
        available: false,
        reason: "server_protection_missing",
        error: "La protection privée du module concurrentiel n'est pas configurée sur le serveur.",
      }, 503);
      if (req.headers.get("x-paparmane-key") !== accessKey) return json({
        configured: false,
        available: false,
        reason: "access_key_invalid",
        error: "Le code d'accès courant ne permet pas d'utiliser le module concurrentiel.",
      }, 401);
      let site = (q.get("site") || "").trim();
      if (!/^https?:\/\//i.test(site)) site = "https://" + site;
      if (!isSafeUrl(site)) return json({ error: "Adresse invalide." }, 400);
      return json(await keywordGapIntelligence(site, q.get("competitor") || "", q.get("location") || "Canada", q.get("language") || "fr"));
    }

    // Modules protégés par le code d'accès (comme trafic et gap).
    const guarded = ["config", "gsc", "gscinspect", "serp", "gtmetrix", "health", "fixes", "history", "places", "summary", "watch", "veille"].includes(mode);
    if (guarded) {
      if (!accessKey) return json({ configured: false, available: false, reason: "server_protection_missing", error: "La protection privée n'est pas configurée sur le serveur." }, 503);
      if (req.headers.get("x-paparmane-key") !== accessKey) return json({ configured: false, available: false, reason: "access_key_invalid", error: "Le code d'accès courant ne permet pas d'utiliser ce module." }, 401);
    }
    if (mode === "config") {
      // Ce que le navigateur a le droit de savoir : quels modules sont prêts.
      // La clé PageSpeed est publique par nature (restreinte au site dans Google Cloud).
      let history = false;
      try { await historyStore(); history = true; } catch { history = false; }
      const gsc = gscCredentials();
      return json({
        pagespeedKey: process.env.PAGESPEED_API_KEY || "",
        gtmetrix: !!process.env.GTMETRIX_API_KEY,
        searchConsole: { configured: !!gsc, email: gsc?.email || "" },
        serp: !!dfsAuth(),
        history,
        places: !!process.env.GOOGLE_PLACES_API_KEY,
        summary: !!process.env.ANTHROPIC_API_KEY,
        watch: history && !!process.env.RESEND_API_KEY && !!process.env.VEILLE_EMAIL,
        watchEmail: process.env.VEILLE_EMAIL || "",
      });
    }
    if (mode === "places") {
      const domain = String(q.get("domain") || "").toLowerCase().replace(/^www\./, "");
      if (!/^[a-z0-9.-]+\.[a-z]{2,}$/.test(domain)) return json({ error: "Domaine invalide." }, 400);
      return json(await placesLookup(q.get("q") || domain, domain));
    }
    if (mode === "health") return json(await healthCheck());
    if (mode === "fixes" && req.method === "POST") {
      const body = await req.json().catch(() => ({}));
      return json(await writeFixes({ site: body.site, pages: body.pages }));
    }
    if (mode === "summary" && req.method === "POST") {
      const body = await req.json().catch(() => ({}));
      return json(await writeSummary(body.facts && typeof body.facts === "object" ? body.facts : {}));
    }
    if (mode === "watch") {
      let site = (q.get("site") || "").trim();
      if (!/^https?:\/\//i.test(site)) site = "https://" + site;
      if (!isSafeUrl(site)) return json({ error: "Adresse invalide." }, 400);
      try {
        const list = req.method === "POST"
          ? await updateWatch(site, await req.json().catch(() => ({})))
          : await readWatchList(await veilleStore());
        const entry = list.find(item => item.key === historyKey(site)) || null;
        return json({ available: true, watched: !!entry, entry, count: list.length });
      } catch (error) { return json({ available: false, reason: "watch_unavailable", error: error?.message || "Veille indisponible." }); }
    }
    if (mode === "veille") {
      try { return json(await runVeille({ force: q.get("force") === "1", only: q.get("site") ? historyKey(/^https?:/i.test(q.get("site")) ? q.get("site") : "https://" + q.get("site")) : "" })); }
      catch (error) { return json({ available: false, reason: "veille_unavailable", error: error?.message || "Veille indisponible." }); }
    }
    if (mode === "gsc") {
      let site = (q.get("site") || "").trim();
      if (!/^https?:\/\//i.test(site)) site = "https://" + site;
      if (!isSafeUrl(site)) return json({ error: "Adresse invalide." }, 400);
      return json(q.get("deep") === "1" ? await searchConsoleDeep(site) : await searchConsoleIntelligence(site));
    }
    if (mode === "gscinspect" && req.method === "POST") {
      const body = await req.json().catch(() => ({}));
      let site = String(body.site || "").trim();
      if (!/^https?:\/\//i.test(site)) site = "https://" + site;
      if (!isSafeUrl(site)) return json({ error: "Adresse invalide." }, 400);
      return json(await searchConsoleInspect(site, Array.isArray(body.urls) ? body.urls : []));
    }
    if (mode === "serp" && req.method === "POST") {
      const body = await req.json().catch(() => ({}));
      if (q.get("action") === "post") return json(await serpPost({ keywords: Array.isArray(body.keywords) ? body.keywords : [], city: body.city || "", language: body.language || "fr" }));
      return json(await serpGet({ ids: Array.isArray(body.ids) ? body.ids : [], site: String(body.site || ""), phones: Array.isArray(body.phones) ? body.phones : [] }));
    }
    if (mode === "gtmetrix") {
      const url = q.get("url") || "";
      if (q.get("action") === "start" && !isSafeUrl(url)) return json({ error: "Adresse invalide." }, 400);
      return json(await gtmetrix(q.get("action") === "start" ? "start" : "status", { url, id: q.get("id") || "" }));
    }
    if (mode === "history") {
      let site = (q.get("site") || "").trim();
      if (!/^https?:\/\//i.test(site)) site = "https://" + site;
      if (!isSafeUrl(site)) return json({ error: "Adresse invalide." }, 400);
      try {
        if (req.method === "POST") {
          const body = await req.json().catch(() => ({}));
          return json({ available: true, history: await appendHistory(site, body.snapshot) });
        }
        return json({ available: true, history: await readHistory(site) });
      } catch (error) {
        if (error?.status === 400) return json({ error: error.message }, 400);
        return json({ available: false, reason: "history_unavailable", error: error?.message || "Historique indisponible." });
      }
    }

    if (mode === "page") {
      const url = q.get("url") || "";
      if (!isSafeUrl(url)) return json({ error: "Adresse invalide." }, 400);
      // Évite les anciennes balises servies par les caches WordPress/CDN.
      const r = await grab(url, { cacheBust: true });
      if (!r.ok) return json({ url, dead: true, status: 0, error: r.error });
      if (r.status >= 400) return json({ url, dead: true, status: r.status });
      // Image, PDF ou autre fichier : ce n'est pas une page à auditer.
      const type = String(r.headers?.contentType || "").toLowerCase();
      const looksHtml = /html|xml/.test(type) || (!type && /<html|<!doctype html/i.test(r.body.slice(0, 1000)));
      if (!looksHtml || !isPagePath(r.finalUrl || url)) return json({ url, skipped: true, reason: "not_html", contentType: type });
      const analyzed = analyzePage(url, r.body, cleanAuditUrl(r.finalUrl), r);
      // Page d'attente anti-robot servie à la place du contenu : ce n'est pas
      // la page du site. Elle n'est ni auditée ni comptée comme morte ; le
      // client la redemande plus lentement, puis la dit « provisoire ».
      if (analyzed.pageState?.kind === "challenge" || looksLikeChallenge(r)) return json({ url, dead: true, status: r.status, challenge: true, title: analyzed.title || "" });
      return json(analyzed);
    }

    if (mode === "verify" && req.method === "POST") {
      const body = await req.json().catch(() => ({}));
      const urls = Array.isArray(body.urls) ? body.urls : [];
      return json({ results: await verify(urls) });
    }

    return json({ error: "Mode inconnu. Utiliser mode=auth|discover|sitemap|page|verify|traffic|gap." }, 400);
  } catch (e) {
    return json({ error: String(e.message || e) }, 500);
  }
};

export const config = { path: "/api/audit" };
export { runVeille, analyzePage, extractKeywords, detectPageState };
