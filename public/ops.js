import { api, bubble, day, h, LANG, PAYMENT, REASON, stamp, TMS_STATUS } from "/common.js";

const root = document.getElementById("root");
const STATUS = {
  needs_desk: "Needs the desk", with_human: "With a person", in_chat: "In chat", waiting: "Waiting for reply",
  resolved: "Resolved", closed: "Closed", opted_out: "Opted out",
};
const OUTCOME = {
  reattempt: "Re-attempt booked", address_update: "Address corrected", prepaid: "Switched to online", rto: "Return confirmed",
  opt_out: "Opted out", closed_politely: "Closed politely", no_reply: "No reply", waiting: "Waiting for reply", in_chat: "In chat",
};
const EVENT = {
  delivery_failed: "Delivery failed", ndr_received: "NDR received", contacted: "Customer contacted", not_contacted: "Not contacted",
  replied: "Customer replied", reminder_sent: "Reminder sent", sent_to_desk: "Sent to the desk", human_took_over: "Took over the chat",
  handed_back_to_agent: "Handed back to the agent", reattempt_scheduled: "Re-attempt booked", address_updated: "Address updated",
  switched_to_prepaid: "Switched to online payment", rto_confirmed: "Return confirmed", opted_out: "Customer opted out",
  closed_politely: "Closed politely", write_rejected: "TMS refused the update", write_delayed: "TMS did not answer",
  write_blocked: "Double booking prevented", write_failed: "Update not confirmed", message_after_opt_out: "Customer wrote after STOP",
  call_placed: "Voice call placed", call_answered: "Answered the voice call", call_missed: "Missed the voice call",
  call_declined: "Declined the voice call", call_ended: "Voice call ended",
  phone_dialled: "Phone call placed", phone_failed: "Phone call refused",
  phone_viewed: "Phone number viewed", chat_started_by_desk: "Chat started by the desk",
};
const ACTION = { reattempt: "Book a new slot", address: "Change address", prepaid: "Switch to online payment", rto: "Mark for return" };

let me = null;
const filters = { view: "all", reason: "", brand: "", lang: "", source: "", q: "", page: 1 };
let openId = null;
let brands = [];

const option = (value, label, current) => h("option", { value, selected: value === current }, label);
const toasts = h("div", { class: "toasts", role: "status" });
document.body.append(toasts);
function toast(message, kind = "bad") {
  const t = h("div", { class: `toast ${kind}` }, message);
  toasts.append(t);
  setTimeout(() => t.remove(), 7000);
}
const oops = (err) => (err.status === 401 ? login() : toast(err.message));

// --- sign in -----------------------------------------------------------------------------

function login() {
  me = null;
  stream?.close();
  stream = null;
  const error = h("p", { class: "error", role: "alert", hidden: true });
  const demo = h("div", { class: "demo-logins" });
  api("/api/demo/logins").then((users) => users.length && demo.replaceChildren(h("p", { class: "small muted" }, "Test logins, sandbox data only"),
    h("div", { class: "checks" }, users.map((u) => h("button", { type: "button", onclick: (e) => {
      const f = e.target.closest("form");
      f.email.value = u.email;
      f.password.value = u.password;
      f.requestSubmit();
    } }, `Sign in as ${u.role}`))))).catch(() => {});
  root.replaceChildren(h("main", { class: "login" }, h("form", {
    class: "panel",
    onsubmit: async (e) => {
      e.preventDefault();
      try {
        me = await api("/api/login", { method: "POST", body: Object.fromEntries(new FormData(e.target)) });
        shell();
      } catch (err) {
        error.textContent = err.message;
        error.hidden = false;
      }
    },
  }, h("h1", {}, "NDR desk"), h("label", {}, "Email", h("input", { name: "email", type: "email", required: true, autocomplete: "username" })),
  h("label", {}, "Password", h("input", { name: "password", type: "password", required: true, autocomplete: "current-password" })),
  error, h("button", { class: "primary" }, "Sign in"), demo)));
}

// --- frame -------------------------------------------------------------------------------

