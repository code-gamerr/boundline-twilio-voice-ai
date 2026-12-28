/* BoundLine Mission Control — every value rendered here comes from the backend. */
const state = {
  intents: [],
  selectedId: null,
  config: null,
  health: null,
  loaded: false,
  loadError: null,
  sseState: "connecting",
  ws: null,
  callSid: null,
  callIntentId: null,
  callActive: false,
  currentAgentBubble: null,
  currentAgentText: "",
  interruptCount: 0,
  dtmfMasked: "",
  language: "en-US",
  events: [],
  calls: new Map(), // callSid -> { intentId, startedAt, endedAt, events: [] }
  localCalls: [], // browser-simulator calls started from this tab
  verify: {}, // receiptId -> { state, valid }
  seenStages: new Set()
};

const $ = (id) => document.getElementById(id);
const MAX_EVENTS = 300;

/* ---------- helpers ---------- */
function esc(v) {
  return String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}

function currencySymbol(code) {
  try {
    const part = new Intl.NumberFormat("en-US", { style: "currency", currency: code || "USD" })
      .formatToParts(0)
      .find((p) => p.type === "currency");
    return part ? part.value : code || "";
  } catch {
    return code || "";
  }
}

function money(amount, currency) {
  if (amount === null || amount === undefined || Number.isNaN(Number(amount))) return "—";
  const n = Number(amount).toLocaleString("en-US", { maximumFractionDigits: 2 });
  return `<span class="money"><span class="cur">${esc(currencySymbol(currency))}</span><span class="amt">${esc(n)}</span></span>`;
}

function fmtTime(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

function fmtDateTime(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

function humanStatus(s) {
  return String(s || "").replace(/_/g, " ").toLowerCase().replace(/^\w/, (c) => c.toUpperCase());
}

const SHORT_STATUS = {
  PENDING_VOICE_APPROVAL: "Pending",
  MODIFIED_AND_APPROVED: "Capped",
  APPROVED: "Approved",
  BLOCKED: "Blocked",
  ESCALATED: "Escalated"
};
function shortStatus(s) {
  return SHORT_STATUS[s] || humanStatus(s);
}

function statusClass(status) {
  if (status === "APPROVED" || status === "MODIFIED_AND_APPROVED") return "badge-ok";
  if (status === "BLOCKED") return "badge-bad";
  if (status === "ESCALATED") return "badge-ember";
  if (status === "PENDING_VOICE_APPROVAL") return "badge-pending";
  return "badge-neutral";
}

let toastTimer;
function toast(text) {
  const el = $("toast");
  el.textContent = text;
  el.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove("show"), 2600);
}

async function copyText(text, label) {
  try {
    await navigator.clipboard.writeText(text);
    toast(`${label} copied`);
  } catch {
    const ta = document.createElement("textarea");
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand("copy"); toast(`${label} copied`); } catch { toast("Copy failed"); }
    ta.remove();
  }
}

function selectedIntent() {
  return state.intents.find((i) => i.id === state.selectedId) || state.intents[0] || null;
}

/* ---------- status pills ---------- */
function setStat(id, kind, value) {
  const el = $(id);
  el.className = `stat stat-${kind}`;
  el.querySelector("b").textContent = value;
}

function renderStatus() {
  if (state.health) {
    setStat("pill-health", state.health.ok ? "ok" : "bad", state.health.ok ? "Healthy" : "Degraded");
  } else if (state.loadError) {
    setStat("pill-health", "bad", "Unreachable");
  }
  const sseMap = { connecting: ["wait", "Connecting"], live: ["ok", "Live"], reconnecting: ["warn", "Reconnecting"] };
  const [sk, sv] = sseMap[state.sseState] || sseMap.connecting;
  setStat("pill-sse", sk, sv);

  if (state.config) {
    setStat("pill-twilio", state.config.twilioConfigured ? "ok" : "warn",
      state.config.twilioConfigured ? (state.config.twilioPhoneNumber || "Configured") : "Simulator");
    setStat("pill-llm", "ok", state.config.llmProvider || "—");
    $("pin-hint").textContent = state.config.demoPinHint ? `PIN: ${state.config.demoPinHint}` : "";
  }
  if (state.callActive) setStat("pill-ws", "live", "Connected");
  else setStat("pill-ws", "idle", "Idle");
}

function renderBoot() {
  const b = $("boot-banner");
  if (state.loaded && !state.loadError) { b.hidden = true; return; }
  b.hidden = false;
  if (state.loadError) {
    b.className = "boot-banner error";
    b.innerHTML = `<span>Could not reach the BoundLine backend (${esc(state.loadError)}). Retrying…</span>`;
  } else {
    b.className = "boot-banner";
    b.innerHTML = `<span class="spinner" aria-hidden="true"></span><span>Connecting to the BoundLine backend. A cold start on the free host can take up to a minute.</span>`;
  }
}

/* ---------- call/event bookkeeping ---------- */
function callRecord(callSid) {
  if (!state.calls.has(callSid)) state.calls.set(callSid, { callSid, intentId: null, startedAt: null, endedAt: null, events: [] });
  return state.calls.get(callSid);
}

function callsForIntent(intentId) {
  return Array.from(state.calls.values())
    .filter((c) => c.intentId === intentId)
    .sort((a, b) => String(a.startedAt || "").localeCompare(String(b.startedAt || "")));
}

