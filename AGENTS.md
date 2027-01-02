# AGENTS.md

Guide de contexte technique pour les agents travaillant sur `automate-wx`.

## Vue d'ensemble et architecture

`automate-wx` automatise le déblocage quotidien de chapitres (`wx`), le scraping incrémental en Markdown et la compilation d'eBooks EPUB3 multi-sites (`wx`, `themesia`, `generic`). Il repose sur le socle furtif partagé **`@rdartus/patchright-kit`** (navigateur Patchright persistant, `Humanizer`, gestion des cookies, détection Cloudflare/Turnstile, relais humain noVNC, écritures atomiques, logs structurés).

- **Points d'entrée** :
  - `src/main.ts` : run quotidien complet (login/check-in/checkout `wx` + boucle `unlock` + scraping `novels` + compilation EPUB3 après fermeture de Chrome + webhook récapitulatif `RUN_SUMMARY_WEBHOOK_URL`).
  - `src/ebook-cli.ts` : CLI dédiée (`scrape`, `build` hors-ligne sans Chrome, `sync`). Précédence stricte : **flags CLI > entrée `list.json` > variables `.env` > défauts de l'adaptateur**.
- **Adaptateurs multi-sites (`src/sites/`)** :
  - `src/sites/wx.ts` (`id: "wx"`) : authentification requise, déblocage quotidien, statuts/timers, accordéons MUI, paywall.
  - `src/sites/themesia.ts` (`id: "themesia"`) : sites WordPress Themesia (ex. `lightnovelworld.net`), sans login, remise en ordre chronologique, filtrage des pubs via `excludeSelectors`, pacing conservateur (`2.5–5.5 s` + scroll de lecture).
  - `src/sites/generic.ts` (`id: "generic"`) : fallback piloté par `selectors` dans `list.json`.
  - `src/sites/registry.ts` : sélection de l'adaptateur (`auto`, `wx`, `themesia`, `generic`).
- **Conversion HTML → Markdown (`src/markdown/`)** : parseur pur Node, échappement sûr Pandoc (`<System>`, `$50`, `*`, `_`), `excludeSelectors` sans muter le DOM, notes de bas de page préfixées par chapitre, tableaux pipe, listes imbriquées, blocs de code.
- **Moteurs & validation EPUB3 (`src/ebook/`)** : `manifest.json` incrémental crash-safe, `pandocEngine.ts` (Pandoc 2.x/3.x), `nativeEngine.ts` (EPUB3 pur Node.js avec fallback `auto`), `zip.ts` (archive EPUB3 + validateur structurel et d'ancres), `builder.ts` (hash + vérification du cache avant skip).
- **Gestion RAM conteneur (`src/memory.ts`)** : moniteur cgroup v2/v1 sans dépendance externe calculant le `working_set_bytes` (hors `inactive_file`) et décidant des recyclages réactifs de Chrome.

## Politique de nommage et confidentialité

- **Ne jamais introduire ni commiter le vrai nom ou domaine du site `wx`** dans le code, la doc, les tests, les exemples ou les messages de commit. Utiliser systématiquement les noms de code `wx` / `WX` et le domaine fictif `wx.example.com`.
- Ne jamais commiter `list.json`, `.env`, `user_data/`, `artifacts/`, `ebooks/` ni `secrets/`.

## Lancer et vérifier

```bash
npm run typecheck
npm run build
npm test
```

- **Chrome local** : l'environnement n'a pas le headless shell téléchargé par Playwright ; pour tout script Patchright ad hoc, lancer avec `channel: "chrome"` (`/usr/bin/google-chrome`).
- **Pandoc réel en local** : si le binaire `pandoc` n'est pas installé, le smoke test réel est `skipped`. Pour tester Pandoc 3.1.13 via Docker, monter un sous-dossier du dépôt (ex. `.tmp-verify`, pas `/tmp` de l'hôte) :
  `docker run --rm -v "$PWD/.tmp-verify:$PWD/.tmp-verify" pandoc/core:3.1 ...`
  (et passer `TMPDIR=$PWD/.tmp-verify/tmp` pour que les fichiers temporaires de `PandocEpubEngine` soient visibles dans le conteneur ; supprimer `.tmp-verify` après usage).

## Pièges difficiles à découvrir et invariants critiques

### 1. Patchright, `tsx`/`esbuild` et `page.evaluate()`
- **Aucune fonction nommée imbriquée dans `page.evaluate()`** : `tsx`/`esbuild` injecte des helpers `__name(...)` autour des fonctions nommées, ce qui provoque `ReferenceError: __name is not defined` dans le navigateur. Utiliser uniquement des boucles inline ou des lambdas simples.
- **Monde isolé Patchright** : les globales JS de la page (ex. `window.__REACT_QUERY_STATE__`) ne sont pas visibles depuis `page.evaluate()`. Pour lire l'état SSR hydraté, parser le `textContent` des balises `<script>` du DOM (cf. `detectNovelDelisted` dans `src/wx/bookPage.ts`).