const PAGES = { chats: ["Chats", chats], uncontacted: ["Not contacted", uncontacted], metrics: ["Metrics", metricsPage], brands: ["Brand rules", brandsPage] };
let view;
let stream = null;
let onChange = () => {};

function shell() {
  view = h("main", { class: "view" });
  const status = h("span", { class: "small muted" });
  root.replaceChildren(h("div", { class: "console" },
    h("header", { class: "topbar" }, h("span", { class: "brand" }, h("img", { src: "/icon.svg", alt: "", width: "24", height: "24" }), "NDR desk"),
      h("nav", {}, Object.entries(PAGES).map(([k, [label]]) => h("a", { href: `#${k}`, "data-page": k }, label))),
      h("div", { class: "right" }, status, h("span", { class: "small" }, `${me.name} (${me.role})`),
        h("button", { onclick: async () => { await api("/api/logout", { method: "POST" }).catch(() => {}); login(); } }, "Sign out"))),
    view));
  const showStatus = async () => {
    const s = await api("/api/ops/status").catch(() => null);
    if (!s) return;
    status.textContent = s.last_error ? "TMS not answering, retrying" : s.last_poll_at ? `TMS checked ${stamp(s.last_poll_at)}` : s.synced ? "Checking the TMS" : "Loading NDRs from the TMS";
  };
  showStatus();
  setInterval(showStatus, 60_000);

  let timer;
  stream = new EventSource("/api/ops/stream");
  // Bursts of changes become one refresh.
  stream.onmessage = (e) => {
    const { conversation } = JSON.parse(e.data);
    clearTimeout(timer);
    timer = setTimeout(() => onChange(conversation), 400);
  };
  route();
}

function route() {
  if (!me) return;
  const [page, id] = location.hash.slice(1).split("/");
  const key = PAGES[page] ? page : "chats";
  openId = key === "chats" ? id ?? null : null;
  for (const a of root.querySelectorAll("nav a")) a.toggleAttribute("aria-current", false) || (a.dataset.page === key && a.setAttribute("aria-current", "page"));
  onChange = () => {};
  view.replaceChildren(h("p", { class: "empty" }, "Loading"));
  PAGES[key][1]().catch(oops);
}
addEventListener("hashchange", () => {
  const [page, id] = location.hash.slice(1).split("/");
  // Moving between chats keeps the list and its scroll position.
  if (page === "chats" && id && view?.querySelector(".columns")) {
    openId = id;
    openChat().catch(oops);
  } else route();
});

// --- chats -------------------------------------------------------------------------------

let columns, listEl, threadEl, detailEl, tabsEl;

async function chats() {
  if (!brands.length) brands = (await api("/api/ops/brands")).map((b) => b.brand);
  const change = (key) => (e) => {
    filters[key] = e.target.value;
    filters.page = 1;
    loadList().catch(oops);
  };
  let typing;
  tabsEl = h("div", { class: "tabs", role: "group", "aria-label": "Status" });
  listEl = h("div", { class: "list" });
  threadEl = h("div", { class: "thread" }, h("p", { class: "empty" }, "Pick a chat to read it"));
  detailEl = h("div", { class: "detail" });
  columns = h("div", { class: "columns" }, listEl, threadEl, detailEl);
  view.replaceChildren(h("div", { class: "chats" },
    h("div", { class: "filters" }, tabsEl,
      h("select", { "aria-label": "Reason", onchange: change("reason") }, option("", "All reasons", filters.reason), Object.entries(REASON).map(([k, v]) => option(k, v, filters.reason))),
      h("select", { "aria-label": "Brand", onchange: change("brand") }, option("", "All brands", filters.brand), brands.map((b) => option(b, b, filters.brand))),
      h("select", { "aria-label": "Language", onchange: change("lang") }, option("", "All languages", filters.lang), Object.entries(LANG).map(([k, v]) => option(k, v, filters.lang))),
      h("select", { "aria-label": "Source", onchange: change("source") }, [["", "Live and demo"], ["live", "Live only"], ["simulator", "Demo only"], ["eval", "Automated tests"], ["all", "Everything"]].map(([k, v]) => option(k, v, filters.source))),
      h("input", { type: "search", placeholder: "AWB or name", "aria-label": "Search by AWB or name", value: filters.q, oninput: (e) => { clearTimeout(typing); typing = setTimeout(() => change("q")(e), 300); } })),
    columns));
  onChange = (id) => {
    loadList().catch(oops);
    if (id === openId) openChat().catch(oops);
  };
  await loadList();
  if (openId) await openChat();
}

