const state = {
  intents: [],
  selectedId: "INT-9042",
  ws: null,
  callSid: null,
  isSpeaking: false,
  currentAgentBubble: null,
  currentAgentText: "",
  interruptCount: 0,
  dtmfMasked: ""
};

const $ = (id) => document.getElementById(id);

function statusBadgeClass(status) {
  if (status === "APPROVED" || status === "MODIFIED_AND_APPROVED") return "badge-emerald";
  if (status === "BLOCKED") return "badge-rose";
  if (status === "ESCALATED") return "badge-purple";
  return "badge-amber";
}

function logWire(dir, obj) {
  const el = $("wire-log");
  const line = `[${new Date().toLocaleTimeString()}] ${dir} ${JSON.stringify(obj)}\n`;
  el.textContent = line + el.textContent.slice(0, 6000);
}

function appendMessage(role, text, meta = {}) {
  const box = $("transcript");
  const empty = box.querySelector(".empty-state");
  if (empty) empty.remove();

  const div = document.createElement("div");
  div.className = role === "agent" ? "msg msg-agent" : role === "caller" ? "msg msg-caller" : "msg msg-sys";

  if (role === "sys") {
    div.textContent = text;
  } else {
    const label = role === "agent" ? "BoundLine Voice AI" : "You (Owner)";
    const toolsHtml = (meta.toolCalls || []).map((t) => `<span class="tool-tag">${t.name}</span>`).join(" ");
    div.innerHTML = `<div class="msg-meta"><span>${label}</span>${toolsHtml}</div><div class="msg-body"></div>`;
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
    window.speechSynthesis.speak(u);
  } catch {}
}

function renderIntents() {
  const list = $("intent-list");
  list.innerHTML = "";
  const pending = state.intents.filter((i) => i.status === "PENDING_VOICE_APPROVAL").length;
  $("pending-count").textContent = `${pending} Pending`;

  for (const intent of state.intents) {
    const card = document.createElement("div");
    card.className = `intent-card ${intent.id === state.selectedId ? "active" : ""}`;
    card.innerHTML = `
      <div class="intent-top">
        <span class="intent-agent">${intent.agentName}</span>
        <span class="badge ${statusBadgeClass(intent.status)}">${intent.status.replace(/_/g, " ")}</span>
      </div>
      <div class="intent-payee">${intent.payee}</div>
      <div class="intent-amounts">
        <span>Req: <strong>$${intent.requestedAmount.toLocaleString()}</strong> · Cap: $${intent.approvedBudget.toLocaleString()}</span>
        <span class="badge ${intent.policy.riskScore >= 85 ? "badge-rose" : "badge-amber"}">Risk ${intent.policy.riskScore}</span>
      </div>
    `;
    card.onclick = () => {
      state.selectedId = intent.id;
      renderIntents();
      renderInspector();
    };
    list.appendChild(card);
  }
}

function renderInspector() {
  const intent = state.intents.find((i) => i.id === state.selectedId) || state.intents[0];
  if (!intent) return;
  $("selected-id").textContent = intent.id;

  const violationsHtml = intent.policy.violations
    .map((v) => `<div class="violation-item"><strong>${v.code}</strong>: ${v.detail}</div>`)
    .join("");

  $("diff-card").innerHTML = `
    <div class="card-title">Policy Intent Diff · ${intent.category}</div>
    <div class="diff-row">
      <div class="diff-box"><small>Pre-Approved Cap</small><strong style="color:var(--emerald)">$${intent.approvedBudget.toLocaleString()}</strong></div>
      <div class="diff-box"><small>Agent Requested</small><strong style="color:var(--rose)">$${intent.requestedAmount.toLocaleString()}</strong></div>
    </div>
    <div class="muted-text"><strong>Purpose:</strong> ${intent.purpose}</div>
    <div class="muted-text"><strong>Vendor Check:</strong> ${intent.vendorHistory}</div>
    ${violationsHtml}
  `;

  const rcp = intent.receipt;
  if (!rcp) {
    $("receipt-body").innerHTML = `<span class="muted-text">Status: <strong>${intent.status.replace(/_/g, " ")}</strong> — Start a voice call to verify intent and mint an HMAC-SHA256 receipt.</span>`;
  } else {
    $("receipt-body").innerHTML = `
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:6px;">
        <strong>${rcp.receiptId}</strong>
        <span class="badge ${statusBadgeClass(rcp.verdict)}">${rcp.verdict.replace(/_/g, " ")}</span>
      </div>
      <div class="muted-text">Approved Amount: <strong>$${rcp.approvedAmount.toLocaleString()}</strong> · DTMF Verified: <strong>${rcp.verifiedByDtmf ? "YES (Out-of-Band)" : "NO"}</strong></div>
      <div class="muted-text" style="margin:4px 0;">Reason: ${rcp.reason}</div>
      <div class="receipt-sig">HMAC-SHA256: ${rcp.signature}</div>
      <button id="btn-verify-rcp" class="btn btn-ghost btn-sm" style="margin-top:8px;">Verify Signature Cryptographically</button>
    `;
    $("btn-verify-rcp").onclick = async () => {
      const res = await fetch("/api/receipts/verify", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(rcp)
      }).then((r) => r.json());
      $("btn-verify-rcp").textContent = res.valid ? "✅ Signature Valid (Untampered)" : "❌ Invalid Signature";
    };
  }
}

