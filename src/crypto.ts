import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

export const sha256 = (s: string): string => createHash("sha256").update(s).digest("hex");

export function safeEqual(a: string, b: string): boolean {
  const [x, y] = [Buffer.from(sha256(a)), Buffer.from(sha256(b))];
  return timingSafeEqual(x, y);
}

/** Everything derived from APP_SECRET, with a separate key per purpose. */
export class Secrets {
  readonly #root: string;
  constructor(appSecret: string) {
    this.#root = appSecret;
  }
  #key(purpose: string): Buffer {
    return createHmac("sha256", this.#root).update(purpose).digest();
  }

  hmac(purpose: string, value: string): string {
    return createHmac("sha256", this.#key(purpose)).update(value).digest("hex");
  }

  /** TMS keys given to the test hooks are stored encrypted, so a database leak does not leak them. */
  encrypt(plain: string): string {
    const iv = randomBytes(12);
    const c = createCipheriv("aes-256-gcm", this.#key("tms-key"), iv);
    const body = Buffer.concat([c.update(plain, "utf8"), c.final()]);
    return Buffer.concat([iv, c.getAuthTag(), body]).toString("base64");
  }
  decrypt(sealed: string): string {
    const raw = Buffer.from(sealed, "base64");
    const d = createDecipheriv("aes-256-gcm", this.#key("tms-key"), raw.subarray(0, 12));
    d.setAuthTag(raw.subarray(12, 28));
    return Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString("utf8");
  }

  sign(payload: object, ttlMs: number): string {
    const body = Buffer.from(JSON.stringify({ ...payload, exp: Date.now() + ttlMs })).toString("base64url");
    return `${body}.${this.hmac("session", body)}`;
  }
  verify<T>(token: string | undefined): T | null {
    const [body, mac] = (token ?? "").split(".");
    if (!body || !mac || !safeEqual(mac, this.hmac("session", body))) return null;
    try {
      const data = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as T & { exp: number };
      return data.exp > Date.now() ? data : null;
    } catch {
      return null;
    }
  }
}