function recordServerEvent(evt) {
  const { type, payload = {}, ts } = evt;
  if (type === "init") return;
  state.events.unshift({ type, payload, ts });
  if (state.events.length > MAX_EVENTS) state.events.length = MAX_EVENTS;

  if (type === "call_started" && payload.callSid) {
    const c = callRecord(payload.callSid);
    c.intentId = payload.intentId || c.intentId;
    c.startedAt = ts;
    c.direction = payload.direction;
    c.from = payload.from;
  } else if (type === "call_event" && payload.callSid) {
    const c = callRecord(payload.callSid);
    if (payload.intentId) c.intentId = payload.intentId;
    c.events.push({ ...payload, ts: payload.ts || ts });
  } else if (type === "call_ended" && payload.callSid) {
    const c = callRecord(payload.callSid);
    if (payload.intentId) c.intentId = payload.intentId;
    c.endedAt = payload.endedAt || ts;
    c.summary = payload;
  }
}

/* ---------- incident hero + timeline ---------- */
const CHECK = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>';

function buildTimeline(intent) {
  const calls = callsForIntent(intent.id);
  const local = state.localCalls.filter((c) => c.intentId === intent.id);
  const rcp = intent.receipt;
  const firstCall = calls[0] || null;
  const localFirst = local[0] || null;

  const allEvents = calls.flatMap((c) => c.events.map((e) => ({ ...e, callSid: c.callSid })));
  const prompts = allEvents.filter((e) => e.kind === "caller_prompt");
  const pinOk = allEvents.find((e) => e.kind === "dtmf_verified");
  const pinDigits = allEvents.filter((e) => e.kind === "dtmf_digit");
  const pinBad = allEvents.filter((e) => e.kind === "dtmf_rejected");
  const decisionReply = allEvents.find((e) => e.kind === "agent_reply" &&
    (e.toolCalls || []).some((t) => ["request_dtmf_pin", "propose_cap_modification", "block_action", "escalate_to_security"].includes(t.name)));

  const steps = [];

  // 1. Agent attempts payment
  steps.push({
    key: "attempt", label: "Agent attempts payment", state: "done",
    detail: `${intent.agentName} → ${intent.payee}`, time: intent.createdAt
  });

  // 2. Risk flagged
  const p = intent.policy || {};
  const flagged = Boolean(p.requiresVoiceVerification);
  steps.push({
    key: "risk", label: flagged ? "Risk flagged" : "Policy checked", state: "done",
    detail: `Risk ${p.riskScore ?? "—"}/100 · ${(p.violations || []).length} polic${(p.violations || []).length === 1 ? "y flag" : "y flags"}`,
    time: null
  });

  // 3. Call placed
  let callStep = { key: "call", label: "Call placed", state: "todo", detail: "Waiting for a call to the owner" };
  if (firstCall) {
    callStep = { ...callStep, state: "done", time: firstCall.startedAt,
      detail: `${firstCall.callSid}${firstCall.endedAt || rcp ? " · ended" : " · in progress"}` };
  } else if (localFirst) {
    callStep = { ...callStep, state: "done", time: localFirst.startedAt,
      detail: `${localFirst.callSid} · browser simulator` };
  } else if (rcp && rcp.callSid) {
    callStep = { ...callStep, state: "done", detail: rcp.callSid };
  }
  if (calls.length > 1) callStep.detail += ` · ${calls.length} calls`;
  steps.push(callStep);

  // 4. Owner's voice decision
  let dec = { key: "decision", label: "Owner's voice decision", state: "todo", detail: "Awaiting the owner" };
  if (prompts.length) {
    const last = prompts[prompts.length - 1];
    dec = { ...dec, state: "done", time: (decisionReply || last).ts,
      detail: `“${last.text}”${prompts.length > 1 ? ` · ${prompts.length} turns` : ""}` };
  } else if (rcp) {
    dec = { ...dec, state: "done", detail: humanStatus(rcp.verdict) };
  }
  steps.push(dec);

  // 5. PIN confirmed
  let pin = { key: "pin", label: "PIN confirmed", state: "todo", detail: "Out-of-band keypad PIN" };
  if (pinOk) {
    pin = { ...pin, state: "done", time: pinOk.ts, detail: "DTMF PIN verified" };
  } else if (rcp && rcp.verifiedByDtmf) {
    pin = { ...pin, state: "done", detail: "DTMF PIN verified" };
  } else if (rcp && !rcp.verifiedByDtmf) {
    pin = { ...pin, state: "skipped", detail: `Not required for ${humanStatus(rcp.verdict).toLowerCase()}` };
  } else if (pinBad.length) {
    pin = { ...pin, state: "bad", time: pinBad[pinBad.length - 1].ts, detail: `PIN rejected · ${pinBad.length} attempt${pinBad.length === 1 ? "" : "s"}` };
  } else if (pinDigits.length) {
    pin = { ...pin, state: "current", detail: `${pinDigits[pinDigits.length - 1].maskedLength || 0} of 4 digits entered` };
  } else if (decisionReply && (decisionReply.toolCalls || []).some((t) => t.name === "request_dtmf_pin")) {
    pin = { ...pin, state: "current", detail: "PIN requested on the keypad" };
  }
  steps.push(pin);

  // 6. Verdict signed
  let sig = { key: "signed", label: "Verdict signed", state: "todo", detail: "No receipt yet" };
  if (rcp) {
    sig = { ...sig, state: "done", time: rcp.issuedAt, detail: `${rcp.receiptId} · ${humanStatus(rcp.verdict)}` };
  }
  steps.push(sig);

  // Mark the first unfinished step as current
  if (!rcp) {
    const idx = steps.findIndex((s) => s.state === "todo");
    if (idx >= 0 && !steps.some((s) => s.state === "current")) steps[idx].state = "current";
  }
  return steps;
}

