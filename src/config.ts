const env = process.env;
const num = (name: string, fallback: number): number => {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) throw new Error(`${name} must be a number, got "${raw}"`);
  return n;
};
const flag = (name: string, fallback = false): boolean =>
  env[name] === undefined || env[name] === "" ? fallback : /^(1|true|yes|on)$/i.test(env[name]!);

export interface OpsUser {
  email: string;
  password: string;
  name: string;
  role: "lead" | "desk";
}

/** A Twilio account. Off unless every value is set. */
export interface PhoneConfig {
  sid: string;
  token: string;
  from: string;
  /** Numbers that may be dialled, or "all" once Legal has approved real customers. */
  allow: string[] | "all";
  /** Demo chats ring this number instead of the sandbox customer's. */
  testNumber: string | null;
  dailyMax: number;
}

export interface Config {
  production: boolean;
  port: number;
  publicUrl: string | null;
  databaseUrl: string | null;
  appSecret: string;
  tmsBaseUrl: string;
  tmsApiKey: string | null;
  tmsPerMinute: number;
  evalApi: boolean;
  gemini: {
    apiKey: string;
    model: string;
    usdPerMInput: number;
    usdPerMOutput: number;
    /** Gets the second try: Google's overloads rarely hit two models at the same moment. */
    fallback: { model: string; usdPerMInput: number; usdPerMOutput: number } | null;
  } | null;
  inrPerUsd: number;
  channelCostInr: number;
  opsUsers: OpsUser[];
  autoOutreach: boolean;
  outreachMaxAgeHours: number;
  contactHours: [number, number];
  reminderMinutes: number;
  handoffMinutes: number;
  /** One web voice call when the reminder gets no answer, before the desk gets the chat. */
  voiceCalls: boolean;
  voiceCostInr: number;
  phone: PhoneConfig | null;
  pollSeconds: number;
  keepAwake: boolean;
}

/** Published in the README on purpose: these only open a console over sandbox data. */
export const DEMO_USERS: OpsUser[] = [
  { email: "lead@dellivery.test", password: "rescue-lead", name: "Demo Lead", role: "lead" },
  { email: "desk@dellivery.test", password: "rescue-desk", name: "Demo Desk", role: "desk" },
];

function opsUsers(production: boolean): OpsUser[] {
  const users = flag("DEMO_LOGINS", !production) ? [...DEMO_USERS] : [];
  // OPS_USERS="email:password:Name:lead,email:password:Name:desk"
  for (const row of (env.OPS_USERS ?? "").split(",").map((s) => s.trim()).filter(Boolean)) {
    const [email, password, name, role] = row.split(":");
    if (!email || !password) throw new Error("OPS_USERS entries look like email:password:Name:role");
    users.push({ email, password, name: name || email, role: role === "lead" ? "lead" : "desk" });
  }
  return users;
}

function phone(): PhoneConfig | null {
  const { TWILIO_ACCOUNT_SID: sid, TWILIO_AUTH_TOKEN: token, TWILIO_FROM_NUMBER: from } = env;
  if (!sid || !token || !from) return null;
  const list = (env.PHONE_ALLOWLIST ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  const testNumber = env.PHONE_TEST_NUMBER?.trim() || null;
  return { sid, token, from, testNumber, dailyMax: num("PHONE_DAILY_MAX", 20), allow: list.includes("all") ? "all" : testNumber ? [...list, testNumber] : list };
}

/** GEMINI_FALLBACK_MODEL=none turns it off. */
function fallbackModel(): NonNullable<Config["gemini"]>["fallback"] {
  const model = env.GEMINI_FALLBACK_MODEL ?? "gemini-3.1-flash-lite";
  if (!model || model === "none") return null;
  return { model, usdPerMInput: num("LLM_FALLBACK_USD_PER_M_INPUT", 0.25), usdPerMOutput: num("LLM_FALLBACK_USD_PER_M_OUTPUT", 1.5) };
}

export function loadConfig(): Config {
  const production = env.NODE_ENV === "production";
  if (production && !env.APP_SECRET) throw new Error("APP_SECRET is required in production");
  if (production && !env.DATABASE_URL) throw new Error("DATABASE_URL is required in production");
  const hours = (env.CONTACT_HOURS || "8-21").split("-").map(Number);
  return {
    production,
    port: num("PORT", 3000),
    publicUrl: (env.PUBLIC_URL || env.RENDER_EXTERNAL_URL || "").replace(/\/+$/, "") || null,
    databaseUrl: env.DATABASE_URL || null,
    appSecret: env.APP_SECRET || "local-development-only",
    tmsBaseUrl: env.TMS_BASE_URL || "https://d2fx6o52qv8n2b.cloudfront.net",
    tmsApiKey: env.TMS_API_KEY || null,
    tmsPerMinute: num("TMS_REQUESTS_PER_MINUTE", 30),
    evalApi: flag("EVAL_API_ENABLED"),
    gemini: env.GEMINI_API_KEY
      ? {
          apiKey: env.GEMINI_API_KEY,
          model: env.GEMINI_MODEL || "gemini-3.5-flash-lite",
          usdPerMInput: num("LLM_USD_PER_M_INPUT", 0.3),
          usdPerMOutput: num("LLM_USD_PER_M_OUTPUT", 2.5),
          fallback: fallbackModel(),
        }
      : null,
    inrPerUsd: num("INR_PER_USD", 90),
    channelCostInr: num("CHANNEL_COST_INR_PER_CHAT", 0),
    opsUsers: opsUsers(production),
    autoOutreach: flag("AUTO_OUTREACH", true),
    outreachMaxAgeHours: num("OUTREACH_MAX_AGE_HOURS", 24),
    contactHours: [hours[0] ?? 8, hours[1] ?? 21],
    reminderMinutes: num("REMINDER_AFTER_MINUTES", 60),
    handoffMinutes: num("HANDOFF_AFTER_MINUTES", 60),
    voiceCalls: flag("VOICE_CALLS", true),
    voiceCostInr: num("VOICE_COST_INR_PER_CALL", 0),
    phone: phone(),
    pollSeconds: num("POLL_SECONDS", 120),
    keepAwake: flag("KEEP_AWAKE"),
  };
}