async function loadList() {
  const query = new URLSearchParams(Object.entries(filters).filter(([, v]) => v));
  const { rows, total, counts } = await api(`/api/ops/conversations?${query}`);
  const all = Object.values(counts).reduce((a, b) => a + b, 0);
  const tab = (key, label, n) => h("button", { "aria-pressed": String(filters.view === key), onclick: () => { filters.view = key; filters.page = 1; loadList().catch(oops); } }, `${label} `, h("span", { class: "muted num" }, String(n)));
  tabsEl.replaceChildren(tab("all", "All", all), ...Object.entries(STATUS).filter(([k]) => counts[k] || filters.view === k).map(([k, v]) => tab(k, v, counts[k] ?? 0)));

  const scroll = listEl.scrollTop;
  const pages = Math.ceil(total / 50);
  listEl.replaceChildren(
    ...(rows.length ? rows.map(row) : [h("p", { class: "empty" }, all ? "No chats match these filters." : "No chats yet. They appear here as deliveries fail.")]),
    pages > 1 ? h("div", { class: "filters" },
      h("button", { disabled: filters.page <= 1, onclick: () => { filters.page--; loadList().catch(oops); } }, "Newer"),
      h("span", { class: "small muted num" }, `Page ${filters.page} of ${pages}`),
      h("button", { disabled: filters.page >= pages, onclick: () => { filters.page++; loadList().catch(oops); } }, "Older")) : "");
  listEl.scrollTop = scroll;
  mark();
}
const mark = () => { for (const r of listEl.querySelectorAll(".row")) r.setAttribute("aria-current", String(r.dataset.id === openId)); };

const initials = (name) => name.split(/\s+/).map((w) => w[0]).slice(0, 2).join("").toUpperCase();
const row = (c) => h("button", { class: "row", "data-id": c.id, onclick: () => (location.hash = `chats/${c.id}`) },
  h("span", { class: "top" }, h("span", { class: "face", "aria-hidden": "true" }, initials(c.customer_name)), h("span", { class: "name clip" }, c.customer_name), h("span", { class: "small muted num" }, c.last_message_at ? stamp(c.last_message_at) : "")),
  h("span", { class: "small muted clip" }, `${c.brand}, ${c.city}, ₹${c.amount}`),
  h("span", { class: "small clip" }, `${{ customer: "Customer: ", human: "Desk: " }[c.last_role] ?? ""}${c.last_text ?? "No message sent"}`),
  h("span", { class: "bottom" }, h("span", { class: `tag ${c.status}` }, c.status === "resolved" ? OUTCOME[c.outcome] ?? "Resolved" : STATUS[c.status]), h("span", { class: "small muted" }, `${REASON[c.reason_code]}, ${LANG[c.lang]}`)));