function setCallControls(active) {
  $("btn-sim-call").disabled = active;
  $("btn-hangup").disabled = !active;
  $("input-utterance").disabled = !active;
  $("btn-send").disabled = !active;
  $("btn-interrupt").disabled = !active;
  $("call-banner").className = active ? "call-banner live" : "call-banner idle";
  $("pill-ws").textContent = active ? "WS: Connected" : "WS: Idle";
  $("pill-ws").className = active ? "pill pill-emerald" : "pill pill-muted";
}

function startSimulatedCall() {
  const intent = state.intents.find((i) => i.id === state.selectedId);
  if (!intent) return;
  if (state.ws) state.ws.close();

  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  const ws = new WebSocket(`${proto}//${location.host}/ws/conversation-relay`);
  state.ws = ws;
  state.callSid = `CA-SIM-${Math.floor(100000 + Math.random() * 900000)}`;
  state.interruptCount = 0;
  state.dtmfMasked = "";
  $("dtmf-mask").textContent = "";
  $("metric-interrupts").textContent = "Interrupts: 0";
  $("transcript").innerHTML = "";

  ws.onopen = () => {
    setCallControls(true);
    $("call-state-label").textContent = `Live Call — Reviewing ${intent.agentName} ($${intent.requestedAmount.toLocaleString()} to ${intent.payee})`;
    $("call-sid-label").textContent = `CallSid: ${state.callSid} · Twilio ConversationRelay JSON Protocol`;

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

    const greeting = `BoundLine Security calling. Your ${intent.agentName} requested ${intent.requestedAmount} dollars for ${intent.payee}, which exceeds your ${intent.approvedBudget} dollar cap. Say details, cap it, approve, or block.`;
    appendMessage("agent", greeting);
    speakText(greeting, "en-US");
  };

  ws.onmessage = (evt) => {
    const msg = JSON.parse(evt.data);
    logWire("←", msg);

    if (msg.type === "text") {
      state.isSpeaking = true;
      if (!state.currentAgentBubble) {
        state.currentAgentText = "";
        state.currentAgentBubble = appendMessage("agent", "");
      }
      state.currentAgentText += msg.token;
      state.currentAgentBubble.querySelector(".msg-body").textContent = state.currentAgentText;
      $("transcript").scrollTop = $("transcript").scrollHeight;

      if (msg.last) {
        speakText(state.currentAgentText, $("metric-lang").textContent.replace("Lang: ", ""));
        state.currentAgentBubble = null;
        state.isSpeaking = false;
      }
    } else if (msg.type === "language") {
      $("metric-lang").textContent = `Lang: ${msg.ttsLanguage}`;
      appendMessage("sys", `🌐 ConversationRelay switched language to ${msg.ttsLanguage}`);
    } else if (msg.type === "end") {
      appendMessage("sys", `🔒 Call ended cleanly · Handoff data emitted to paused AI agent`);
      ws.close();
    }
  };

  ws.onclose = () => {
    state.ws = null;
    state.currentAgentBubble = null;
    setCallControls(false);
    $("call-state-label").textContent = "Call Ended — Verdict synced to Mission Control";
  };
}

function sendPrompt(text) {
  if (!state.ws || state.ws.readyState !== 1 || !text.trim()) return;
  if ("speechSynthesis" in window) window.speechSynthesis.cancel();
  state.currentAgentBubble = null;
  appendMessage("caller", text.trim());
  const msg = {
    type: "prompt",
    voicePrompt: text.trim(),
    lang: $("metric-lang").textContent.replace("Lang: ", ""),
    last: true
  };
  state.ws.send(JSON.stringify(msg));
  logWire("→", msg);
  $("input-utterance").value = "";
}

function sendInterrupt() {
  if (!state.ws || state.ws.readyState !== 1) return;
  if ("speechSynthesis" in window) window.speechSynthesis.cancel();
  const heard = (state.currentAgentText || "BoundLine Security calling").slice(0, 48);
  state.interruptCount += 1;
  $("metric-interrupts").textContent = `Interrupts: ${state.interruptCount}`;
  const msg = {
    type: "interrupt",
    utteranceUntilInterrupt: heard,
    durationUntilInterruptMs: 420
  };
  state.ws.send(JSON.stringify(msg));
  logWire("→", msg);
  appendMessage("sys", `⚡ Caller barge-in interrupt sent (context truncated at "${heard}...")`);
  state.currentAgentBubble = null;
}

