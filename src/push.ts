import { createECDH, createHash, createPrivateKey, sign } from "node:crypto";
import { log } from "./log.ts";

/**
 * Rings a browser whose chat page is closed. The push is empty: it carries no name, order or link,
 * so the browser maker's push service learns nothing except that something arrived.
 */
const SERVICES = [/^fcm\.googleapis\.com$/, /\.push\.services\.mozilla\.com$/, /\.push\.apple\.com$/, /\.notify\.windows\.com$/];

/** We send requests to this address, so only the browser makers' own push services are accepted. */
export function pushEndpoint(raw: unknown): string | null {
  if (typeof raw !== "string" || raw.length > 1000 || !URL.canParse(raw)) return null;
  const u = new URL(raw);
  return u.protocol === "https:" && !u.port && !u.username && SERVICES.some((s) => s.test(u.hostname)) ? u.href : null;
}

export class Push {
  readonly publicKey: string;
  readonly #key: ReturnType<typeof createPrivateKey>;
  readonly #contact: string;
  readonly #fetch: typeof fetch;

  constructor(seed: string, contact: string, fetcher: typeof fetch = fetch) {
    const ecdh = createECDH("prime256v1");
    ecdh.setPrivateKey(createHash("sha256").update(seed).digest());
    const pub = ecdh.getPublicKey();
    this.publicKey = pub.toString("base64url");
    this.#key = createPrivateKey({ format: "jwk", key: {
      kty: "EC", crv: "P-256", d: ecdh.getPrivateKey().toString("base64url").padStart(43, "A"),
      x: pub.subarray(1, 33).toString("base64url"), y: pub.subarray(33).toString("base64url"),
    } });
    this.#contact = contact;
    this.#fetch = fetcher;
  }

  /** False when the browser has dropped the subscription. */
  async ring(endpoint: string, seconds: number): Promise<boolean> {
    const part = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
    const claims = `${part({ typ: "JWT", alg: "ES256" })}.${part({ aud: new URL(endpoint).origin, exp: Math.floor(Date.now() / 1000) + 3600, sub: this.#contact })}`;
    const mac = sign("sha256", Buffer.from(claims), { key: this.#key, dsaEncoding: "ieee-p1363" }).toString("base64url");
    try {
      const res = await this.#fetch(endpoint, {
        method: "POST", redirect: "error", signal: AbortSignal.timeout(8_000),
        headers: { ttl: String(seconds), urgency: "high", authorization: `vapid t=${claims}.${mac}, k=${this.publicKey}` },
      });
      if (!res.ok) log.warn("push refused", { status: res.status });
      return res.status !== 404 && res.status !== 410;
    } catch (err) {
      log.warn("push failed", { err });
      return true;
    }
  }
}