async function openChat() {
  const id = openId;
  const c = await api(`/api/ops/conversations/${id}`);
  if (id !== openId) return;
  columns.classList.add("open");
  mark();
  const s = c.shipment;
  const human = c.controller === "human";
  const act = (fn) => async () => { try { await fn(); await openChat(); await loadList(); } catch (err) { oops(err); } };
  const draft = threadEl.querySelector("textarea")?.value ?? "";
  const sameChat = threadEl.dataset.id === id;

  const text = h("textarea", { rows: 2, placeholder: "Write to the customer", "aria-label": "Message to the customer", onkeydown: (e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); e.target.form.requestSubmit(); } } });
  if (sameChat) text.value = draft;
  const bubbles = h("div", { class: "bubbles" }, c.messages.length ? c.messages.map((m) => bubble(m, "desk")) : h("p", { class: "empty" }, "No message was sent because this customer opted out."));
  threadEl.dataset.id = id;
  threadEl.replaceChildren(
    h("div", { class: "head" },
      h("div", { class: "line" },
        h("div", {}, h("h2", {}, s.customer_name), h("p", { class: "small muted" }, `${s.brand}, ${REASON[s.reason_code]}, ${LANG[c.lang]}`)),
        h("div", { class: "line" },
          h("button", { class: "only-narrow", onclick: () => (location.hash = "chats") }, "Back"),
          h("button", { class: "only-narrow", onclick: () => columns.classList.toggle("show-detail") }, "Details"),
          c.phase === "opted_out" ? null : human
            ? h("button", { onclick: act(() => api(`/api/ops/conversations/${id}/handback`, { method: "POST", body: {} })) }, "Hand back to agent")
            : h("button", { class: "primary", onclick: act(() => api(`/api/ops/conversations/${id}/takeover`, { method: "POST", body: {} })) }, "Take over"))),
      c.phase === "opted_out" ? h("p", { class: "notice" }, "This customer said STOP. Nobody can message them.") : c.desk_reason ? h("p", { class: "notice" }, c.desk_reason) : null,
      ["ringing", "active"].includes(c.call) ? h("p", { class: "notice live" }, c.call === "ringing" ? "Voice call: ringing now" : "Voice call: the customer is on the line") : null,
      human ? h("p", { class: "small muted" }, `${c.assigned_to} has this chat. The agent is quiet.`) : null),
    bubbles,
    human && c.phase !== "opted_out" ? h("form", {
      class: "composer",
      onsubmit: async (e) => {
        e.preventDefault();
        const body = { text: text.value };
        if (!body.text.trim()) return;
        text.value = "";
        try { await api(`/api/ops/conversations/${id}/messages`, { method: "POST", body }); await openChat(); } catch (err) { text.value = body.text; oops(err); }
      },
    }, text, h("button", { class: "primary" }, "Send")) : "");
  bubbles.scrollTop = bubbles.scrollHeight;
  detailEl.replaceChildren(...details(c, act));
}

function details(c, act) {
  const s = c.shipment;
  const phone = h("span", {}, s.phone, " ", h("button", { class: "link small", onclick: async () => { try { phone.replaceChildren((await api(`/api/ops/conversations/${c.id}/reveal-phone`, { method: "POST", body: {} })).phone); } catch (err) { oops(err); } } }, "Show"));
  const facts = [
    ["AWB", s.awb], ["Status", TMS_STATUS[s.tms_status] ?? s.tms_status],
    ["Next visit", s.next_attempt ? `${day(s.next_attempt.date)}, ${s.next_attempt.slot}` : "None booked"],
    ["Address", [s.address.line1, s.address.landmark, s.address.city, s.address.pincode].filter(Boolean).join(", ")],
    ["Payment", `${PAYMENT[s.payment_mode] ?? s.payment_mode}, ₹${s.cod_amount}`], ["Item", s.items.map((i) => i.name).join(", ")],
    ["Courier said", s.courier_remark], ["Phone", phone], ["AI cost", c.llm.length ? `₹${c.llm_cost_inr.toFixed(3)}, ${c.llm.length} calls` : "₹0, handled by rules"],
  ];
  const tms = h("div", { class: "small" });
  const check = h("button", {
    onclick: async () => {
      check.disabled = true;
      tms.textContent = "Asking the TMS";
      try {
        const t = await api(`/api/ops/conversations/${c.id}/tms`);
        tms.replaceChildren(h("ul", { class: "timeline" }, t.timeline.map((e) => h("li", { class: "tms" }, h("strong", {}, e.event.toLowerCase().replaceAll("_", " ")), ` ${e.detail}`, h("div", { class: "muted num" }, stamp(e.at))))));
      } catch (err) { tms.textContent = err.message; }
      check.disabled = false;
    },
  }, "Compare with the TMS");

  return [
    h("section", {}, h("h3", {}, "Shipment"), h("dl", { class: "facts small" }, facts.flatMap(([k, v]) => [h("dt", {}, k), h("dd", {}, v)]))),
    c.phase === "opted_out" ? null : actions(c, act),
    h("section", {}, h("h3", {}, "Timeline"), h("ul", { class: "timeline small" }, c.events.map((e) =>
      h("li", {}, h("strong", {}, EVENT[e.type] ?? e.type), e.detail ? ` ${e.detail}` : "", h("div", { class: "muted num" }, `${stamp(e.at)}, ${e.actor}`)))), h("div", {}, check), tms),
    c.writes.length ? h("section", {}, h("h3", {}, "Updates sent to the TMS"), h("ul", { class: "timeline small" }, c.writes.map((w) =>
      h("li", { class: "tms" }, h("strong", {}, ACTION[w.kind] ?? "Opt out"), ` ${{ succeeded: "done", pending: "waiting for an answer", rejected: `refused (${w.code})`, cancelled: "not sent", failed: "not confirmed" }[w.status] ?? w.status}`,
        h("div", { class: "muted" }, `${w.attempts} ${w.attempts === 1 ? "try" : "tries"}, key ${w.key}…, ${w.actor}`))))) : null,
    c.llm.length ? h("details", {}, h("summary", {}, "What the AI saw"), h("p", { class: "small muted" }, "Exactly what left our server, after masking."),
      c.llm.map((l) => h("pre", {}, `${l.prompt}\n\n${l.model}, ${l.latency_ms} ms${l.ok ? (l.error ? `, ${l.error}` : "") : `, failed: ${l.error}`}`))) : null,
  ].filter(Boolean);
}

