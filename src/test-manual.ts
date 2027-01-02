// Manual debugging helper using the shared @rdartus/patchright-kit package.
//
// Run with: npm run manual-test
import "dotenv/config";
import {
  isDirectExecution,
  withStealthBrowserSession,
} from "@rdartus/patchright-kit";
import { login } from "./auth.js";
import {
  loadConfig,
  loadWxRuntimeConfig,
  resolveWxSiteUrl,
} from "./config.js";

async function runManualDebug(): Promise<void> {
  const runtime = loadWxRuntimeConfig({
    ...process.env,
    PLAYWRIGHT_HEADFUL: process.env.PLAYWRIGHT_HEADFUL ?? "1",
    LOG_LEVEL: process.env.LOG_LEVEL ?? "debug",
  });
  const config = await loadConfig();
  const siteUrl = resolveWxSiteUrl(config);
  if (!siteUrl) {
    throw new Error(
      "Could not resolve WX site URL (add a URL in unlock, use adapter \"wx\", or set WX_SITE_URL)",
    );
  }

  await withStealthBrowserSession(
    {
      runtime,
      secrets: [process.env.USER_WX, process.env.PASSWORD_WX],
      loadCookies: true,
    },
    async (session) => {
      await login(session.page, session.context, siteUrl, {
        logger: session.logger,
        humanizer: session.humanizer,
        diagnostics: session.diagnostics,
        humanIntervention: session.humanIntervention,
      });
      await session.page.pause();
    },
  );
}

if (isDirectExecution(import.meta.url)) {
  runManualDebug().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
