# automate-wx

Automatisation multi-sites de webnovels (déblocage quotidien WX, scraping Markdown incrémental et génération d'eBooks EPUB3) mutualisée avec [`store-relay`](../store-relay) via **`@rdartus/patchright-kit` (`^1.5.0`)** et **`ghcr.io/rdartus/patchright-gpu-runtime:1.5`**.

## Architecture

- **Socle mutualisé (`@rdartus/patchright-kit`)** : navigateur furtif (`StealthBrowserManager`), cycle de vie (`withStealthBrowserSession`), écritures atomiques (`writeFileAtomic` / `writeJsonAtomic`), retry exponentiel (`retryWithBackoff`), helpers CLI, `Humanizer` (dont `simulateReading`), cookies, détection Cloudflare Managed Challenge / Turnstile (`detectHumanIntervention`, `isCloudflareInterstitialTitle`) et relais humain noVNC (`waitForHumanIntervention`).
- **Adaptateurs multi-sites (`src/sites/`)** :
  - `wx` : authentification requise, déblocage quotidien, statuts/timers, accordéons intelligents via `aria-expanded`, détection de paywall (résolu via `adapter: "wx"` ou `WX_SITE_URL` / origine de `unlock`).
  - `themesia` : thèmes WordPress Themesia / LightNovelWorld (ex. `lightnovelworld.net`), sans login ni unlock quotidien, extraction `.sertoinfo` / `.sertoauth` / `.sertogenre` / `.sersys` / `.eplister`, remise en ordre chronologique (`3286 → 1`), filtrage des blocs pubs via `excludeSelectors`, pacing conservateur (`2.5–5.5 s` + scroll de lecture naturel).
  - `generic` : adaptateur extensible par sélecteurs CSS personnalisés (`selectors` dans `list.json`).
- **Moteur HTML → Markdown (`src/markdown/`)** : parseur HTML pur Node, échappement sûr Pandoc (`<System>`, `$50`, `*`, `_`), `excludeSelectors` sans mutation DOM, footnotes préfixées par chapitre, tableaux pipe, listes imbriquées, blocs de code, `<hr>`, `<br>` → `\\\n`.
- **Moteurs eBook / EPUB3 (`src/ebook/`)** : `manifest.json` incrémental crash-safe, `pandocEngine.ts` (version-aware Pandoc 2.x/3.x) et `nativeEngine.ts` (EPUB3 pur Node.js avec fallback automatique `auto`).

## Configuration

1. Copier `list.example.json` vers `list.json` (ou définir `WX_CONFIG_FILE`). Un schéma JSON (`list.schema.json`) est inclus pour la validation et l'autocomplétion dans votre éditeur ; les clés inconnues ou types invalides sont rejetés au démarrage.
   - `unlock` : liste des URLs WX à débloquer chaque jour (check-in / checkout / ouverture des chapitres gratuits).
   - `novels` : tableau d'objets de romans multi-sites à scraper et compiler en EPUB3 (`url` obligatoire, plus options `adapter`, `slug`, `enabled`, `lang`, `startChapter`, `endChapter`, `maxChapters`, `selectors`, etc.).
   - L'URL racine WX est déduite automatiquement de `unlock` / `novels` (ou configurable via `WX_SITE_URL` / `SITE_URL`).
2. Copier `.env.example` vers `.env`.
   - `DRY_RUN` vaut **`false` par défaut** dans `automate-wx` pour préserver le CronJob quotidien WX.
   - `EBOOK_ENABLED` vaut **`true` par défaut** : toute entrée active dans `novels` est traitée automatiquement (désactivable globalement via `EBOOK_ENABLED=false`).
   - `BROWSER_MEMORY_RECYCLE_RATIO` (défaut `0.7`, `0` pour désactiver) et `BROWSER_MEMORY_RECYCLE_MB` (optionnel) déclenchent un recyclage réactif de Chrome en cas de pression mémoire cgroup v2/v1. Le DOM du sommaire est libéré dès l'extraction des chapitres, les onglets sont purgés périodiquement et la compilation EPUB s'exécute après la fermeture complète de Chrome.
   - `EBOOK_MANIFEST_FLUSH_EVERY` (défaut `10`) regroupe les réécritures atomiques de `manifest.json` pendant le scraping des très longs romans (flush garanti en fin de run et avant recyclage navigateur).
   - `RUN_SUMMARY_WEBHOOK_URL` (optionnel) envoie un résumé JSON de fin de run (compatible Discord/ntfy/générique).
3. En CLI (`ebook-cli`), la précédence stricte est : **flags CLI > entrée `list.json` > variables `.env` > défauts de l'adaptateur**.
4. Dans Docker, `pandoc` peut être désactivé avec `--build-arg INSTALL_PANDOC=false` pour alléger l'image (le moteur EPUB3 natif Node.js prend automatiquement le relais).

## Commandes

```bash
npm install
npm run typecheck
npm run build
npm test

# Run principal (check-in/unlock WX si configuré + pipeline eBook si EBOOK_ENABLED=true)
npm start

# Compilation EPUB3 hors-ligne (sans Chrome)
npm run ebook:build -- --slug shadow-slave --engine auto

# Scraping multi-site avec plage de chapitres (ex. LightNovelWorld / Shadow Slave)
npm run ebook:sync -- \
  --book https://lightnovelworld.net/novel/shadow-slave/ \
  --adapter themesia \
  --start-chapter 1 \
  --end-chapter 5
```

## Sites protégés par Cloudflare (Docker + iGPU + noVNC)

Le bot ne contourne **jamais** un challenge Cloudflare/Turnstile : il détecte l'interstitiel (`Just a moment...`, `#challenge-stage`, `.cf-turnstile`) et :
- échoue proprement avec captures de diagnostic si `REMOTE_UI_ENABLED=0` ;
- met en pause et attend votre validation humaine dans le navigateur si `REMOTE_UI_ENABLED=1` (via noVNC sur `:6080`), puis sauvegarde automatiquement les cookies.

Exemple sur hôte Linux avec iGPU (`/dev/dri/renderD128`) :

```bash
docker compose -f compose.yaml -f compose.gpu.yaml run --rm --service-ports \
  -e APP_ENTRY=dist/ebook-cli.js \
  -e REMOTE_UI_ENABLED=1 \
  -e HUMAN_INTERVENTION_TIMEOUT=5m \
  automate-wx
```

(Ou en lançant directement `node dist/ebook-cli.js sync --book https://lightnovelworld.net/novel/shadow-slave/ --adapter themesia --start-chapter 1 --end-chapter 5` à l'intérieur du conteneur avec `PLAYWRIGHT_HEADFUL=1`, `BROWSER_GPU_MODE=hardware` et `REMOTE_UI_ENABLED=1`.)
