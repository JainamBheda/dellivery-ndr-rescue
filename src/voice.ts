// @ts-expect-error the package has no types
import createEspeak from "espeak-ng";
import { KeyedLock } from "./lock.ts";
import type { Lang } from "./agent/text.ts";

/**
 * Speaks a line on our own server, for devices with no Hindi or Tamil voice and for lines that hold an address.
 * It sounds robotic, but the words never leave Dellivery.
 */
const VOICE: Record<Lang, string> = { en: "en-gb", hinglish: "hi", hi: "hi", ta: "ta" };
const KEEP = 30;
const cache = new Map<string, Buffer>();
const queue = new KeyedLock();

/** Links and layout are for the eye, not the ear. */
export const spoken = (text: string): string =>
  text.replace(/https?:\/\/\S+/g, "").replace(/\n+/g, ". ").replace(/[👋*_]/gu, "").replace(/\s+/g, " ").trim().slice(0, 700);

/** A WAV file. One at a time, because each run takes about 40 MB while it works. */
export function speech(text: string, lang: Lang): Promise<Buffer> {
  const key = `${VOICE[lang]}|${spoken(text)}`;
  return queue.run("espeak", async () => {
    const hit = cache.get(key);
    if (hit) return hit;
    const exit = process.exitCode;
    // The leading space stops a line that begins with "-" from being read as an option.
    const m = await createEspeak({ arguments: ["-v", VOICE[lang], "-s", "150", "-w", "out.wav", ` ${spoken(text)}`], print() {}, printErr() {} });
    process.exitCode = exit; // the library sets it as if it were the whole program
    const wav = Buffer.from(m.FS.readFile("out.wav"));
    cache.set(key, wav);
    if (cache.size > KEEP) cache.delete(cache.keys().next().value!);
    return wav;
  });
}
