import { loadJsonConfig } from "@rdartus/patchright-kit";

export interface Config {
  site: string;
  books: string[];
  /** Livres terminés (scraping fait) — candidats à la génération epub */
  done?: string[];
}

function validateWxConfig(raw: unknown): Config {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("list.json invalide : un objet JSON est attendu");
  }

  const parsed = raw as Record<string, unknown>;
  if (typeof parsed.site !== "string" || parsed.site.trim() === "") {
    throw new Error('list.json invalide : "site" doit être une URL non vide');
  }
  if (!Array.isArray(parsed.books)) {
    throw new Error('list.json invalide : "books" doit être un tableau');
  }

  return parsed as unknown as Config;
}

export async function loadConfig(
  candidatePaths: string[] = ["/config/list.json", "./list.json"],
): Promise<Config> {
  const loaded = await loadJsonConfig(candidatePaths, validateWxConfig);
  if (!loaded) {
    throw new Error("list.json not found");
  }
  return loaded.data;
}
