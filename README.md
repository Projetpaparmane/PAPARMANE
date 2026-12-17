# PAPARMANE

Site de Paparmane, le studio web d'Isabelle Smith à Drummondville : https://paparmane.com/

## Stack

- **HTML statique écrit à la main** (`index.html`, CSS et JS en ligne), aucune étape de build
- **Netlify** publie la racine du dépôt telle quelle (`publish = "."` dans `netlify.toml`)
- **Pages de contenu** dans des dossiers (`sites-web/`, `seo-local/`, `geo/`, `branding/`, `hebergement-entretien/`, `geo-explique/`, `mon-site-est-vide/`), chacune avec son `index.html` et la feuille commune `assets/css/pages.css`. Ne pas utiliser `/services`, `/blog`, `/contact`, `/faq`, etc. : `netlify.toml` les redirige vers l'accueil
- **Fonctions Netlify** dans `netlify/functions/` (outil d'audit SEO, vectoriseur, veille)

## Fichiers pour les moteurs et les IA

- `robots.txt` : tout est permis, pointe vers le sitemap
- `sitemap.xml` : écrit à la main, à mettre à jour (`lastmod`) quand la page change
- `llms.txt` : fiche d'identité de Paparmane pour les assistants IA
- Données structurées schema.org (JSON-LD) dans le `<head>` de `index.html`

Garder le nom, l'adresse et le téléphone identiques partout : site, fiche Google, Facebook, LinkedIn, annuaires.

## Développement local

```bash
npm install
netlify dev       # site statique + fonctions
```

## Déploiement

Chaque push sur `main` est publié par Netlify.
