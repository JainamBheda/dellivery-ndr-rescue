import { loadConfig } from "./config.ts";
import { openDb } from "./db.ts";
import { log } from "./log.ts";
import { Poller } from "./poller.ts";
import { buildServer, webhookToken } from "./server.ts";
import { Rescue } from "./service.ts";

const config = loadConfig();
const db = await openDb(config.databaseUrl, "./data/pg");
const service = new Rescue({ db, config });
if (config.tmsApiKey) await service.ensureAccount(config.tmsApiKey, "live");
else log.warn("TMS_API_KEY is not set: polling and the demo page are off");

const poller = new Poller(service);
const app = await buildServer(service, poller);
await app.listen({ port: config.port, host: "0.0.0.0" });
log.info("listening", { port: config.port, llm: config.gemini?.model ?? "off", evalApi: config.evalApi, database: config.databaseUrl ? "postgres" : "embedded" });

await service.resume();
await poller.start();
if (config.publicUrl && config.tmsApiKey) {
  poller.registerWebhook(config.publicUrl, webhookToken(service)).then(
    () => log.info("webhook registered"),
    (err) => log.warn("webhook not registered, polling still covers it", { err }),
  );
}

const ticker = setInterval(() => void service.tick().catch((err) => log.error("tick failed", { err })), 15_000);
// Free hosts put idle services to sleep, which would stop reminders and slow the first request.
const awake = config.keepAwake && config.publicUrl
  ? setInterval(() => void fetch(`${config.publicUrl}/healthz`, { signal: AbortSignal.timeout(20_000) }).catch(() => {}), 9 * 60_000)
  : null;

let closing = false;
for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.on(signal, async () => {
    if (closing) return;
    closing = true;
    clearInterval(ticker);
    if (awake) clearInterval(awake);
    poller.stop();
    service.stop();
    // Open event streams would hold the server up, so do not wait for them forever.
    setTimeout(() => process.exit(0), 8_000).unref();
    app.server.closeAllConnections();
    await app.close();
    await db.close();
    process.exit(0);
  });
}
