import { maskDeep } from "./agent/mask.ts";

/** The only way this app writes logs. Everything is masked on the way out. */
function write(level: "info" | "warn" | "error", message: string, data?: Record<string, unknown>): void {
  if (process.env.LOG_LEVEL === "silent") return;
  const line = JSON.stringify({ at: new Date().toISOString(), level, message: maskDeep(message), ...(data && (maskDeep(data) as object)) });
  (level === "info" ? process.stdout : process.stderr).write(line + "\n");
}
export const log = {
  info: (m: string, d?: Record<string, unknown>) => write("info", m, d),
  warn: (m: string, d?: Record<string, unknown>) => write("warn", m, d),
  error: (m: string, d?: Record<string, unknown>) => write("error", m, d),
};
