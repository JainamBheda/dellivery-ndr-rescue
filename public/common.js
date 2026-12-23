/** Builds DOM nodes. Text always goes in as text, so customer messages can never become markup. */
export function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props ?? {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (k === "class") el.className = v;
    else if (k in el && typeof v !== "string") el[k] = v;
    else el.setAttribute(k, v === true ? "" : v);
  }
  el.append(...children.flat(3).filter((c) => c !== null && c !== undefined && c !== false));
  return el;
}

export class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}
export async function api(path, { method = "GET", body } = {}) {
  let res;
  try {
    res = await fetch(path, { method, ...(body && { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }) });
  } catch {
    throw new ApiError(0, "Cannot reach the server. Check your connection and try again.");
  }
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(res.status, json.error ?? `The server answered ${res.status}. Please try again.`);
  return json;
}

const IST = { timeZone: "Asia/Kolkata" };
export const clock = (d) => new Intl.DateTimeFormat("en-IN", { ...IST, hour: "numeric", minute: "2-digit" }).format(new Date(d));
export const stamp = (d) => new Intl.DateTimeFormat("en-IN", { ...IST, day: "numeric", month: "short", hour: "numeric", minute: "2-digit" }).format(new Date(d));
export const day = (iso) => new Intl.DateTimeFormat("en-IN", { timeZone: "UTC", weekday: "short", day: "numeric", month: "short" }).format(new Date(iso));

export const REASON = {
  CUSTOMER_NOT_REACHABLE: "Not reachable", ADDRESS_ISSUE: "Address issue", FUTURE_DELIVERY_REQUESTED: "Asked for later",
  CUSTOMER_REFUSED: "Refused", COD_NOT_READY: "Cash not ready",
};
export const LANG = { en: "English", hinglish: "Hinglish", hi: "Hindi", ta: "Tamil" };
export const TMS_STATUS = { NDR: "Delivery failed", REATTEMPT_SCHEDULED: "Re-attempt booked", RTO_CONFIRMED: "Going back to seller" };
export const PAYMENT = { COD: "Cash on delivery", PREPAID_PENDING: "Online, payment link sent", PREPAID: "Paid online" };

export const bubble = (m, mineRole) => h("div", { class: `bubble ${m.role === mineRole || (mineRole === "desk" && m.role !== "customer") ? "right" : ""} ${m.role === "human" ? "human" : ""}` },
  m.role === "human" ? h("span", { class: "who" }, m.author ? `${m.author}, support` : "Support") : null,
  m.body, h("span", { class: "meta" }, m.voice ? "On the call, " : "", clock(m.at ?? m.created_at)));
