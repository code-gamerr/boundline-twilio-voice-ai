import twilio from "twilio";

export function isTwilioConfigured() {
  return Boolean(
    process.env.TWILIO_ACCOUNT_SID &&
    process.env.TWILIO_AUTH_TOKEN &&
    process.env.TWILIO_PHONE_NUMBER
  );
}

function escapeXml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

/**
 * Generates Twilio <Connect><ConversationRelay> TwiML for inbound or outbound calls.
 */
export function buildConversationRelayTwiML({ wsUrl, intent, language = "en-US" }) {
  const greeting = intent
    ? `BoundLine Security calling. Your ${intent.agentName} requested ${intent.requestedAmount} dollars for ${intent.payee}, which exceeds your ${intent.approvedBudget} dollar cap. Say details, cap it, approve, or block.`
    : "BoundLine Security hotline. No high-risk AI agent approvals are currently pending. Say status or hang up.";

  const intentParam = intent
    ? `\n      <Parameter name="intentId" value="${escapeXml(intent.id)}" />`
    : "";

  return `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Connect>
    <ConversationRelay
      url="${escapeXml(wsUrl)}"
      welcomeGreeting="${escapeXml(greeting)}"
      welcomeGreetingInterruptible="speech"
      interruptible="true"
      dtmfDetection="true"
      transcriptionLanguage="${escapeXml(language)}"
      ttsLanguage="${escapeXml(language)}">${intentParam}
    </ConversationRelay>
  </Connect>
</Response>`;
}

/**
 * Validates X-Twilio-Signature header when VALIDATE_TWILIO_SIGNATURE=true.
 */
export function validateTwilioSignature(req) {
  if (process.env.VALIDATE_TWILIO_SIGNATURE !== "true") return true;
  const authToken = process.env.TWILIO_AUTH_TOKEN;
  if (!authToken) return false;
  const signature = req.headers["x-twilio-signature"];
  if (!signature) return false;

  const proto = req.headers["x-forwarded-proto"] || req.protocol || "https";
  const host = req.headers["x-forwarded-host"] || req.get("host");
  const fullUrl = `${proto}://${host}${req.originalUrl}`;
  return twilio.validateRequest(authToken, signature, fullUrl, req.body || {});
}

/**
 * Places a real Twilio outbound call when credentials exist, or returns simulator info.
 */
export async function triggerOutboundCall({ to, intentId, publicBaseUrl }) {
  const voiceUrl = `${publicBaseUrl.replace(/\/$/, "")}/twiml/voice?intentId=${encodeURIComponent(intentId)}`;

  if (!isTwilioConfigured()) {
    return {
      mode: "simulator",
      status: "READY_FOR_BROWSER_SIMULATION",
      message: "Twilio credentials not configured on server. Connect via the live Browser ConversationRelay Simulator (uses the exact same WebSocket protocol).",
      twimlUrl: voiceUrl,
      wsPath: "/ws/conversation-relay",
      intentId
    };
  }

  if (!to || !/^\+[1-9]\d{6,14}$/.test(to.trim())) {
    throw new Error("Phone number must be in E.164 format, e.g. +14155551212");
  }

  const client = twilio(process.env.TWILIO_ACCOUNT_SID, process.env.TWILIO_AUTH_TOKEN);
  const call = await client.calls.create({
    to: to.trim(),
    from: process.env.TWILIO_PHONE_NUMBER,
    url: voiceUrl,
    method: "POST"
  });

  return {
    mode: "twilio_pstn",
    status: call.status || "queued",
    callSid: call.sid,
    to: call.to,
    from: call.from,
    twimlUrl: voiceUrl,
    intentId
  };
}
