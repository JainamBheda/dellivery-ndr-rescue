import { api, h } from "/common.js";

/**
 * The voice call. The browser speaks the agent's fixed replies and turns the customer's speech into text;
 * the text then takes the same path as a typed message, so every safety rule applies unchanged.
 */
const Recognition = window.SpeechRecognition ?? window.webkitSpeechRecognition;
const VOICE = { en: "en-IN", hinglish: "hi-IN", hi: "hi-IN", ta: "ta-IN" };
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

  const status = h("p", { class: "call-status", role: "status" });
  const caption = h("p", { class: "call-caption" });
  const heard = h("p", { class: "call-heard" });
  const orb = h("div", { class: "orb", "aria-hidden": "true" }, h("span", {}, "D"));
  const controls = h("div", { class: "call-controls" });
  const languages = h("div", { class: "call-languages", role: "group", "aria-label": "Language you will speak" });
  const typed = h("input", { maxlength: 2000, autocomplete: "off", placeholder: "Or type here", "aria-label": "Type instead of speaking" });
  const form = h("form", { class: "call-type", onsubmit: (e) => { e.preventDefault(); const t = typed.value.trim(); if (t) { typed.value = ""; say(t); } } }, typed, h("button", {}, "Send"));
  const note = h("p", { class: "call-note" });
  const panel = h("section", { class: "call", hidden: true, role: "dialog", "aria-label": "Voice call from Dellivery" }, h("div", { class: "call-top" }, orb, h("h2", {}, "Dellivery"), status), h("div", { class: "call-words" }, caption, heard), languages, form, controls, note);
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
    form.hidden = languages.hidden = true;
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
    window.speechSynthesis?.cancel();
  }

  function close() {
    generation++;
    state = "idle";
    stopSound();
    panel.hidden = true;
  }

  async function pickUp() {
    stopSound();
    // Safari only allows speech that starts inside a tap, so unlock it before waiting for the server.
    window.speechSynthesis?.speak(new SpeechSynthesisUtterance(""));
    state = "active";
    const mine = ++generation;
    mode("thinking", "Connecting");
    controls.replaceChildren(button("Talk", "talk", () => { window.speechSynthesis?.cancel(); listen(generation); }), button("Hang up", "decline", hangUp));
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
    const canTalk = !!Recognition && !next.typeOnly;
    languages.hidden = !canTalk;
    drawLanguages();
    controls.querySelector(".talk").hidden = !canTalk;
    note.textContent = next.typeOnly ? "Please type your address. It is not sent to any speech service."
      : canTalk ? "Your browser's speech service turns your voice into text." : "This browser cannot listen, so type your answers. Chrome and Edge can.";
    const words = next.messages.slice(before).filter((m) => m.role !== "customer").map((m) => m.body).join("\n");
    if (words) {
      caption.textContent = words;
      mode("speaking", "Speaking");
      await speak(spoken(words), VOICE[next.lang] ?? "en-IN", mine);
    }
    if (mine !== generation) return;
    if (!["open", "confirming"].includes(next.phase) || next.controller === "human") {
      mode("done", "Call ended");
      return void setTimeout(() => mine === generation && hangUp(), 1500);
    }
    if (canTalk) listen(mine);
    else {
      mode("waiting", "Your turn: type your answer");
      typed.focus();
    }
  }

  function speak(text, lang, mine) {
    const synth = window.speechSynthesis;
    if (!synth || !text) return Promise.resolve();
    return new Promise((resolve) => {
      const u = new SpeechSynthesisUtterance(text);
      u.lang = lang;
      const voice = synth.getVoices().find((v) => v.lang.replace("_", "-") === lang) ?? synth.getVoices().find((v) => v.lang.startsWith(lang.slice(0, 2)));
      if (voice) u.voice = voice;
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
    if (!Recognition || chat?.typeOnly || state !== "active") return;
    recogniser?.abort();
    const r = (recogniser = new Recognition());
    r.lang = language;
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
    window.speechSynthesis?.cancel();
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
    languages.replaceChildren(...Object.entries(NAMES).map(([code, name]) => h("button", { type: "button", lang: code, "aria-pressed": String(code === language), onclick: () => {
      language = code;
      drawLanguages();
      window.speechSynthesis?.cancel();
      listen(generation);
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
