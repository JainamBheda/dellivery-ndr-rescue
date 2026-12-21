/** Fails if a secret or the client's private data is in any commit of this repo. Never prints what it found. */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";

const git = (...args: string[]) => execFileSync("git", args, { encoding: "utf8", maxBuffer: 1 << 28 });
const patterns: [string, RegExp][] = [
  ["Google API key", /AIza[0-9A-Za-z_-]{30,}/],
  ["Google API key (new format)", /\bAQ\.[0-9A-Za-z_-]{30,}/],
  ["TMS key", /\btms_[0-9a-zA-Z_-]{12,}/],
  ["GitHub token", /\bgh[pousr]_[0-9A-Za-z]{30,}/],
  ["private key", /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ["database password", /postgres(?:ql)?:\/\/[^:\s"'`]+:(?!postgres@)[^@\s"'`]+@/],
];
const literals = new Map<string, string>();
if (existsSync(".env")) {
  for (const line of readFileSync(".env", "utf8").split(/\r?\n/)) {
    const m = /^([A-Z_]*(?:KEY|SECRET|TOKEN|PASSWORD|DATABASE_URL|OPS_USERS))=(.{8,})$/.exec(line);
    if (m) literals.set(m[2]!, `${m[1]} from .env`);
  }
}
if (existsSync("ndr_events.jsonl")) {
  for (const m of readFileSync("ndr_events.jsonl", "utf8").matchAll(/"phone"\s*:\s*"(\d{10})"/g)) literals.set(m[1]!, "customer phone number");
}
const banned = /(^|\/)(\.env(\.(?!example$).+)?|ndr_events\.jsonl|client_brief\.md|kickoff_transcript\.md|Problem_Statment\.txt|.+\.(pem|key))$/;

/** Phone numbers also get typed as "98765 43210" or in Hindi and Tamil digits. */
const latinDigits = (t: string) =>
  t.replace(/[\u0966-\u096f]/g, (c) => String(c.charCodeAt(0) - 0x966)).replace(/[\u0be6-\u0bef]/g, (c) => String(c.charCodeAt(0) - 0xbe6)).replace(/(?<=\d{5})[ -](?=\d{5})/g, "");

const found = new Set<string>();
let commit = "", file = "";
const history = git("log", "--all", "-p", "--no-color", "--no-ext-diff", "--format=commit %H%n%B");
// Work about to be committed is checked too.
for (const line of `${history}\ncommit staged\n${git("diff", "--cached", "--no-color")}`.split("\n")) {
  if (line.startsWith("commit ")) commit = line.slice(7, 15);
  else if (line.startsWith("+++ b/")) file = line.slice(6);
  if (banned.test(file)) found.add(`${commit} ${file}: this file must not be in the repo`);
  if (line.startsWith("-")) continue;
  for (const [name, re] of patterns) if (re.test(line)) found.add(`${commit} ${file}: ${name}`);
  for (const digits of latinDigits(line).match(/\d{10}/g) ?? []) if (literals.has(digits)) found.add(`${commit} ${file}: ${literals.get(digits)}`);
  for (const [value, name] of literals) if (value.length !== 10 && line.includes(value)) found.add(`${commit} ${file}: ${name}`);
}
if (found.size) {
  console.error([...found].join("\n"));
  process.exit(1);
}
console.log(`No secrets or customer data in ${git("rev-list", "--all", "--count").trim()} commits (${literals.size} known private values checked).`);