/** The next bookable days in India: today to three days ahead, no Sundays. */
function bookableDays() {
  const today = new Date(Date.now() + 5.5 * 3600e3);
  return [0, 1, 2, 3].map((n) => new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate() + n))).filter((d) => d.getUTCDay() !== 0).map((d) => d.toISOString().slice(0, 10));
}

function actions(c, act) {
  const s = c.shipment;
  const booked = !!c.done.reattempt;
  const kind = h("select", { "aria-label": "Action" }, Object.entries(ACTION).map(([k, v]) => option(k, v)));
  const fields = h("div", { class: "fields" });
  const replace = h("input", { type: "checkbox" });
  const input = (name, label, value = "") => h("label", {}, label, h("input", { name, value }));
  const draw = () => {
    fields.replaceChildren(...({
      reattempt: () => [
        h("label", {}, "Day", h("select", { name: "date" }, bookableDays().map((d) => option(d, day(d))))),
        h("label", {}, "Slot", h("select", { name: "slot" }, ["morning", "afternoon", "evening"].map((x) => option(x, x)))),
        booked && me.role === "lead" ? h("div", { class: "checks small" }, h("label", {}, replace, "Replace the booking")) : null,
      ],
      address: () => [input("line1", "Address", s.address.line1), input("landmark", "Landmark", s.address.landmark ?? ""), input("city", "City", s.address.city), input("pincode", "Pincode", s.address.pincode)],
      prepaid: () => [], rto: () => [input("reason", "Reason")],
    }[kind.value]()).filter(Boolean));
  };
  kind.addEventListener("change", draw);
  draw();
  return h("section", {}, h("h3", {}, "Do it for the customer"),
    booked && me.role !== "lead" ? h("p", { class: "small muted" }, "A visit is already booked. Only a lead can replace it, because the courier may already have it.") : null,
    h("form", {
      class: "action small",
      onsubmit: (e) => {
        e.preventDefault();
        const body = { kind: kind.value, replace: replace.checked, ...Object.fromEntries(new FormData(e.target)) };
        if (!confirm(`${ACTION[body.kind]} for ${s.customer_name}?`)) return;
        act(async () => {
          const r = await api(`/api/ops/conversations/${c.id}/actions`, { method: "POST", body });
          if (r.status === "succeeded") toast("Saved in the TMS", "good");
          else toast({ pending: "The TMS has not answered yet. We keep trying; do not send it again.", conflict: "The TMS already has a different outcome for this shipment. Nothing was changed.", rejected: `The TMS refused this (${r.code}).` }[r.status] ?? "Not sent.");
        })();
      },
    }, kind, fields, h("button", {}, "Send to the TMS")));
}

// --- not contacted -----------------------------------------------------------------------