function renderIncident() {
  const intent = selectedIntent();
  const title = $("incident-title");
  if (!intent) {
    title.textContent = state.loaded ? "No agent payments in the queue" : state.loadError ? "Backend unavailable" : "Loading incidents…";
    $("incident-sub").textContent = state.loaded ? "New agent payment intents will appear here as soon as the backend receives them." : "";
    $("selected-id").textContent = "—";
    $("incident-figures").innerHTML = "";
    $("risk-dial").innerHTML = "";
    $("timeline").innerHTML = "";
    return;
  }
  const cur = intent.currency;
  $("selected-id").textContent = intent.id;
  $("incident-kicker").textContent = intent.status === "PENDING_VOICE_APPROVAL" ? "Paused · awaiting owner" : "Resolved incident";
  title.innerHTML = `${esc(intent.agentName)} <span class="to">wants to pay</span> ${money(intent.requestedAmount, cur)} <span class="to">to</span> ${esc(intent.payee)}`;
  $("incident-sub").textContent = intent.purpose || "";

  const delta = Number(intent.requestedAmount) - Number(intent.approvedBudget);
  const figs = [
    `<div class="figure req"><small>Agent requested</small><div class="v">${money(intent.requestedAmount, cur)}</div></div>`,
    `<div class="figure cap"><small>Pre-approved cap</small><div class="v">${money(intent.approvedBudget, cur)}</div></div>`
  ];
  if (delta > 0) figs.push(`<div class="figure delta"><small>Over cap</small><div class="v">+${money(delta, cur)}</div></div>`);
  if (intent.receipt) figs.push(`<div class="figure approved"><small>Approved amount</small><div class="v">${money(intent.receipt.approvedAmount, cur)}</div></div>`);
  figs.push(`<div class="figure"><small>Status</small><div class="v"><span class="badge ${statusClass(intent.status)}" title="${esc(humanStatus(intent.status))}">${esc(shortStatus(intent.status))}</span></div></div>`);
  $("incident-figures").innerHTML = figs.join("");

  const score = Math.max(0, Math.min(100, Number(intent.policy?.riskScore) || 0));
  const R = 56, C = 2 * Math.PI * R;
  $("risk-dial").innerHTML = `
    <svg viewBox="0 0 132 132" aria-hidden="true">
      <circle class="track" cx="66" cy="66" r="${R}" fill="none" stroke-width="9"/>
      <circle class="arc lvl-${esc(intent.policy?.riskLevel || "")}" cx="66" cy="66" r="${R}" fill="none" stroke-width="9"
        stroke-dasharray="${C.toFixed(2)}" stroke-dashoffset="${(C * (1 - score / 100)).toFixed(2)}"/>
    </svg>
    <div class="center"><div class="score">${esc(intent.policy?.riskScore ?? "—")}</div><div class="of">/ 100</div><div class="lvl">${esc(intent.policy?.riskLevel || "")} RISK</div></div>`;

  const steps = buildTimeline(intent);
  $("timeline").innerHTML = steps.map((s, i) => {
    const id = `${intent.id}:${s.key}:${s.state}`;
    const isNew = s.state === "done" && !state.seenStages.has(id) && state.seenStages.size > 0;
    if (s.state === "done") state.seenStages.add(id);
    const node = s.state === "done" ? CHECK : s.state === "bad" ? "!" : s.state === "skipped" ? "–" : String(i + 1);
    return `<li class="tl-step ${s.state}${isNew ? " new" : ""}">
      <div class="rail"><span class="tl-node">${node}</span></div>
      <span class="tl-label">${esc(s.label)}</span>
      <span class="tl-detail">${esc(s.detail || "")}</span>
      ${s.time ? `<span class="tl-time" title="${esc(s.time)}">${esc(fmtTime(s.time))}</span>` : ""}
    </li>`;
  }).join("");
}

/* ---------- queue ---------- */
function renderQueue() {
  const list = $("intent-list");
  const pending = state.intents.filter((i) => i.status === "PENDING_VOICE_APPROVAL").length;
  $("pending-count").textContent = state.loaded ? `${pending} pending` : "—";

  if (!state.loaded) {
    $("queue-stats").innerHTML = "";
    list.innerHTML = state.loadError
      ? `<div class="state-box error">Queue unavailable while the backend is unreachable.</div>`
      : `<div class="skeleton"></div><div class="skeleton"></div><div class="skeleton"></div>`;
    return;
  }
  if (!state.intents.length) {
    $("queue-stats").innerHTML = "";
    list.innerHTML = `<div class="state-box">The queue is empty. Inject an agent action below to pause one for voice approval.</div>`;
    return;
  }

  const resolved = state.intents.filter((i) => i.receipt).length;
  const exposure = state.intents.filter((i) => i.status === "PENDING_VOICE_APPROVAL").reduce((s, i) => s + (Number(i.requestedAmount) || 0), 0);
  const cur = state.intents[0]?.currency;
  $("queue-stats").innerHTML = `
    <div class="qs"><small>Pending</small><b>${pending}</b></div>
    <div class="qs"><small>Signed</small><b>${resolved}</b></div>
    <div class="qs"><small>At risk</small><b>${money(exposure, cur)}</b></div>`;

  const sel = selectedIntent();
  list.innerHTML = state.intents.map((intent) => `
    <button type="button" role="option" aria-selected="${sel && intent.id === sel.id}" class="intent-card risk-${esc(intent.policy?.riskLevel || "")} ${sel && intent.id === sel.id ? "active" : ""}" data-id="${esc(intent.id)}">
      <div class="intent-top">
        <span class="intent-agent">${esc(intent.agentName)}</span>
        <span class="badge ${statusClass(intent.status)}" title="${esc(humanStatus(intent.status))}">${esc(shortStatus(intent.status))}</span>
      </div>
      <div class="intent-payee">${esc(intent.payee)} · <span class="intent-id">${esc(intent.id)}</span></div>
      <div class="intent-amounts">
        <span>${money(intent.requestedAmount, intent.currency)} <span style="opacity:.6">/ cap</span> ${money(intent.approvedBudget, intent.currency)}</span>
        <span class="badge ${intent.policy?.riskLevel === "CRITICAL" ? "badge-ember" : "badge-neutral"}">Risk ${esc(intent.policy?.riskScore ?? "—")}</span>
      </div>
    </button>`).join("");

  list.querySelectorAll(".intent-card").forEach((card) => {
    card.onclick = () => {
      state.selectedId = card.dataset.id;
      renderAll();
    };
  });
}

