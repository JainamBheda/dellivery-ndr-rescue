import { createCall } from "/call.js";
import { api, bubble, day, h, PAYMENT, TMS_STATUS } from "/common.js";

const id = location.pathname.split("/").pop();
const $ = (x) => document.getElementById(x);
const box = $("bubbles");
const input = $("text");
let busy = false;
const call = createCall({ id, mount: document.querySelector(".wa"), onUpdate: (chat, err) => (chat ? render(chat) : fail(err.message)) });

const QUICK = {
  en: { yes: ["Yes", "No"], slots: ["Tomorrow morning", "Tomorrow evening"], pay: "Pay online", no: "I don't want it" },
  hinglish: { yes: ["Haan", "Nahi"], slots: ["Kal subah", "Kal shaam"], pay: "Online pay karna hai", no: "Nahi chahiye" },
  hi: { yes: ["हाँ", "नहीं"], slots: ["कल सुबह", "कल शाम"], pay: "ऑनलाइन भुगतान", no: "नहीं चाहिए" },
  ta: { yes: ["ஆம்", "இல்லை"], slots: ["நாளை காலை", "நாளை மாலை"], pay: "ஆன்லைனில் செலுத்துகிறேன்", no: "வேண்டாம்" },
};

function render(chat) {
  document.title = `${chat.brand} delivery`;
  $("avatar").textContent = chat.brand[0];
  $("title").textContent = `Dellivery for ${chat.brand}`;
  $("subtitle").textContent = chat.controller === "human" ? "You are chatting with our support team" : "Automated assistant";
  box.replaceChildren(...chat.messages.map((m) => bubble(m, "customer")));
  box.scrollTop = box.scrollHeight;

  const reachable = ["open", "confirming"].includes(chat.phase) && chat.controller !== "human";
  $("missed").hidden = !(chat.call === "missed" && reachable);
  $("ring-card").hidden = !reachable || ["ringing", "active"].includes(chat.call);
  $("ring-small").hidden = !chat.tms || $("ring-card").hidden;
  call.sync(chat);

  const q = QUICK[chat.lang] ?? QUICK.en;
  const options = chat.controller === "human" || !["open", "confirming"].includes(chat.phase) ? []
    : chat.phase === "confirming" ? q.yes
    : chat.reason === "ADDRESS_ISSUE" ? []
    : [...(chat.reason === "COD_NOT_READY" ? [q.pay] : []), ...q.slots, ...(chat.reason === "CUSTOMER_REFUSED" ? [q.no] : [])];
  $("quick").replaceChildren(...options.map((text) => h("button", { type: "button", onclick: () => send(text) }, text)));

  if (chat.tms) {
    const t = chat.tms;
    const facts = [
      ["Status", TMS_STATUS[t.status] ?? t.status],
      ["Next visit", t.next_attempt ? `${day(t.next_attempt.date)}, ${t.next_attempt.slot}` : "None booked"],
      ["Address", [t.address.line1, t.address.landmark, t.address.city, t.address.pincode].filter(Boolean).join(", ")],
      ["Payment", PAYMENT[t.payment_mode] ?? t.payment_mode],
      ["Messages", t.opted_out ? "Opted out" : "Allowed"],
      ["AWB", chat.awb],
    ];
    $("facts").replaceChildren(...facts.flatMap(([k, v]) => [h("dt", {}, k), h("dd", {}, v)]));
    $("side").hidden = false;
  }
}

function fail(message) {
  box.append(h("div", { class: "typing error", role: "alert" }, message));
  box.scrollTop = box.scrollHeight;
}

async function send(raw) {
  const text = raw.trim();
  if (!text || busy) return;
  busy = true;
  input.value = "";
  $("quick").replaceChildren();
  box.append(bubble({ role: "customer", body: text, at: new Date() }, "customer"), h("div", { class: "typing", id: "typing" }, "typing…"));
  box.scrollTop = box.scrollHeight;
  try {
    render(await api(`/api/chat/${id}/messages`, { method: "POST", body: { text } }));
  } catch (err) {
    $("typing")?.remove();
    fail(err.message);
    input.value = text;
  } finally {
    busy = false;
    if (!call.active) input.focus();
  }
}

$("composer").addEventListener("submit", (e) => {
  e.preventDefault();
  send(input.value);
});

$("callback").addEventListener("click", () => call.callBack());
for (const button of [$("ring"), $("ring-small")]) button.addEventListener("click", async () => {
  $("ring-error").hidden = true;
  try {
    render(await api(`/api/chat/${id}/call`, { method: "POST", body: { action: "demo" } }));
  } catch (err) {
    if (button.id === "ring-small") return fail(err.message);
    $("ring-error").textContent = err.message;
    $("ring-error").hidden = false;
  }
});

async function refresh() {
  if (busy || call.active) return;
  try {
    render(await api(`/api/chat/${id}`));
  } catch (err) {
    if (err.status === 404) {
      $("composer").hidden = true;
      box.replaceChildren(h("p", { class: "empty" }, "This chat link does not exist. ", h("a", { href: "/" }, "Start a new one")));
    } else fail(err.message);
  }
}
await refresh();
const live = new EventSource(`/api/chat/${id}/stream`);
live.onmessage = refresh;
// Phones drop the stream in the background, so catch up when the tab returns.
document.addEventListener("visibilitychange", () => document.visibilityState === "visible" && refresh());
