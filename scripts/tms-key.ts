/** Creates a sandbox tenant and saves its key in .env. The key is never printed. */
import { existsSync, readFileSync, writeFileSync } from "node:fs";

const base = process.env.TMS_BASE_URL || "https://d2fx6o52qv8n2b.cloudfront.net";
const res = await fetch(`${base}/v1/sandbox/tenants`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ name: "ndr-rescue" }),
});
if (!res.ok) throw new Error(`The TMS answered ${res.status}. Run this again.`);
const { tenant_id, api_key } = (await res.json()) as { tenant_id: string; api_key: string };
const env = existsSync(".env") ? readFileSync(".env", "utf8") : readFileSync(".env.example", "utf8");
writeFileSync(".env", /^TMS_API_KEY=.*$/m.test(env) ? env.replace(/^TMS_API_KEY=.*$/m, `TMS_API_KEY=${api_key}`) : `${env.trimEnd()}\nTMS_API_KEY=${api_key}\n`);
console.log(`Saved the key for sandbox tenant ${tenant_id} in .env`);