/* ---------- evidence: diff + receipt ---------- */
function renderDiff(intent) {
  const card = $("diff-card");
  if (!intent) {
    card.innerHTML = `<div class="state-box">${state.loaded ? "Select an incident to inspect its policy diff." : "Loading policy diff…"}</div>`;
    return;
  }
  const v = intent.policy?.violations || [];
  card.innerHTML = `
    <div class="card-title"><span>Policy intent diff</span><span>${esc(intent.category || "")}</span></div>
    <div class="diff-grid">
      <div class="diff-box cap"><small>Pre-approved cap</small><strong>${money(intent.approvedBudget, intent.currency)}</strong></div>
      <div class="diff-box req"><small>Agent requested</small><strong>${money(intent.requestedAmount, intent.currency)}</strong></div>
    </div>
    <dl class="kv">
      <dt>Purpose</dt><dd>${esc(intent.purpose)}</dd>
      <dt>Reference</dt><dd class="mono">${esc(intent.invoiceRef)}</dd>
      <dt>Vendor</dt><dd>${esc(intent.vendorHistory)}</dd>
      <dt>Requested by</dt><dd>${esc(intent.requestedBy)}</dd>
      <dt>Queued</dt><dd>${esc(fmtDateTime(intent.createdAt))}</dd>
    </dl>
    <div class="violations">
      ${v.length ? v.map((x) => `
        <div class="violation-item sev-${esc(x.severity)}">
          <span class="badge ${x.severity === "CRITICAL" ? "badge-ember" : "badge-neutral"}">${esc(x.severity)}</span>
          <div><span class="code">${esc(x.code)}</span><span class="detail">${esc(x.detail)}</span>
          <span class="exp">Expected: ${esc(x.expected)} · Actual: ${esc(x.actual)}</span></div>
        </div>`).join("") : `<div class="state-box">No policy flags on this intent.</div>`}
    </div>`;
}

function stampClass(verdict) {
  if (verdict === "APPROVED" || verdict === "MODIFIED_AND_APPROVED") return "ok";
  if (verdict === "BLOCKED") return "bad";
  return "neutral";
}

function renderReceipt(intent) {
  const body = $("receipt-body");
  if (!intent) { body.innerHTML = ""; return; }
  const rcp = intent.receipt;
  if (!rcp) {
    body.innerHTML = `
      <div class="receipt-empty">
        <strong>No signed receipt for ${esc(intent.id)} yet</strong>
        <p>Status: ${esc(humanStatus(intent.status))}. A receipt is minted when the owner blocks or escalates by voice, or confirms an approval with the DTMF PIN.</p>
      </div>`;
    return;
  }
  const vr = state.verify[rcp.receiptId];
  let verifyHtml = "";
  if (vr?.state === "checking") verifyHtml = `<div class="verify-result pending">Verifying with /api/receipts/verify…</div>`;
  else if (vr?.state === "done") verifyHtml = vr.valid
    ? `<div class="verify-result ok">✓ Signature valid. The receipt is untampered.</div>`
    : `<div class="verify-result bad">✕ Signature invalid. The receipt does not match.</div>`;
  else if (vr?.state === "error") verifyHtml = `<div class="verify-result bad">Verification request failed: ${esc(vr.error)}</div>`;

  body.innerHTML = `
    <article class="receipt" aria-label="Signed verdict receipt ${esc(rcp.receiptId)}">
      <div class="receipt-head">
        <div>
          <div class="receipt-kicker">Verdict receipt · ${esc(rcp.algorithm || "signature")}</div>
          <div class="receipt-id">${esc(rcp.receiptId)}</div>
        </div>
        <div class="stamp ${stampClass(rcp.verdict)}">${esc(humanStatus(rcp.verdict))}</div>
      </div>
      <div class="receipt-amount">
        <small>Approved amount</small>
        ${money(rcp.approvedAmount, intent.currency)}<span class="was">requested ${money(rcp.requestedAmount, intent.currency)}</span>
      </div>
      <dl class="rkv">
        <dt>Payee</dt><dd>${esc(rcp.payee)}</dd>
        <dt>Agent</dt><dd>${esc(rcp.agentName)}</dd>
        <dt>Intent</dt><dd class="mono">${esc(rcp.intentId)}</dd>
        <dt>Decision</dt><dd>${esc(humanStatus(rcp.verdict))}</dd>
        <dt>DTMF PIN</dt><dd>${rcp.verifiedByDtmf ? "Verified out-of-band" : "Not used"}</dd>
        <dt>Call</dt><dd class="mono">${esc(rcp.callSid)}</dd>
        <dt>Issued</dt><dd>${esc(fmtDateTime(rcp.issuedAt))}</dd>
        ${rcp.reason ? `<dt>Reason</dt><dd>${esc(rcp.reason)}</dd>` : ""}
      </dl>
      <div class="sig-block">
        <small><span>${esc(rcp.algorithm || "Signature")}</span><span>${esc(String(rcp.signature || "").length)} hex chars</span></small>
        <div class="sig">${esc(rcp.signature)}</div>
      </div>
      <div class="receipt-actions">
        <button type="button" class="rbtn primary" data-act="verify">Verify signature</button>
        <button type="button" class="rbtn" data-act="copy-sig">Copy signature</button>
        <button type="button" class="rbtn" data-act="copy-json">Copy receipt JSON</button>
      </div>
      ${verifyHtml}
    </article>`;

  body.querySelector('[data-act="verify"]').onclick = () => verifyReceipt(rcp);
  body.querySelector('[data-act="copy-sig"]').onclick = () => copyText(rcp.signature || "", "Signature");
  body.querySelector('[data-act="copy-json"]').onclick = () => copyText(JSON.stringify(rcp, null, 2), "Receipt JSON");
}