function sendDtmf(digit) {
  if (!state.ws || state.ws.readyState !== 1) return;
  if (digit === "*") {
    state.dtmfMasked = "";
  } else if (digit !== "#") {
    state.dtmfMasked = (state.dtmfMasked + "●").slice(0, 4);
  }
  $("dtmf-mask").textContent = state.dtmfMasked;
  const msg = { type: "dtmf", digit };
  state.ws.send(JSON.stringify(msg));
  logWire("→", { type: "dtmf", digit: "*" });
  if (state.dtmfMasked.length >= 4 || digit === "#") {
    setTimeout(() => { state.dtmfMasked = ""; $("dtmf-mask").textContent = ""; }, 900);
  }
}

async function init() {
  const cfg = await fetch("/api/config").then((r) => r.json());
  $("pill-twilio").textContent = cfg.twilioConfigured ? `Twilio PSTN: ${cfg.twilioPhoneNumber}` : "Twilio: Simulator Ready";
  $("pill-twilio").className = cfg.twilioConfigured ? "pill pill-emerald" : "pill pill-amber";
  $("pill-llm").textContent = `Engine: ${cfg.llmProvider}`;

  // Subscribe to SSE real-time updates
  const sse = new EventSource("/api/events");
  sse.onmessage = (evt) => {
    const { type, payload } = JSON.parse(evt.data);
    if (type === "init" || type === "store_reset") {
      state.intents = payload.intents;
      renderIntents();
      renderInspector();
    } else if (type === "intent_created") {
      state.intents.unshift(payload.intent);
      state.selectedId = payload.intent.id;
      renderIntents();
      renderInspector();
    } else if (type === "intent_verdict") {
      const idx = state.intents.findIndex((i) => i.id === payload.intent.id);
      if (idx >= 0) state.intents[idx] = payload.intent;
      renderIntents();
      renderInspector();
    } else if (type === "call_event" && payload.kind === "agent_reply") {
      if (payload.firstTokenMs !== undefined) {
        $("metric-latency").textContent = `Latency: ${payload.firstTokenMs} ms`;
      }
    }
  };

  $("btn-sim-call").onclick = startSimulatedCall;
  $("btn-hangup").onclick = () => state.ws?.close();
  $("btn-send").onclick = () => sendPrompt($("input-utterance").value);
  $("input-utterance").onkeydown = (e) => { if (e.key === "Enter") sendPrompt($("input-utterance").value); };
  $("btn-interrupt").onclick = sendInterrupt;
  $("btn-clear-wire").onclick = () => { $("wire-log").textContent = ""; };

  $("btn-reset").onclick = async () => {
    state.ws?.close();
    await fetch("/api/intents/reset", { method: "POST" });
    $("transcript").innerHTML = '<div class="empty-state">Demo scenarios reset. Select an agent and start a call.</div>';
  };

  $("btn-pstn-call").onclick = async () => {
    const to = $("input-phone").value.trim();
    const res = await fetch("/api/calls/trigger", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ to, intentId: state.selectedId })
    }).then((r) => r.json());
    if (res.mode === "twilio_pstn") {
      appendMessage("sys", `📞 Real Twilio PSTN call queued to ${res.to} (CallSid: ${res.callSid})`);
    } else if (res.error) {
      appendMessage("sys", `⚠️ ${res.error}`);
    } else {
      appendMessage("sys", "ℹ️ Twilio credentials not set on server — launching Browser ConversationRelay Simulator instead.");
      startSimulatedCall();
    }
  };

  document.querySelectorAll(".chip[data-say]").forEach((btn) => {
    btn.onclick = () => {
      if (!state.ws) startSimulatedCall();
      setTimeout(() => sendPrompt(btn.dataset.say), state.ws?.readyState === 1 ? 0 : 350);
    };
  });

  $("dtmf-keys").querySelectorAll("button").forEach((btn) => {
    btn.onclick = () => sendDtmf(btn.dataset.digit);
  });

  $("new-intent-form").onsubmit = async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    await fetch("/api/intents", {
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
  };

  // Optional Browser Mic via Web Speech API
  const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (SpeechRec) {
    const rec = new SpeechRec();
    rec.lang = "en-US";
    rec.onresult = (e) => sendPrompt(e.results[0][0].transcript);
    $("btn-mic").onclick = () => {
      if (!state.ws) startSimulatedCall();
      rec.start();
    };
  } else {
    $("btn-mic").disabled = true;
    $("btn-mic").title = "Web Speech API not supported in this browser";
  }
}

init();
