import "dotenv/config";
import { pathToFileURL } from "node:url";
import {
  DiagnosticsCollector,
  Humanizer,
  SecretValue,
  StealthBrowserManager,
  StructuredLogger,
  attachPageEvents,
  createRunId,
  loadCoreRuntimeConfig,
  pruneOldRuns,
  resolveAngleBackend,
  runSannysoftCheck,
} from "@rdartus/patchright-kit";

import { loadConfig } from "./config.js";
import { login } from "./auth.js";
import { checkin, checkout } from "./reward.js";
import { goBook } from "./book.js";

const RECYCLE_EVERY = 10;

export async function main(): Promise<void> {
  const runtime = loadCoreRuntimeConfig();
  const resolvedAngle = await resolveAngleBackend(runtime.angleBackend);
  const runId = createRunId();
  const logger = new StructuredLogger({
    runId,
    artifactsDir: runtime.artifactsDir,
    logLevel: runtime.logLevel,
  });

  if (process.env.USER_WX) {
    logger.registerSecret(new SecretValue(process.env.USER_WX));
  }
  if (process.env.PASSWORD_WX) {
    logger.registerSecret(new SecretValue(process.env.PASSWORD_WX));
  }

  const diagnostics = new DiagnosticsCollector(
    runtime.artifactsDir,
    runId,
    logger,
  );
  const humanizer = new Humanizer({ enabled: runtime.humanize });

  await pruneOldRuns(runtime.artifactsDir, runtime.artifactsRetentionRuns);

  logger.event({
    step: "RUN_START",
    status: "START",
    message: "Starting automate-wx run",
    data: {
      version: "1.1.0",
      headful: runtime.headful,
      gpu_mode: runtime.gpuMode,
      angle_backend: resolvedAngle.backend,
      angle_backend_source: resolvedAngle.source,
      ...(resolvedAngle.vendorId ? { gpu_vendor_id: resolvedAngle.vendorId } : {}),
      ...(resolvedAngle.drmNode ? { gpu_drm_node: resolvedAngle.drmNode } : {}),
      trace_enabled: runtime.traceEnabled,
      use_dev_shm: runtime.useDevShm,
      profile_dir: runtime.profileDir,
      artifacts_dir: diagnostics.runDir,
    },
  });

  const config = await loadConfig();
  logger.info("CONFIG_LOADED", `Loaded config with ${config.books.length} book(s)`, {
    url: config.site,
    data: { book_count: config.books.length },
  });

  const browserManager = new StealthBrowserManager({
    profileDir: runtime.profileDir,
    channel: "chrome",
    headless: !runtime.headful,
    locale: "fr-FR",
    timezoneId: "Europe/Paris",
    viewport: { width: 1920, height: 1080 },
    viewportVariance: { width: 12, height: 8 },
    gpuMode: runtime.gpuMode,
    angleBackend: resolvedAngle.backend,
    useDevShm: runtime.useDevShm,
  });

  let { context: currentContext, page: currentPage } =
    await browserManager.launch();
  let detachEvents = attachPageEvents(currentPage, logger);
  let hadError = false;

  if (runtime.traceEnabled) {
    await diagnostics.startTracing(currentContext);
  }

  try {
    await login(currentPage, currentContext, config.site, {
      logger,
      humanizer,
      diagnostics,
    });

    logger.info("CHECKIN_START", "Running daily check-in", { url: config.site });
    await checkin(currentPage, config.site);

    logger.info("CHECKOUT_START", "Running initial rewards checkout", {
      url: config.site,
    });
    await checkout(currentPage, config.site);

    for (let i = 0; i < config.books.length; i += 1) {
      const book = config.books[i];
      try {
        logger.info(
          "BOOK_START",
          `Processing book ${i + 1}/${config.books.length}`,
          { url: book },
        );
        await goBook(currentContext, currentPage, book);
      } catch (error) {
        hadError = true;
        const err = error instanceof Error ? error : new Error(String(error));
        const artifacts = await diagnostics.captureBundle(
          currentPage,
          `book_err_${i + 1}`,
        );
        logger.error("BOOK_ERROR", `Automation failed on book: ${err.message}`, {
          url: currentPage.url(),
          error_type: err.name,
          artifacts,
        });
        throw error;
      } finally {
        if ((i + 1) % RECYCLE_EVERY === 0 && i < config.books.length - 1) {
          logger.info("BROWSER_RECYCLE", "Recycling Chrome to free memory");
          await diagnostics.stopTracing(currentContext, false);
          detachEvents();
          const recycled = await browserManager.recycle();
          currentContext = recycled.context;
          currentPage = recycled.page;
          detachEvents = attachPageEvents(currentPage, logger);
          if (runtime.traceEnabled) {
            await diagnostics.startTracing(currentContext);
          }
        }
      }
    }

    logger.info("CHECKOUT_FINAL", "Running final rewards checkout", {
      url: config.site,
    });
    await checkout(currentPage, config.site);

    if (runtime.runSannysoftCheck) {
      await runSannysoftCheck(currentPage, logger, {
        diagnostics,
        captureOnWarn: true,
        alwaysCapture: runtime.logLevel !== "info",
      });
    }

    logger.event({
      step: "RUN_COMPLETE",
      status: "SUCCESS",
      url: currentPage.url(),
      message: "automate-wx run completed successfully",
    });
  } catch (error) {
    hadError = true;
    throw error;
  } finally {
    const persistTrace =
      runtime.traceEnabled && (hadError || runtime.logLevel === "trace");
    await diagnostics.stopTracing(currentContext, persistTrace);
    detachEvents();
    await browserManager.close();
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  main().catch((err) => {
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(`${msg}\n`);
    process.exit(1);
  });
}