async function uncontacted(page = 1) {
  const [{ rows, total }, status] = await Promise.all([api(`/api/ops/uncontacted?page=${page}`), api("/api/ops/status")]);
  const [from, to] = status.contact_hours;
  const pages = Math.ceil(total / 50);
  view.replaceChildren(h("div", { class: "pad" },
    h("div", {}, h("h1", {}, `${total} failed deliveries not contacted`), h("p", { class: "muted" }, `The agent messages recent failures by itself between ${from}:00 and ${to}:00. Start older ones by hand.`)),
    h("div", { class: "scroll" }, h("table", {}, h("thead", {}, h("tr", {}, ["Customer", "Brand", "Reason", "Failed", "Attempt"].map((x) => h("th", {}, x)), h("th", { class: "num" }, "Amount"), h("th", {}))),
      h("tbody", {}, rows.map((r) => h("tr", {}, h("td", {}, r.customer_name, h("div", { class: "small muted" }, `${r.awb}, ${r.city}`)), h("td", {}, r.brand), h("td", {}, REASON[r.reason_code]), h("td", {}, stamp(r.attempted_at)), h("td", {}, String(r.attempt_no)), h("td", { class: "num" }, `₹${r.amount}`),
        h("td", {}, h("button", { onclick: async (e) => { e.target.disabled = true; try { location.hash = `chats/${(await api(`/api/ops/shipments/${r.id}/start`, { method: "POST", body: {} })).id}`; } catch (err) { e.target.disabled = false; oops(err); } } }, "Start chat"))))))),
    pages > 1 ? h("div", { class: "checks" }, h("button", { disabled: page <= 1, onclick: () => uncontacted(page - 1).catch(oops) }, "Newer"), h("span", { class: "small muted num" }, `Page ${page} of ${pages}`), h("button", { disabled: page >= pages, onclick: () => uncontacted(page + 1).catch(oops) }, "Older")) : null));
}

// --- metrics -----------------------------------------------------------------------------

const pct = (a, b) => (b ? `${Math.round((100 * a) / b)}%` : "0%");
const took = (s) => (s === null ? "No data" : s < 90 ? `${Math.round(s)} s` : s < 5400 ? `${Math.round(s / 60)} min` : `${(s / 3600).toFixed(1)} h`);