### 2. Bug Pandoc 3.x `--file-scope` sur EPUB3
- **Ne jamais passer `--file-scope` avec `-t epub3`** : sur Pandoc 3.x, `--file-scope` encapsule chaque fichier Markdown dans un `<div id="...">`. Le splitter EPUB de Pandoc ne découpe que les titres `Header` de premier niveau (pas à l'intérieur d'un `Div`) : tous les chapitres finissent fusionnés dans `EPUB/text/ch001.xhtml` et les liens du sommaire (`nav.xhtml` et `toc.ncx`) perdent leur nom de fichier (`href="text/#..."`).
- **Remplacement obligatoire** : `prepareChapterMarkdownForPandoc()` (`src/ebook/pandocEngine.ts`) garantit que chaque chapitre possède un `# H1` racine et préfixe les labels de notes de bas de page en collision entre chapitres (hors blocs de code fencés), tout en passant les fichiers non modifiés directement à Pandoc.
- **Validation stricte** (`src/ebook/zip.ts`) : toujours valider avec `{ expectedChapterCount }`. Le validateur vérifie `mimetype` (1er et non compressé), `<manifest>`/`<spine>`, le nombre de chapitres XHTML hors frontmatter, l'existence des fichiers **et** des ancres `#id` de `nav.xhtml` (en ne comptant que les liens valides dans `tocTargets`) et `toc.ncx`, ainsi que les ancres internes `#id` dans les chapitres (notes de bas de page / backlinks).
- **Cache EPUB** : incrémenter `EPUB_INPUT_HASH_VERSION` (`src/ebook/manifest.ts`) dès qu'un changement structurel affecte la sortie EPUB. Avant tout `EBOOK_BUILD_SKIP`, `builder.ts` re-valide l'archive sur disque et reconstruit automatiquement si elle est invalide.
- **Compatibilité `NativeEpubEngine`** : ne pas modifier le balisage HTML/nav exact de `src/ebook/nativeEngine.ts` (`<h1>Chapter 1: A &amp; B</h1>`, indentation des `<ol><li>` de volumes) couvert par les tests unitaires.

### 3. Particularités DOM du site `wx`
- **Titre de chapitre** : sur une page de chapitre, l'unique `<h1>` est souvent le bloc de pied de page `Related Novels`. Le vrai titre est dans `h4[data-testid="heading"] [data-testid="title"]` (`WX_CHAPTER_SELECTORS.title` priorise ces sélecteurs et `src/sites/wx.ts` rejette explicitement `/^related\s+novels$/i`).
- **Hydratation SSR du timer** : le SSR renvoie initialement `23:00:00` dans `[data-testid="status-text"]` avant la résolution client de l'état réel ; `readBookStatus()` attend que cette valeur se stabilise/change brièvement.
- **Métadonnées `Author:` / `Translator:`** : souvent rendues en paires de `<div>` frères sans attribut sémantique ; `extractBookMetadataFromPage()` scanne les nœuds feuilles `/^author:?$/i` et `/^translator:?$/i` en fallback.
- **Labels de volume (`<h3>`)** : les accordéons concatènent badge + titre en flex (`<span>1</span><span>Prologue - Chapter 100</span>`). Utiliser `innerText` plutôt que `textContent` dans `extractChapterList()` pour préserver l'espace.
- **Accordéons et en-tête collant (sticky)** : déplier de bas en haut pour éviter le décalage de layout, vérifier `aria-expanded` pour ne jamais refermer un volume ouvert, et scroller hors des barres `fixed`/`sticky` via `ensureTriggerUnobstructed()` avant le clic humanisé.
- **Vérification de session** : l'en-tête sticky peut être `visibility: hidden` après scroll ; scroller en haut avant le check. **Ne jamais utiliser `"profile nav"`** comme indicateur de session connectée : il est rendu même déconnecté.
- **Page récompenses quotidiennes** : l'UI se charge de manière asynchrone derrière `#loading-container-replacement` et des spinners ; toujours attendre `waitForDailyRewardsReady()` et distinguer `REDEEM` désactivé / échoué / réussi.
- **Mots-badges dans les titres de chapitres** : ne pas supprimer aveuglément `Free`, `Wait`, `Owned` ou `VIP` du texte du titre — filtrer uniquement les nœuds/tokens qui sont des badges isolés.

### 4. Résolution de l'adaptateur `wx`
- `WxSiteAdapter.matchesUrl()` retourne volontairement `false` (aucun domaine en dur). L'adaptateur `wx` est sélectionné uniquement via :
  1. `adapter: "wx"` explicite (CLI, `list.json` ou `EBOOK_ADAPTER`) ;
  2. correspondance d'origine avec `wxSiteUrl` (issu de `WX_SITE_URL` / `SITE_URL` ou de l'origine des URLs de `config.unlock`).

### 5. Gestion de la RAM Chrome (Kubernetes 4 GiB / `/dev/shm` 2 GiB)
- **Stealth-safe** : aucune interception `page.route()` (risque de casser Cloudflare Turnstile).
- **Libération du sommaire** : `page.goto("about:blank")` dès que `extractChapters()` a fini, pendant que le scraping tourne dans `chapterPage`.
- **Purge à deux niveaux** (`src/ebook/scraper.ts`) :
  - Fermeture/réouverture légère de `chapterPage` tous les `tabRecycleEveryChapters` (et immédiatement sur erreur de chapitre non fatale).
  - Recyclage complet de Chrome **avant** le chapitre suivant (pas de relaunch inutile après le dernier chapitre) dès que `visitedSinceRecycle >= recycleEveryChapters` (défauts : `wx` 30, `themesia` 25, `generic` 25 ; compte les chapitres visités `ok`/`locked`/`error`) **OU** que `evaluateMemoryPressure()` dépasse `BROWSER_MEMORY_RECYCLE_RATIO` (défaut `0.7`) ou `BROWSER_MEMORY_RECYCLE_MB`.
- **Recyclage inter-phases et inter-romans** : recyclage avant la phase eBook (après `unlock`) et entre chaque roman ayant visité des chapitres.
- **Compilation EPUB hors Chrome** : dans `src/main.ts` et `src/ebook-cli.ts` (`sync`), les appels `compileBookBySlug()` sont volontairement exécutés **après** la sortie de `withStealthBrowserSession()` afin que 100 % de la RAM Chrome/GPU/`/dev/shm` soit libérée avant Pandoc/Node.
