/** Creates a sandbox tenant and saves its key in .env. The key is never printed. */
import { existsSync, readFileSync, writeFileSync } from "node:fs";

const base = process.env.TMS_BASE_URL || "https://d2fx6o52qv8n2b.cloudfront.net";
// The sandbox fails at random, so try a few times before giving up.
let res: Response | null = null;
for (let i = 0; i < 6 && !res?.ok; i++) {
  if (i) await new Promise((r) => setTimeout(r, 500 * 2 ** (i - 1)));
  res = await fetch(`${base}/v1/sandbox/tenants`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "ndr-rescue" }),
    signal: AbortSignal.timeout(10_000),
  }).catch(() => null);
}
if (!res?.ok) throw new Error(`The TMS could not create a key (${res?.status ?? "no answer"}). It may be down: try again in a few minutes.`);
const { tenant_id, api_key } = (await res.json()) as { tenant_id: string; api_key: string };
const env = existsSync(".env") ? readFileSync(".env", "utf8") : readFileSync(".env.example", "utf8");
writeFileSync(".env", /^TMS_API_KEY=.*$/m.test(env) ? env.replace(/^TMS_API_KEY=.*$/m, `TMS_API_KEY=${api_key}`) : `${env.trimEnd()}\nTMS_API_KEY=${api_key}\n`);
console.log(`Saved the key for sandbox tenant ${tenant_id} in .env`);
