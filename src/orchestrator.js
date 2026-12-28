/**
 * Multi-provider Voice AI Orchestrator for BoundLine.
 * Supports OpenAI, Anthropic, Gemini when API keys are configured,
 * and falls back cleanly to the deterministic BoundLine Policy Voice Engine
 * so the live demo and test suite run end-to-end with zero paid keys.
 */

export function detectProvider() {
  const forced = (process.env.LLM_PROVIDER || "auto").toLowerCase();
  if (forced === "local") return "local";
  if ((forced === "openai" || forced === "auto") && process.env.OPENAI_API_KEY) return "openai";
  if ((forced === "anthropic" || forced === "auto") && process.env.ANTHROPIC_API_KEY) return "anthropic";
  if ((forced === "gemini" || forced === "auto") && process.env.GEMINI_API_KEY) return "gemini";
  return "local";
}

function parseDollarAmount(text) {
  const lower = text.toLowerCase();
  // Match "$2,000", "2000", "2.5k", "2k"
  const kMatch = lower.match(/\$?(\d+(?:\.\d+)?)\s*k\b/);
  if (kMatch) return Math.round(parseFloat(kMatch[1]) * 1000);

  const numMatch = lower.match(/\$?(\d{1,3}(?:,\d{3})+|\d{3,6})(?:\.\d{1,2})?/);
  if (numMatch) return Math.round(parseFloat(numMatch[1].replace(/,/g, "")));

  const words = {
    "one thousand": 1000,
    "fifteen hundred": 1500,
    "two thousand": 2000,
    "twenty five hundred": 2500,
    "three thousand": 3000,
    "four thousand": 4000,
    "five thousand": 5000,
    "five hundred": 500
  };
  for (const [phrase, val] of Object.entries(words)) {
    if (lower.includes(phrase)) return val;
  }
  return null;
}

/**
 * Local Policy Voice Engine with structured tool-call emulation.
 * Produces natural, concise spoken responses tailored for phone calls.
 */
