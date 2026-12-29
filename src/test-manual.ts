// Manual debugging helper using the shared @rdartus/patchright-kit package.
//
// import {
//   StealthBrowserManager,
//   StructuredLogger,
//   attachPageEvents,
//   createRunId,
// } from "@rdartus/patchright-kit";
// import { loadConfig } from "./config.js";
// import { login } from "./auth.js";
//
// async function run() {
//   const config = await loadConfig();
//   const logger = new StructuredLogger({
//     runId: createRunId(),
//     artifactsDir: "./artifacts",
//     logLevel: "debug",
//   });
//   const browserManager = new StealthBrowserManager({
//     profileDir: "./user_data",
//     channel: "chrome",
//     headless: false,
//   });
//   const { context, page } = await browserManager.launch();
//   const detach = attachPageEvents(page, logger);
//   try {
//     await login(page, context, config.site, { logger });
//   } finally {
//     detach();
//     await browserManager.close();
//   }
// }
//
// run().catch(console.error);
export {};
