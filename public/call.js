import { api, h } from "/common.js";

/**
 * The voice call. The browser speaks the agent's fixed replies and turns the customer's speech into text;
 * the text then takes the same path as a typed message, so every safety rule applies unchanged.
 */
const Recognition = window.SpeechRecognition ?? window.webkitSpeechRecognition;
const VOICE = { en: "en-IN", hinglish: "hi-IN", hi: "hi-IN", ta: "ta-IN" };
/** Chrome has one English pack for the device, so Indian English falls back to it. */
const PACKS = { "en-IN": ["en-IN", "en-US"], "hi-IN": ["hi-IN"], "ta-IN": ["ta-IN"] };
const NAMES = { "en-IN": "English", "hi-IN": "हिन्दी", "ta-IN": "தமிழ்" };

/** Links and layout are for the eye, not the ear. */
const spoken = (text) => text.replace(/https?:\/\/\S+/g, "").replace(/\n+/g, ". ").replace(/[👋*_]/gu, "").replace(/\s+/g, " ").trim();

export function createCall({ id, mount, onUpdate }) {
  let state = "idle"; // idle, ringing, active
  let generation = 0; // a new number cancels whatever the old call was still doing
  let language = null;
  let recogniser = null;
  let ringTimer = null;
  let audio = null;
  let hangingUp = false; // a refresh that left before we hung up must not make it ring again
  let chat = null;
  let playing = null; // the server's voice, while it is speaking
  const packs = {}; // per language: { lang, state } when speech can be understood on this device

  const status = h("p", { class: "call-status", role: "status" });
  const caption = h("p", { class: "call-caption" });
  const heard = h("p", { class: "call-heard" });
  const orb = h("div", { class: "orb", "aria-hidden": "true" }, h("span", {}, "D"));
  const controls = h("div", { class: "call-controls" });
  const languages = h("div", { class: "call-languages", role: "group", "aria-label": "Language you will speak" });
  const typed = h("input", { maxlength: 2000, autocomplete: "off", placeholder: "Or type here", "aria-label": "Type instead of speaking" });
  const pack = h("button", { type: "button", class: "call-pack", hidden: true, onclick: download });
  const form = h("form", { class: "call-type", onsubmit: (e) => { e.preventDefault(); const t = typed.value.trim(); if (t) { typed.value = ""; say(t); } } }, typed, h("button", {}, "Send"));
  const note = h("p", { class: "call-note" });
  const panel = h("section", { class: "call", hidden: true, role: "dialog", "aria-label": "Voice call from Dellivery" }, h("div", { class: "call-top" }, orb, h("h2", {}, "Dellivery"), status), h("div", { class: "call-words" }, caption, heard), languages, pack, form, controls, note);
  mount.append(panel);

  const mode = (name, text) => { panel.dataset.mode = name; status.textContent = text; };
  const button = (label, cls, onclick) => h("button", { type: "button", class: cls, onclick }, label);
  const fail = (err) => { heard.textContent = err.message; };

  function ring() {
    state = "ringing";
    panel.hidden = false;
    mode("ringing", "Voice call about your delivery");
    caption.textContent = "";
    heard.textContent = "";
    note.textContent = "";
    form.hidden = languages.hidden = pack.hidden = true;
    const answer = button("Answer", "answer", pickUp);
    controls.replaceChildren(button("Decline", "decline", hangUp), answer);
    answer.focus();
    const tone = () => {
      try {
        audio ??= new AudioContext();
        if (audio.state !== "running") return void audio.resume().catch(() => {});
        for (const delay of [0, 0.45]) {
          const o = audio.createOscillator(), g = audio.createGain();
          o.frequency.value = 440;
          g.gain.setValueAtTime(0.07, audio.currentTime + delay);
          g.gain.exponentialRampToValueAtTime(0.0001, audio.currentTime + delay + 0.35);
          o.connect(g).connect(audio.destination);
          o.start(audio.currentTime + delay);
          o.stop(audio.currentTime + delay + 0.36);
        }
      } catch { /* No sound is fine: the screen still shows the call. */ }
    };
    tone();
    ringTimer = setInterval(tone, 2200);
  }

  function stopSound() {
    clearInterval(ringTimer);
    recogniser?.abort();
    recogniser = null;
    hush();
  }

  function hush() {
    window.speechSynthesis?.cancel();
    const p = playing;
    playing = null;
    p?.stop();
  }

  function close() {
    generation++;
    state = "idle";
    stopSound();
    panel.hidden = true;
  }

  async function pickUp() {
    stopSound();
    // Safari only allows sound that starts inside a tap, so unlock both kinds before waiting for the server.
    try { (audio ??= new AudioContext()).resume().catch(() => {}); } catch { /* The words are on the screen too. */ }
    window.speechSynthesis?.speak(new SpeechSynthesisUtterance(""));
    state = "active";
    const mine = ++generation;
    mode("thinking", "Connecting");
    controls.replaceChildren(button("Talk", "talk", () => { hush(); listen(generation); }), button("Hang up", "decline", hangUp));
    form.hidden = false;
    try {
      const before = chat?.messages.length ?? 0;
      const next = await api(`/api/chat/${id}/call`, { method: "POST", body: { action: "answer" } });
      if (mine !== generation) return;
      language = VOICE[next.lang] ?? "en-IN";
      await reply(next, before, mine);
    } catch (err) {
      if (mine !== generation) return;
      close();
      onUpdate(null, err);
    }
  }

  async function hangUp() {
    hangingUp = true;
    close();
    try {
      onUpdate(await api(`/api/chat/${id}/call`, { method: "POST", body: { action: "end" } }));
    } catch (err) {
      onUpdate(null, err);
    } finally {
      hangingUp = false;
    }
  }

  async function reply(next, before, mine) {
    onUpdate(next);
    chat = next;
    const lines = next.messages.slice(before).filter((m) => m.role !== "customer");
    if (lines.length) {
      caption.textContent = lines.map((m) => m.body).join("\n");
      mode("speaking", "Speaking");
    }
    await checkPack(language);
    if (mine !== generation) return;
    drawTalk();
    if (lines.length) await speak(lines, VOICE[next.lang] ?? "en-IN", mine);
    if (mine !== generation) return;
    if (!["open", "confirming"].includes(next.phase) || next.controller === "human") {
      mode("done", "Call ended");
      return void setTimeout(() => mine === generation && hangUp(), 1500);
    }
    if (canTalk()) listen(mine);
    else {
      mode("waiting", "Your turn: type your answer");
      typed.focus();
    }
  }

  /** An address may only be spoken into software that keeps it on this device. */
  function canTalk() {
    return !!Recognition && (!chat?.addressOpen || packs[language]?.state === "available");
  }

  async function checkPack(code) {
    if (!Recognition?.available || packs[code]?.state === "available") return;
    for (const lang of PACKS[code] ?? []) {
      try {
        const state = await Recognition.available({ langs: [lang], processLocally: true });
        if (state !== "unavailable") return void (packs[code] = { lang, state });
      } catch { /* An older browser: speech cannot stay on the device. */ }
    }
  }

  async function download() {
    const code = language, mine = generation, p = packs[code];
    pack.disabled = true;
    pack.textContent = "Downloading…";
    try {
      if (await Recognition.install({ langs: [p.lang], processLocally: true })) p.state = "available";
      else delete packs[code];
    } catch { delete packs[code]; }
    pack.disabled = false;
    if (mine !== generation || state !== "active" || code !== language) return;
    drawTalk();
    if (canTalk()) { hush(); listen(mine); }
    else note.textContent = "The download did not work. Please type your answer.";
  }

  function drawTalk() {
    const talk = canTalk(), p = packs[language], onDevice = p?.state === "available";
    languages.hidden = !Recognition || (chat.addressOpen && !Recognition.available);
    drawLanguages();
    controls.querySelector(".talk").hidden = !talk;
    pack.hidden = !p || onDevice || !Recognition.install;
    pack.textContent = `Keep my voice on this device (${NAMES[language]} download)`;
    note.textContent = onDevice ? "Your voice stays on this device."
      : chat.addressOpen ? "Please type your address, so it is not sent to any speech service."
      : talk ? "Your browser's speech service turns your voice into text." : "This browser cannot listen, so type your answers. Chrome and Edge can.";
  }

  /** Browsers load their voices late, so the first call may have to wait a moment for the list. */
  async function findVoice(lang) {
    const synth = window.speechSynthesis;
    if (!synth) return null;
    if (!synth.getVoices().length) await new Promise((done) => { synth.addEventListener("voiceschanged", done, { once: true }); setTimeout(done, 700); });
    // Online voices send the words to the browser maker, so lines that may hold an address use a voice on the device.
    const usable = synth.getVoices().filter((v) => v.localService || chat.reason !== "ADDRESS_ISSUE");
    return usable.find((v) => v.lang.replace("_", "-") === lang) ?? usable.find((v) => v.lang.startsWith(lang.slice(0, 2))) ?? null;
  }

  async function speak(lines, lang, mine) {
    const voice = await findVoice(lang);
    if (mine !== generation) return;
    if (voice) return speakHere(spoken(lines.map((m) => m.body).join("\n")), voice, lang, mine);
    for (const m of lines) {
      if (mine !== generation || !spoken(m.body)) continue;
      try { await play(m.id, mine); } catch { /* The words are on the screen too. */ }
    }
  }

  /** No voice for this language on the device: our own server speaks the line. */
  async function play(messageId, mine) {
    const res = await fetch(`/api/chat/${id}/speech/${messageId}`);
    if (!res.ok) throw new Error("no speech");
    const sound = await audio.decodeAudioData(await res.arrayBuffer());
    if (mine !== generation || panel.dataset.mode !== "speaking") return;
    await new Promise((resolve) => {
      const source = audio.createBufferSource();
      source.buffer = sound;
      source.connect(audio.destination);
      const timer = setTimeout(resolve, sound.duration * 1000 + 1500);
      source.onended = () => { clearTimeout(timer); resolve(); };
      playing = source;
      source.start();
    });
  }

  function speakHere(text, voice, lang, mine) {
    const synth = window.speechSynthesis;
    if (!text) return Promise.resolve();
    return new Promise((resolve) => {
      const u = new SpeechSynthesisUtterance(text);
      u.lang = lang;
      u.voice = voice;
      // Some browsers never report the end of a sentence; do not leave the customer waiting for it.
      const timer = setTimeout(done, 4000 + text.length * 110);
      function done() { clearTimeout(timer); resolve(); }
      u.onend = u.onerror = done;
      synth.cancel();
      if (mine === generation) synth.speak(u);
      else done();
    });
  }

  function listen(mine) {
    if (!canTalk() || state !== "active") return;
    recogniser?.abort();
    const r = (recogniser = new Recognition());
    r.lang = language;
    const onDevice = packs[language]?.state === "available";
    if (onDevice) {
      r.lang = packs[language].lang;
      r.processLocally = true;
      // If the browser would not keep this setting, the address must not be spoken.
      if (r.processLocally !== true) { delete packs[language]; drawTalk(); if (!canTalk()) return mode("waiting", "Your turn: type your answer"); }
    }
    r.interimResults = true;
    let final = "", problem = null;
    r.onresult = (e) => {
      const text = [...e.results].map((x) => x[0].transcript).join(" ").trim();
      heard.textContent = text;
      if (e.results[e.results.length - 1].isFinal) final = text;
    };
    r.onerror = (e) => { problem = e.error; };
    r.onend = () => {
      if (mine !== generation || recogniser !== r) return;
      recogniser = null;
      if (final) return void say(final);
      mode("waiting", problem === "not-allowed" || problem === "service-not-allowed" ? "The microphone is blocked. Type your answer, or allow it and press Talk." : "I did not hear you. Press Talk, or type.");
    };
    heard.textContent = "";
    mode("listening", "Listening");
    try { r.start(); } catch (err) { recogniser = null; mode("waiting", "Press Talk to answer, or type."); }
  }

  async function say(text) {
    if (state !== "active" || panel.dataset.mode === "thinking") return;
    const mine = ++generation;
    recogniser?.abort();
    recogniser = null;
    hush();
    heard.textContent = text;
    mode("thinking", "One moment");
    const before = chat.messages.length;
    try {
      const next = await api(`/api/chat/${id}/messages`, { method: "POST", body: { text } });
      if (mine === generation) await reply(next, before, mine);
    } catch (err) {
      if (mine !== generation) return;
      fail(err);
      mode("waiting", "That did not go through. Please try again.");
    }
  }

  function drawLanguages() {
    languages.replaceChildren(...Object.entries(NAMES).map(([code, name]) => h("button", { type: "button", lang: code, "aria-pressed": String(code === language), onclick: async () => {
      const mine = generation;
      language = code;
      hush();
      recogniser?.abort();
      recogniser = null;
      await checkPack(code);
      if (mine !== generation || language !== code) return;
      drawTalk();
      if (canTalk()) listen(mine);
      else mode("waiting", "Your turn: type your answer");
    } }, name)));
  }

  /** Called with every fresh copy of the chat. */
  return {
    get active() { return state === "active"; },
    sync(next) {
      if (state !== "active") chat = next;
      if (next.call === "ringing" && state === "idle" && !hangingUp) ring();
      else if (state === "ringing" && next.call !== "ringing") close();
      else if (state === "active" && next.call !== "active" && next.call !== "ringing" && next.controller === "human") close();
    },
    callBack: pickUpFromMissed,
  };

  function pickUpFromMissed() {
    panel.hidden = false;
    caption.textContent = heard.textContent = "";
    pickUp();
  }
}