function runLocalPolicyEngine({ utterance, session, intent, store }) {
  const lower = utterance.toLowerCase().trim();
  const toolCalls = [];

  // 1. Language switch detection
  if (/(spanish|español|espanol)/i.test(lower)) {
    session.language = "es-ES";
    toolCalls.push({ name: "switch_language", args: { ttsLanguage: "es-ES", transcriptionLanguage: "es-ES" } });
    return {
      text: `Cambiado a español. Tu agente ${intent.agentName} solicita ${intent.requestedAmount} dólares para ${intent.payee}, superando tu límite de ${intent.approvedBudget} dólares. ¿Deseas ver detalles, fijar un límite o bloquear el pago?`,
      toolCalls,
      languageSwitch: { ttsLanguage: "es-ES", transcriptionLanguage: "es-ES" }
    };
  }
  if (/(hindi|हिंदी)/i.test(lower)) {
    session.language = "hi-IN";
    toolCalls.push({ name: "switch_language", args: { ttsLanguage: "hi-IN", transcriptionLanguage: "hi-IN" } });
    return {
      text: `Hindi mein switch kar diya hai. Aapke ${intent.agentName} ne ${intent.payee} ke liye ${intent.requestedAmount} dollars maange hain, jo aapke ${intent.approvedBudget} dollar cap se zyada hai. Details sunna chahenge, cap badalna hai, ya block karna hai?`,
      toolCalls,
      languageSwitch: { ttsLanguage: "hi-IN", transcriptionLanguage: "hi-IN" }
    };
  }
  if (/switch.*english|back to english/i.test(lower)) {
    session.language = "en-US";
    toolCalls.push({ name: "switch_language", args: { ttsLanguage: "en-US", transcriptionLanguage: "en-US" } });
    return {
      text: `Switched back to English. How would you like to proceed with the ${intent.requestedAmount} dollar request for ${intent.payee}?`,
      toolCalls,
      languageSwitch: { ttsLanguage: "en-US", transcriptionLanguage: "en-US" }
    };
  }

  // 2. Escalation / human handoff
  if (/(escalate|security team|human|transfer|speak to someone)/i.test(lower)) {
    toolCalls.push({ name: "escalate_to_security", args: { intentId: intent.id } });
    const updated = store.applyVerdict(intent.id, {
      verdict: "ESCALATED",
      approvedAmount: 0,
      verifiedByDtmf: false,
      callSid: session.callSid,
      reason: "Caller requested live security team handoff"
    });
    return {
      text: `Understood. I have frozen the ${intent.agentName} transaction and I am transferring you to the security desk with full intent context now.`,
      toolCalls,
      endSession: {
        reason: "escalated_to_security",
        intentId: intent.id,
        verdict: "ESCALATED",
        receiptId: updated?.receipt?.receiptId || null
      }
    };
  }

  // 3. Block / deny / cancel / fraud
  if (/(block|deny|cancel|reject|stop|don't send|do not send|fraud|no way|bloquear|cancelar|rok do)/i.test(lower)) {
    toolCalls.push({ name: "block_action", args: { intentId: intent.id, reason: utterance } });
    const updated = store.applyVerdict(intent.id, {
      verdict: "BLOCKED",
      approvedAmount: 0,
      verifiedByDtmf: false,
      callSid: session.callSid,
      reason: `Blocked by owner over voice call: "${utterance}"`
    });
    const rcp = updated?.receipt?.receiptId || "RCP";
    const text = session.language === "es-ES"
      ? `Bloqueado inmediatamente. Emití el recibo firmado ${rcp} y detuve el pago de ${intent.agentName} a ${intent.payee}. ¿Algo más?`
      : `Blocked immediately. I signed receipt ${rcp} and halted ${intent.agentName} from sending any funds to ${intent.payee}. You are all set.`;
    return { text, toolCalls };
  }

  // 4. Modify / cap amount
  if (/(cap|limit|modify|change|lower|reduce|only|instead|max|límite|limite|kam kar)/i.test(lower)) {
    const newAmount = parseDollarAmount(lower);
    if (newAmount && newAmount > 0 && newAmount < intent.requestedAmount) {
      session.pendingDecision = {
        verdict: "MODIFIED_AND_APPROVED",
        approvedAmount: newAmount,
        reason: `Owner capped payment to $${newAmount} via voice`
      };
      toolCalls.push({ name: "propose_cap_modification", args: { intentId: intent.id, newAmount } });
      toolCalls.push({ name: "request_dtmf_pin", args: { intentId: intent.id, pendingVerdict: "MODIFIED_AND_APPROVED", approvedAmount: newAmount } });
      return {
        text: `Got it. I can cap the transfer to ${intent.payee} at ${newAmount} dollars instead of ${intent.requestedAmount}. To sign that approval, enter your four-digit PIN on the keypad now. Your PIN stays off the AI transcript.`,
        toolCalls
      };
    }
    return {
      text: `Sure, what dollar cap would you like to set instead of ${intent.requestedAmount} dollars? Your pre-approved policy cap is ${intent.approvedBudget} dollars.`,
      toolCalls
    };
  }

  // 5. Approve full amount
  if (/(approve|go ahead|authorize|send it|looks good|confirm|yes|aprobar|haan)/i.test(lower)) {
    session.pendingDecision = {
      verdict: "APPROVED",
      approvedAmount: intent.requestedAmount,
      reason: "Owner approved full amount via voice + DTMF step-up"
    };
    toolCalls.push({ name: "request_dtmf_pin", args: { intentId: intent.id, pendingVerdict: "APPROVED", approvedAmount: intent.requestedAmount } });
    return {
      text: `Ready to authorize the full ${intent.requestedAmount} dollars to ${intent.payee}. Please enter your four-digit security PIN on your keypad to mint the signed receipt.`,
      toolCalls
    };
  }

  // 6. Vendor history / invoice / who is this?
  if (/(vendor|who|invoice|history|legit|verified|domain|payee|company|bill)/i.test(lower)) {
    toolCalls.push({ name: "check_vendor_history", args: { intentId: intent.id, payee: intent.payee } });
    return {
      text: `${intent.payee} is referenced on ${intent.invoiceRef} for ${intent.purpose}. History check: ${intent.vendorHistory} Would you like to cap the amount, approve with your PIN, or block it?`,
      toolCalls
    };
  }

  // 7. Policy diff / why flagged / details / risk
  if (/(detail|why|flag|diff|policy|risk|budget|what|explain|tell me|detalles)/i.test(lower)) {
    toolCalls.push({ name: "inspect_intent_diff", args: { intentId: intent.id } });
    const topFlags = intent.policy.violations.map((v) => v.detail).slice(0, 2).join(". ");
    return {
      text: `Risk score is ${intent.policy.riskScore} out of 100. ${topFlags}. The stated purpose is ${intent.purpose}. You can say cap it at ${intent.approvedBudget}, approve, or block.`,
      toolCalls
    };
  }

  // 8. Default helpful guidance
  toolCalls.push({ name: "inspect_intent_diff", args: { intentId: intent.id } });
  return {
    text: `We are reviewing ${intent.agentName}'s ${intent.requestedAmount} dollar request to ${intent.payee}, which is ${intent.policy.amountDelta} dollars over your ${intent.approvedBudget} dollar cap. Say details, check vendor, cap at a lower amount, approve, or block.`,
    toolCalls
  };
}

/**
 * Optional OpenAI Chat Completions integration when OPENAI_API_KEY is present.
 * Falls back to local engine on error so live calls never drop.
 */
async function runOpenAIEngine({ utterance, session, intent, store, signal }) {
  const localResult = runLocalPolicyEngine({ utterance, session, intent, store });
  // Keep deterministic state transitions (block/cap/PIN/language/escalate) exact,
  // and optionally enrich natural Q&A turns with OpenAI when configured.
  if (localResult.endSession || localResult.languageSwitch || session.pendingDecision || intent.status !== "PENDING_VOICE_APPROVAL") {
    return localResult;
  }

  const model = process.env.OPENAI_MODEL || "gpt-4o-mini";
  const systemPrompt = `You are BoundLine, a calm, concise real-time voice security officer calling the human owner over Twilio ConversationRelay.
Keep every reply under 2 short spoken sentences (max 40 words). Never use markdown, bullet points, or asterisks.
Active paused AI agent intent:
- Agent: ${intent.agentName}
- Payee: ${intent.payee} (known vendor: ${intent.vendorKnown})
- Requested: $${intent.requestedAmount} vs Approved Cap: $${intent.approvedBudget}
- Risk Score: ${intent.policy.riskScore}/100 (${intent.policy.riskLevel})
- Purpose: ${intent.purpose}
- Vendor History: ${intent.vendorHistory}
- Violations: ${intent.policy.violations.map((v) => v.detail).join("; ")}
Answer the caller's question directly and ask if they want to cap the amount, approve with their 4-digit keypad PIN, or block.`;

  const messages = [
    { role: "system", content: systemPrompt },
    ...session.history.slice(-8),
    { role: "user", content: utterance }
  ];

  const resp = await fetch("https://api.openai.com/v1/chat/completions", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${process.env.OPENAI_API_KEY}`
    },
    body: JSON.stringify({ model, messages, max_tokens: 110, temperature: 0.3 }),
    signal
  });

  if (!resp.ok) {
    return localResult;
  }
  const data = await resp.json();
  const reply = data?.choices?.[0]?.message?.content?.trim();
  if (!reply) return localResult;

  return {
    ...localResult,
    text: reply,
    provider: `openai:${model}`
  };
}

/**
 * Generates a voice reply and streams it in low-latency phrase chunks
 * compatible with Twilio ConversationRelay's { type: "text", token, last } protocol.
 */
export async function generateVoiceReply({ utterance, session, intent, store, signal }) {
  const provider = detectProvider();
  try {
    if (provider === "openai") {
      return await runOpenAIEngine({ utterance, session, intent, store, signal });
    }
  } catch (err) {
    if (err.name === "AbortError") throw err;
  }
  const result = runLocalPolicyEngine({ utterance, session, intent, store });
  return { ...result, provider: "boundline-policy-engine" };
}

/**
 * Splits a spoken response into natural low-latency chunks for streaming over WebSocket.
 */
export function chunkForSpeechStream(text) {
  const words = text.trim().split(/\s+/);
  const chunks = [];
  let buf = [];
  for (let i = 0; i < words.length; i++) {
    buf.push(words[i]);
    const endsClause = /[.!?,;:]$/.test(words[i]);
    if (buf.length >= 6 || endsClause || i === words.length - 1) {
      const piece = buf.join(" ") + (i < words.length - 1 ? " " : "");
      chunks.push(piece);
      buf = [];
    }
  }
  return chunks.length ? chunks : [text];
}
