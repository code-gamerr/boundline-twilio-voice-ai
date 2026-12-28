import "dotenv/config";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import { WebSocketServer } from "ws";
import { store, eventBus } from "./store.js";
import { verifyVerdictReceipt } from "./policy.js";
import { attachConversationRelay } from "./relay.js";
import {
  buildConversationRelayTwiML,
  isTwilioConfigured,
  triggerOutboundCall,
  validateTwilioSignature
} from "./twilioClient.js";
import { detectProvider } from "./orchestrator.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export function createApp() {
  const app = express();
  app.set("trust proxy", true);
  app.use(express.json());
  app.use(express.urlencoded({ extended: false }));
  app.use(express.static(path.join(__dirname, "public")));

  // Health check for Render / uptime monitors
  app.get("/healthz", (_req, res) => {
    res.json({
      ok: true,
      service: "boundline-voice-ai",
      twilioConfigured: isTwilioConfigured(),
      llmProvider: detectProvider(),
      pendingIntents: store.listIntents().filter((i) => i.status === "PENDING_VOICE_APPROVAL").length,
      timestamp: new Date().toISOString()
    });
  });

  // System status & config (safe public fields only)
  app.get("/api/config", (req, res) => {
    const proto = req.headers["x-forwarded-proto"] || req.protocol || "http";
    const host = req.headers["x-forwarded-host"] || req.get("host");
    const publicBaseUrl = process.env.PUBLIC_BASE_URL || `${proto}://${host}`;
    res.json({
      twilioConfigured: isTwilioConfigured(),
      twilioPhoneNumber: process.env.TWILIO_PHONE_NUMBER || null,
      llmProvider: detectProvider(),
      publicBaseUrl,
      wsUrl: `${publicBaseUrl.replace(/^http/, "ws")}/ws/conversation-relay`,
      demoPinHint: process.env.BOUNDLINE_APPROVAL_PIN ? "Configured (4 digits)" : "2580"
    });
  });

  // List AI Agent intents
  app.get("/api/intents", (_req, res) => {
    res.json({ intents: store.listIntents() });
  });

  // Create a new paused AI Agent intent
  app.post("/api/intents", (req, res) => {
    const { agentName, payee, requestedAmount, approvedBudget, purpose } = req.body || {};
    if (!payee || requestedAmount === undefined) {
      return res.status(400).json({ error: "payee and requestedAmount are required" });
    }
    const created = store.createIntent(req.body);
    return res.status(201).json({ intent: created });
  });

  // Reset demo scenarios
  app.post("/api/intents/reset", (_req, res) => {
    store.reset();
    res.json({ ok: true, intents: store.listIntents() });
  });

  // Verify a signed Intent Verdict Receipt
  app.post("/api/receipts/verify", (req, res) => {
    const valid = verifyVerdictReceipt(req.body);
    res.json({ valid });
  });

  // Outbound Call Trigger (real Twilio PSTN call if configured, else Browser Simulator handshake)
  app.post("/api/calls/trigger", async (req, res) => {
    try {
      const { to, intentId } = req.body || {};
      const intent = (intentId && store.getIntent(intentId)) || store.getNextPendingIntent();
      if (!intent) {
        return res.status(404).json({ error: "No intent found" });
      }
      const proto = req.headers["x-forwarded-proto"] || req.protocol || "http";
      const host = req.headers["x-forwarded-host"] || req.get("host");
      const publicBaseUrl = process.env.PUBLIC_BASE_URL || `${proto}://${host}`;

      const result = await triggerOutboundCall({
        to,
        intentId: intent.id,
        publicBaseUrl
      });
      return res.json(result);
    } catch (err) {
      return res.status(400).json({ error: err.message });
    }
  });

  // Twilio Voice Webhook -> returns <Connect><ConversationRelay> TwiML
  app.all("/twiml/voice", (req, res) => {
    if (!validateTwilioSignature(req)) {
      return res.status(403).type("text/plain").send("Invalid X-Twilio-Signature");
    }
    const intentId = req.query.intentId || req.body?.intentId;
    const intent = (intentId && store.getIntent(intentId)) || store.getNextPendingIntent();

    const proto = req.headers["x-forwarded-proto"] || req.protocol || "https";
    const host = req.headers["x-forwarded-host"] || req.get("host");
    const baseUrl = process.env.PUBLIC_BASE_URL || `${proto}://${host}`;
    const wsUrl = `${baseUrl.replace(/^http/, "ws").replace(/\/$/, "")}/ws/conversation-relay`;

    const xml = buildConversationRelayTwiML({ wsUrl, intent });
    res.type("text/xml").send(xml);
  });

  // Live Server-Sent Events stream for Mission Control UI
  app.get("/api/events", (req, res) => {
    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("Connection", "keep-alive");
    res.flushHeaders?.();

    const send = (evt) => {
      res.write(`data: ${JSON.stringify(evt)}\n\n`);
    };

    send({ type: "init", payload: { intents: store.listIntents() }, ts: new Date().toISOString() });
    eventBus.on("update", send);

    const heartbeat = setInterval(() => res.write(": ping\n\n"), 20_000);
    req.on("close", () => {
      clearInterval(heartbeat);
      eventBus.off("update", send);
    });
  });

  const server = http.createServer(app);
  const wss = new WebSocketServer({ server, path: "/ws/conversation-relay" });
  wss.on("connection", (ws, req) => attachConversationRelay(ws, req));

  return { app, server, wss };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const port = Number(process.env.PORT || 3000);
  const { server } = createApp();
  server.listen(port, () => {
    console.log(`BoundLine Twilio ConversationRelay server listening on http://localhost:${port}`);
  });
}