async function verifyReceipt(rcp) {
  state.verify[rcp.receiptId] = { state: "checking" };
  renderReceipt(selectedIntent());
  try {
    const res = await fetch("/api/receipts/verify", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(rcp)
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    state.verify[rcp.receiptId] = { state: "done", valid: Boolean(data.valid) };
  } catch (err) {
    state.verify[rcp.receiptId] = { state: "error", error: err.message };
  }
  renderReceipt(selectedIntent());
}

function renderLedger() {
  const signed = state.intents.filter((i) => i.receipt);
  $("ledger-count").textContent = state.loaded ? String(signed.length) : "";
  const box = $("ledger-body");
  if (!signed.length) {
    box.innerHTML = `<div class="state-box" style="margin-top:10px">${state.loaded ? "No receipts have been signed yet." : "Loading…"}</div>`;
    return;
  }
  box.innerHTML = `<div class="ledger-list">${signed.map((i) => `
    <button type="button" class="ledger-row" data-id="${esc(i.id)}">
      <span class="rid">${esc(i.receipt.receiptId)}</span>
      <span class="who">${esc(i.receipt.payee)} · ${money(i.receipt.approvedAmount, i.currency)}</span>
      <span class="badge ${statusClass(i.receipt.verdict)}">${esc(shortStatus(i.receipt.verdict))}</span>
    </button>`).join("")}</div>`;
  box.querySelectorAll(".ledger-row").forEach((row) => {
    row.onclick = () => { state.selectedId = row.dataset.id; renderAll(); };
  });
}

/* ---------- live feed ---------- */
const FEED_LABELS = {
  store_reset: ["Demo reset", "k-warn"],
  intent_created: ["Intent queued", "k-warn"],
  intent_verdict: ["Verdict signed", "k-ok"],
  call_started: ["Call started", "k-ember"],
  call_ended: ["Call ended", ""],
  call_event: ["Call event", ""]
};
const KIND_LABELS = {
  setup: ["Call connected", "k-ember"],
  caller_prompt: ["Owner spoke", "k-ember"],
  partial_prompt: ["Owner speaking", ""],
  agent_reply: ["BoundLine replied", ""],
  interrupt: ["Barge-in interrupt", "k-warn"],
  dtmf_digit: ["PIN digit", ""],
  dtmf_cleared: ["PIN cleared", ""],
  dtmf_verified: ["PIN verified", "k-ok"],
  dtmf_rejected: ["PIN rejected", "k-bad"],
  error: ["Error", "k-bad"]
};

function feedText(e) {
  const p = e.payload || {};
  switch (e.type) {
    case "store_reset": return `${(p.intents || []).length} intents restored`;
    case "intent_created": return `${p.intent?.agentName || ""} → ${p.intent?.payee || ""}`;
    case "intent_verdict": return `${humanStatus(p.receipt?.verdict)} · ${p.receipt?.receiptId || ""} · ${p.intent?.payee || ""}`;
    case "call_started": return `${p.intentId || ""} · from ${p.from || "unknown"}`;
    case "call_ended": return `${p.turnCount ?? 0} turns · ${p.interruptCount ?? 0} barge-ins${p.avgFirstTokenMs ? ` · avg first token ${p.avgFirstTokenMs} ms` : ""}`;
    case "call_event":
      if (p.kind === "caller_prompt") return `“${p.text}”`;
      if (p.kind === "agent_reply") return `${p.text || ""}${p.firstTokenMs !== undefined ? ` (${p.firstTokenMs} ms)` : ""}`;
      if (p.kind === "dtmf_digit") return `${p.maskedLength} digit${p.maskedLength === 1 ? "" : "s"} entered (masked)`;
      if (p.kind === "dtmf_verified") return `${humanStatus(p.verdict)} · ${p.receiptId || ""}`;
      if (p.kind === "interrupt") return `Heard until: “${p.utteranceUntilInterrupt || ""}”`;
      if (p.kind === "setup") return `Intent ${p.intentId || ""} · ${p.connectionType || ""}`;
      if (p.kind === "error") return p.message || "";
      return "";
    default: return "";
  }
}

function renderFeed() {
  const list = $("event-feed");
  $("feed-count").textContent = state.events.length ? String(state.events.length) : "";
  if (!state.events.length) {
    list.innerHTML = `<li><div class="state-box" style="grid-column:1/-1">${state.sseState === "live" ? "No events yet. Start a call to see the live stream." : "Waiting for the live event stream…"}</div></li>`;
    return;
  }
  list.innerHTML = state.events.map((e) => {
    let [label, cls] = FEED_LABELS[e.type] || [e.type, ""];
    if (e.type === "call_event") [label, cls] = KIND_LABELS[e.payload?.kind] || [e.payload?.kind || "Call event", ""];
    if (e.type === "intent_verdict" && e.payload?.receipt?.verdict === "BLOCKED") cls = "k-bad";
    const ids = [e.payload?.callSid, e.payload?.intent?.id || e.payload?.intentId].filter(Boolean).join(" · ");
    return `<li class="${cls}">
      <span class="t">${esc(fmtTime(e.ts))}</span><span class="dot"></span>
      <div><div class="kind">${esc(label)}</div>${feedText(e) ? `<div class="txt">${esc(feedText(e))}</div>` : ""}${ids ? `<div class="ids">${esc(ids)}</div>` : ""}</div>
    </li>`;
  }).join("");
}

function renderAll() {
  renderStatus();
  renderBoot();
  renderQueue();
  renderIncident();
  const intent = selectedIntent();
  renderDiff(intent);
  renderReceipt(intent);
  renderLedger();
  renderFeed();
}

/* ---------- transcript / wire ---------- */
function logWire(dir, obj) {
  const el = $("wire-log");
  const line = `[${new Date().toLocaleTimeString()}] ${dir} ${JSON.stringify(obj)}\n`;
  el.textContent = line + el.textContent.slice(0, 8000);
}

function clearTranscriptEmpty() {
  const empty = $("transcript").querySelector(".empty");
  if (empty) empty.remove();
}

function showTranscriptIdle() {
  $("transcript").innerHTML = `<div class="empty">Start a call to hear BoundLine challenge the selected agent's payment in real time.</div>`;
}

function appendMessage(role, text, meta = {}) {
  const box = $("transcript");
  clearTranscriptEmpty();
  const div = document.createElement("div");
  div.className = role === "agent" ? "msg msg-agent" : role === "caller" ? "msg msg-caller" : "msg msg-sys";
  if (role === "sys") {
    div.textContent = text;
  } else {
    const label = role === "agent" ? "BoundLine" : "Owner";
    const tools = (meta.toolCalls || []).map((t) => `<span class="tool-tag">${esc(t.name)}</span>`).join(" ");
    div.innerHTML = `<div class="msg-meta"><span>${label}</span>${tools}</div><div class="msg-body"></div>`;
    div.querySelector(".msg-body").textContent = text;
  }
  box.appendChild(div);
  box.scrollTop = box.scrollHeight;
  return div;
}

function speakText(text, lang = "en-US") {
  if (!$("toggle-tts").checked || !("speechSynthesis" in window)) return;
  try {
    const u = new SpeechSynthesisUtterance(text);
    u.lang = lang;
    u.rate = 1.05;
    u.onstart = () => $("call-banner").classList.add("speaking");
    u.onend = () => $("call-banner").classList.remove("speaking");
    window.speechSynthesis.speak(u);
  } catch {}
}

function setCallControls(active) {
  state.callActive = active;
  $("btn-sim-call").disabled = active;
  $("btn-hangup").disabled = !active;
  $("input-utterance").disabled = !active;
  $("input-utterance").placeholder = active ? "Type what the owner says…" : "Start a call to speak as the owner…";
  $("btn-send").disabled = !active;
  $("btn-interrupt").disabled = !active;
  $("call-banner").className = active ? "call-banner live" : "call-banner idle";
  renderStatus();
}

/* ---------- browser ConversationRelay simulator ---------- */
function startSimulatedCall() {
  const intent = selectedIntent();
  if (!intent) { toast("Select an incident first"); return; }
  if (state.ws) state.ws.close();

  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  const ws = new WebSocket(`${proto}//${location.host}/ws/conversation-relay`);
  state.ws = ws;
  state.callSid = `CA-SIM-${Math.floor(100000 + Math.random() * 900000)}`;
  state.callIntentId = intent.id;
  state.interruptCount = 0;
  state.dtmfMasked = "";
  state.language = "en-US";
  $("dtmf-mask").textContent = "";
  $("metric-interrupts").querySelector("b").textContent = "0";
  $("metric-lang").querySelector("b").textContent = "en-US";
  $("metric-latency").querySelector("b").textContent = "—";
  $("transcript").innerHTML = "";

  ws.onopen = () => {
    setCallControls(true);
    state.localCalls.push({ callSid: state.callSid, intentId: intent.id, startedAt: new Date().toISOString() });
    $("call-state-label").textContent = `On call · ${intent.agentName} → ${intent.payee}`;
    $("call-sid-label").textContent = `CallSid: ${state.callSid} · Intent ${intent.id} · ConversationRelay JSON protocol`;

    const setupMsg = {
      type: "setup",
      sessionId: `VX-${Date.now()}`,
      callSid: state.callSid,
      from: "+1-BROWSER-OWNER",
      to: "+1-BOUNDLINE",
      direction: "outbound-api",
      customParameters: { intentId: intent.id }
    };
    ws.send(JSON.stringify(setupMsg));
    logWire("→", setupMsg);

    const greeting = `BoundLine Security calling. Your ${intent.agentName} requested ${intent.requestedAmount} ${intent.currency === "USD" ? "dollars" : intent.currency || ""} for ${intent.payee}, which exceeds your ${intent.approvedBudget} ${intent.currency === "USD" ? "dollar" : ""} cap. Say details, cap it, approve, or block.`;
    appendMessage("agent", greeting);
    speakText(greeting, "en-US");
    renderIncident();
  };

  ws.onmessage = (evt) => {
    let msg;
    try { msg = JSON.parse(evt.data); } catch { return; }
    logWire("←", msg);

    if (msg.type === "text") {
      if (!state.currentAgentBubble) {
        state.currentAgentText = "";
        state.currentAgentBubble = appendMessage("agent", "");
      }
      state.currentAgentText += msg.token;
      state.currentAgentBubble.querySelector(".msg-body").textContent = state.currentAgentText;
      $("transcript").scrollTop = $("transcript").scrollHeight;
      $("call-banner").classList.add("speaking");

      if (msg.last) {
        speakText(state.currentAgentText, state.language);
        state.currentAgentBubble = null;
        $("call-banner").classList.remove("speaking");
      }
    } else if (msg.type === "language") {
      state.language = msg.ttsLanguage;
      $("metric-lang").querySelector("b").textContent = msg.ttsLanguage;
      appendMessage("sys", `ConversationRelay switched language to ${msg.ttsLanguage}`);
    } else if (msg.type === "end") {
      let handoff = null;
      try { handoff = JSON.parse(msg.handoffData); } catch {}
      appendMessage("sys", handoff?.receiptId
        ? `Call ended · signed receipt ${handoff.receiptId} handed to the paused agent`
        : "Call ended · handoff data emitted to the paused agent");
      ws.close();
    } else if (msg.type === "error") {
      appendMessage("sys", `Protocol error: ${msg.description || "unknown"}`);
    }
  };

  ws.onerror = () => appendMessage("sys", "WebSocket error on the ConversationRelay connection.");

  ws.onclose = () => {
    if (state.ws !== ws) return;
    state.ws = null;
    state.currentAgentBubble = null;
    setCallControls(false);
    $("call-state-label").textContent = "Call ended · verdict synced over the live feed";
  };
}

function sendPrompt(text) {
  if (!state.ws || state.ws.readyState !== 1 || !text.trim()) return;
  if ("speechSynthesis" in window) window.speechSynthesis.cancel();
  state.currentAgentBubble = null;
  appendMessage("caller", text.trim());
  const msg = { type: "prompt", voicePrompt: text.trim(), lang: state.language, last: true };
  state.ws.send(JSON.stringify(msg));
  logWire("→", msg);
  $("input-utterance").value = "";
}

function sendInterrupt() {
  if (!state.ws || state.ws.readyState !== 1) return;
  if ("speechSynthesis" in window) window.speechSynthesis.cancel();
  const heard = (state.currentAgentText || "BoundLine Security calling").slice(0, 48);
  state.interruptCount += 1;
  $("metric-interrupts").querySelector("b").textContent = String(state.interruptCount);
  const msg = { type: "interrupt", utteranceUntilInterrupt: heard, durationUntilInterruptMs: 420 };
  state.ws.send(JSON.stringify(msg));
  logWire("→", msg);
  appendMessage("sys", `Barge-in interrupt sent · context truncated at “${heard}…”`);
  state.currentAgentBubble = null;
}

function sendDtmf(digit) {
  const key = document.querySelector(`#dtmf-keys button[data-digit="${digit}"]`);
  if (key) { key.classList.add("pressed"); setTimeout(() => key.classList.remove("pressed"), 120); }
  if (!state.ws || state.ws.readyState !== 1) { toast("Start a call to use the PIN pad"); return; }
  if (digit === "*") state.dtmfMasked = "";
  else if (digit !== "#") state.dtmfMasked = (state.dtmfMasked + "●").slice(0, 4);
  $("dtmf-mask").textContent = state.dtmfMasked;
  state.ws.send(JSON.stringify({ type: "dtmf", digit }));
  logWire("→", { type: "dtmf", digit: "•" });
  if (state.dtmfMasked.length >= 4 || digit === "#") {
    setTimeout(() => { state.dtmfMasked = ""; $("dtmf-mask").textContent = ""; }, 900);
  }
}

/* ---------- data loading ---------- */
async function fetchJson(url, opts) {
  const res = await fetch(url, opts);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

async function loadInitial(attempt = 0) {
  try {
    const [cfg, health, intents] = await Promise.all([
      fetchJson("/api/config"),
      fetchJson("/healthz"),
      fetchJson("/api/intents")
    ]);
    state.config = cfg;
    state.health = health;
    if (!state.loaded || !state.intents.length) state.intents = intents.intents || [];
    state.loaded = true;
    state.loadError = null;
    if (!state.selectedId && state.intents[0]) state.selectedId = state.intents[0].id;
  } catch (err) {
    state.loadError = err.message || "network error";
    setTimeout(() => loadInitial(attempt + 1), Math.min(15000, 2000 * (attempt + 1)));
  }
  renderAll();
}

function connectSSE() {
  const sse = new EventSource("/api/events");
  sse.onopen = () => { state.sseState = "live"; renderStatus(); };
  sse.onerror = () => { state.sseState = "reconnecting"; renderStatus(); };
  sse.onmessage = (evt) => {
    let data;
    try { data = JSON.parse(evt.data); } catch { return; }
    const { type, payload = {} } = data;
    state.sseState = "live";

    if (type === "init" || type === "store_reset") {
      state.intents = payload.intents || [];
      state.loaded = true;
      state.loadError = null;
      if (type === "store_reset") {
        state.calls.clear();
        state.localCalls = [];
        state.verify = {};
        state.seenStages.clear();
      }
      if (!state.intents.some((i) => i.id === state.selectedId)) state.selectedId = state.intents[0]?.id || null;
    } else if (type === "intent_created" && payload.intent) {
      state.intents = [payload.intent, ...state.intents.filter((i) => i.id !== payload.intent.id)];
      state.selectedId = payload.intent.id;
    } else if (type === "intent_verdict" && payload.intent) {
      const idx = state.intents.findIndex((i) => i.id === payload.intent.id);
      if (idx >= 0) state.intents[idx] = payload.intent; else state.intents.push(payload.intent);
      if (payload.receipt) toast(`Receipt ${payload.receipt.receiptId} signed · ${humanStatus(payload.receipt.verdict)}`);
    } else if (type === "call_event" && payload.kind === "agent_reply" && payload.firstTokenMs !== undefined) {
      if (!state.callSid || payload.callSid === state.callSid) {
        $("metric-latency").querySelector("b").textContent = `${payload.firstTokenMs} ms`;
      }
    }
    recordServerEvent(data);
    renderAll();
  };
}

async function refreshHealth() {
  try { state.health = await fetchJson("/healthz"); } catch { state.health = null; if (state.loaded) state.loadError = state.loadError; }
  renderStatus();
}

/* ---------- wiring ---------- */
function bindTabs() {
  document.querySelectorAll(".tab").forEach((tab) => {
    tab.onclick = () => {
      document.querySelectorAll(".tab").forEach((t) => { t.classList.toggle("active", t === tab); t.setAttribute("aria-selected", String(t === tab)); });
      document.querySelectorAll(".tab-pane").forEach((p) => {
        const on = p.dataset.pane === tab.dataset.tab;
        p.classList.toggle("active", on);
        p.hidden = !on;
      });
    };
  });
}

function init() {
  showTranscriptIdle();
  bindTabs();
  renderAll();
  loadInitial();
  connectSSE();
  setInterval(refreshHealth, 30000);

  $("btn-sim-call").onclick = startSimulatedCall;
  $("btn-hangup").onclick = () => state.ws?.close();
  $("btn-send").onclick = () => sendPrompt($("input-utterance").value);
  $("input-utterance").addEventListener("keydown", (e) => { if (e.key === "Enter") sendPrompt(e.target.value); });
  $("btn-interrupt").onclick = sendInterrupt;
  $("btn-clear-wire").onclick = () => { $("wire-log").textContent = ""; };

  $("btn-reset").onclick = async () => {
    try {
      const data = await fetchJson("/api/intents/reset", { method: "POST" });
      state.intents = data.intents || [];
      toast("Demo queue reset");
    } catch (err) {
      toast(`Reset failed: ${err.message}`);
    }
  };

  $("btn-pstn-call").onclick = async () => {
    const intent = selectedIntent();
    if (!intent) return;
    const to = $("input-phone").value.trim();
    try {
      const res = await fetch("/api/calls/trigger", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ to, intentId: intent.id })
      });
      const data = await res.json();
      if (!res.ok || data.error) {
        appendMessage("sys", data.error || `Call request failed (HTTP ${res.status})`);
      } else if (data.mode === "twilio_pstn") {
        appendMessage("sys", `Twilio call ${data.status} to ${data.to} · CallSid ${data.callSid}`);
      } else {
        appendMessage("sys", "Twilio credentials are not set on the server, so the browser ConversationRelay simulator is starting instead.");
        startSimulatedCall();
      }
    } catch (err) {
      appendMessage("sys", `Call request failed: ${err.message}`);
    }
  };

  document.querySelectorAll(".chip[data-say]").forEach((btn) => {
    btn.onclick = () => {
      if (!state.ws || state.ws.readyState !== 1) {
        startSimulatedCall();
        const wait = setInterval(() => {
          if (state.ws?.readyState === 1) { clearInterval(wait); setTimeout(() => sendPrompt(btn.dataset.say), 250); }
        }, 50);
        setTimeout(() => clearInterval(wait), 5000);
      } else {
        sendPrompt(btn.dataset.say);
      }
    };
  });

  $("dtmf-keys").querySelectorAll("button").forEach((btn) => {
    btn.onclick = () => sendDtmf(btn.dataset.digit);
  });

  $("new-intent-form").onsubmit = async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    try {
      await fetchJson("/api/intents", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          agentName: fd.get("agentName"),
          payee: fd.get("payee"),
          requestedAmount: Number(fd.get("requestedAmount")),
          approvedBudget: Number(fd.get("approvedBudget")),
          purpose: fd.get("purpose"),
          vendorKnown: false,
          nonRefundable: true
        })
      });
      e.target.reset();
      e.target.closest("details").open = false;
    } catch (err) {
      toast(`Could not queue action: ${err.message}`);
    }
  };

  const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (SpeechRec) {
    const rec = new SpeechRec();
    rec.lang = "en-US";
    rec.onresult = (e) => sendPrompt(e.results[0][0].transcript);
    $("btn-mic").onclick = () => {
      if (!state.ws || state.ws.readyState !== 1) startSimulatedCall();
      try { rec.start(); } catch {}
    };
  } else {
    $("btn-mic").disabled = true;
    $("btn-mic").title = "Web Speech API not supported in this browser";
  }
}

init();