async function metricsPage(source = "") {
  const m = await api(`/api/ops/metrics${source ? `?source=${source}` : ""}`);
  onChange = () => metricsPage(source).catch(oops);
  const tile = (label, value, note) => h("div", { class: "tile" }, h("span", { class: "small muted" }, label), h("span", { class: "value num" }, value), h("span", { class: "small muted" }, note));
  const bars = (title, rows, names) => {
    const grid = h("div", { class: "bars small" }, rows.flatMap((r) => {
      const fill = h("div", { class: "fill" });
      fill.style.width = `${r.contacted ? (100 * r.rescued) / r.contacted : 0}%`;
      return [h("span", {}, names[r.key] ?? r.key), h("div", { class: "track", title: `${r.rescued} of ${r.contacted} rescued` }, fill), h("span", { class: "num" }, `${pct(r.rescued, r.contacted)}, ${r.rescued} of ${r.contacted}`)];
    }));
    return h("section", {}, h("h3", {}, title), rows.length ? grid : h("p", { class: "muted small" }, "No chats yet."));
  };
  const steps = [["Contacted", m.contacted], ["Replied", m.replied], ["Resolved", m.resolved], ["Rescued", m.rescued]];
  const funnel = h("div", { class: "funnel" }, steps.map(([label, n]) => {
    const fill = h("div", { class: "fill" });
    fill.style.width = `${m.contacted ? (100 * n) / m.contacted : 0}%`;
    return h("div", { class: "step" }, h("div", { class: "line" }, h("strong", {}, label), h("span", { class: "num" }, `${n}, ${pct(n, m.contacted)}`)), h("div", { class: "track" }, fill));
  }));
  view.replaceChildren(h("div", { class: "pad" },
    h("div", { class: "checks" }, h("h1", {}, "Metrics"), h("select", { "aria-label": "Source", onchange: (e) => metricsPage(e.target.value).catch(oops) }, [["", "Live and demo"], ["live", "Live only"], ["simulator", "Demo only"], ["eval", "Automated tests"], ["all", "Everything"]].map(([k, v]) => option(k, v, source)))),
    funnel,
    h("div", { class: "tiles" },
      tile("Rescued", pct(m.rescued, m.contacted), `${m.rescued} of ${m.contacted} contacted`),
      tile("Contacted in 30 min", pct(m.within_30, m.contacted), `${m.within_30} of ${m.contacted}, target 95%`),
      tile("Time to resolve", took(m.median_seconds), "median, target under 2 h"),
      tile("Cost per rescue", m.cost_per_rescue === null ? "No data" : `₹${m.cost_per_rescue.toFixed(2)}`, `₹${m.cost_inr.toFixed(2)} in total, limit ₹10`),
      tile("With the desk", String(m.with_desk), "waiting for or with a person"),
      tile("Voice calls", String(m.called), `${m.call_answered} answered, ${m.call_rescued} rescued`),
      tile("Returns", String(m.returned), "customer confirmed"),
      tile("Opted out", String(m.opted_out), "never messaged again")),
    h("p", { class: "small muted" }, `Rescued means a new visit, a corrected address or a switch to online payment was confirmed by the customer and accepted by the TMS. The sandbox does not report the final delivery. TMS updates: ${m.writes.ok} done, ${m.writes.retried} needed a retry, ${m.writes.pending} waiting, ${m.writes.failed} not confirmed.`),
    h("div", { class: "charts" }, bars("Rescued by failure reason", m.by_reason, REASON), bars("Rescued by language", m.by_lang, LANG),
      h("section", {}, h("h3", {}, "Where chats ended up"), h("table", {}, h("tbody", {}, m.by_outcome.map((o) => h("tr", {}, h("td", {}, OUTCOME[o.key] ?? o.key), h("td", { class: "num" }, String(o.n))))))))));
}

// --- brand rules -------------------------------------------------------------------------

async function brandsPage() {
  const list = await api("/api/ops/brands");
  const lead = me.role === "lead";
  const line = (b) => {
    const tone = h("select", { disabled: !lead, "aria-label": `Tone for ${b.brand}` }, option("plain", "Plain", b.tone), option("warm", "Warm", b.tone));
    const box = (group, key, label) => h("label", {}, h("input", { type: "checkbox", value: key, "data-group": group, checked: b[group].includes(key), disabled: !lead }), label);
    const note = h("span", { class: "small muted" });
    const tr = h("tr", {}, h("td", {}, b.brand), h("td", {}, tone),
      h("td", {}, h("div", { class: "checks" }, Object.entries({ reattempt: "New slot", address: "Address", prepaid: "Online payment", rto: "Return" }).map(([k, v]) => box("allowed", k, v)))),
      h("td", {}, h("div", { class: "checks" }, Object.entries(LANG).map(([k, v]) => box("languages", k, v)))),
      h("td", {}, lead ? h("button", { onclick: async () => {
        const pick = (g) => [...tr.querySelectorAll(`[data-group=${g}]:checked`)].map((x) => x.value);
        try { await api(`/api/ops/brands/${encodeURIComponent(b.brand)}`, { method: "PUT", body: { tone: tone.value, allowed: pick("allowed"), languages: pick("languages") } }); note.textContent = "Saved"; } catch (err) { oops(err); }
      } }, "Save") : null, " ", note));
    return tr;
  };
  view.replaceChildren(h("div", { class: "pad" },
    h("div", {}, h("h1", {}, "Brand rules"), h("p", { class: "muted" }, "What the agent may do for each brand. Anything switched off goes to the desk. Discounts and refunds are never offered, for any brand.")),
    h("div", { class: "scroll" }, h("table", {}, h("thead", {}, h("tr", {}, ["Brand", "Tone", "Agent may do", "Languages", ""].map((x) => h("th", {}, x)))), h("tbody", {}, list.map(line))))));
}

// --- go ----------------------------------------------------------------------------------

try {
  me = await api("/api/me");
  shell();
} catch {
  login();
}
