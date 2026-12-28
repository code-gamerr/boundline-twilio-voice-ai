import { EventEmitter } from "node:events";
import { evaluateIntentPolicy, signVerdictReceipt } from "./policy.js";

export const eventBus = new EventEmitter();
eventBus.setMaxListeners(100);

function createSeedIntents() {
  const seeds = [
    {
      id: "INT-9042",
      agentName: "TreasuryAgent-v2",
      category: "Vendor Wire Transfer",
      payee: "NovaCloud Consulting LLC",
      requestedAmount: 4850,
      approvedBudget: 2500,
      currency: "USD",
      purpose: "Q1 GPU infrastructure audit & SOC2 readiness invoice #INV-7741",
      invoiceRef: "INV-7741",
      vendorKnown: false,
      vendorHistory: "No prior wires. Domain novacloud.io registered 11 months ago. Bank routing verified via Plaid.",
      nonRefundable: true,
      outsideBusinessHours: false,
      requestedBy: "Autonomous AP Workflow (Slack #finance-ops)",
      createdAt: new Date(Date.now() - 180_000).toISOString()
    },
    {
      id: "INT-9043",
      agentName: "TravelConcierge-AI",
      category: "Flight Booking",
      payee: "AirBridge Airlines",
      requestedAmount: 3120,
      approvedBudget: 1400,
      currency: "USD",
      purpose: "Non-refundable Business Class SFO to LHR for Q1 partner summit",
      invoiceRef: "PNR-882K",
      vendorKnown: true,
      vendorHistory: "6 prior bookings totaling $7,420. Always Economy or Premium Economy.",
      nonRefundable: true,
      outsideBusinessHours: false,
      requestedBy: "Calendar-Sync Travel Agent",
      createdAt: new Date(Date.now() - 420_000).toISOString()
    },
    {
      id: "INT-9044",
      agentName: "CloudOps-Scaler",
      category: "GPU Cluster Provisioning",
      payee: "CoreCompute Cloud",
      requestedAmount: 6400,
      approvedBudget: 2000,
      currency: "USD",
      purpose: "Spin up 8x H100 reserved cluster for 30-day fine-tuning job",
      invoiceRef: "RES-H100-08",
      vendorKnown: true,
      vendorHistory: "Active cloud account; average monthly spend $1,650.",
      nonRefundable: true,
      outsideBusinessHours: true,
      requestedBy: "Nightly Eval Pipeline",
      createdAt: new Date(Date.now() - 720_000).toISOString()
    }
  ];

  return seeds.map((s) => ({
    ...s,
    status: "PENDING_VOICE_APPROVAL",
    approvedAmount: null,
    policy: evaluateIntentPolicy(s),
    receipt: null,
    callHistory: []
  }));
}

class IntentStore {
  constructor() {
    this.intents = new Map();
    this.activeCalls = new Map();
    this.reset();
  }

  reset() {
    this.intents.clear();
    for (const item of createSeedIntents()) {
      this.intents.set(item.id, item);
    }
    this.emitUpdate("store_reset", { intents: this.listIntents() });
  }

  listIntents() {
    return Array.from(this.intents.values());
  }

  getIntent(id) {
    return this.intents.get(id) || null;
  }

  getNextPendingIntent() {
    for (const intent of this.intents.values()) {
      if (intent.status === "PENDING_VOICE_APPROVAL") return intent;
    }
    return this.listIntents()[0] || null;
  }

  createIntent(input) {
    const id = input.id || `INT-${Math.floor(1000 + Math.random() * 9000)}`;
    const item = {
      id,
      agentName: input.agentName || "AutonomousAgent",
      category: input.category || "Payment Authorization",
      payee: input.payee || "Unknown Vendor",
      requestedAmount: Number(input.requestedAmount) || 0,
      approvedBudget: Number(input.approvedBudget) || 0,
      currency: input.currency || "USD",
      purpose: input.purpose || "Automated agent spend request",
      invoiceRef: input.invoiceRef || "N/A",
      vendorKnown: Boolean(input.vendorKnown),
      vendorHistory: input.vendorHistory || (input.vendorKnown ? "Previously verified vendor." : "First-time vendor with no prior history."),
      nonRefundable: input.nonRefundable !== false,
      outsideBusinessHours: Boolean(input.outsideBusinessHours),
      requestedBy: input.requestedBy || "External AI Agent Webhook",
      createdAt: new Date().toISOString(),
      status: "PENDING_VOICE_APPROVAL",
      approvedAmount: null,
      receipt: null,
      callHistory: []
    };
    item.policy = evaluateIntentPolicy(item);
    this.intents.set(id, item);
    this.emitUpdate("intent_created", { intent: item });
    return item;
  }

  applyVerdict(intentId, { verdict, approvedAmount, verifiedByDtmf, callSid, reason }) {
    const intent = this.intents.get(intentId);
    if (!intent) return null;

    const finalAmount =
      verdict === "APPROVED"
        ? intent.requestedAmount
        : verdict === "MODIFIED_AND_APPROVED"
          ? Number(approvedAmount ?? intent.approvedBudget)
          : 0;

    intent.status = verdict;
    intent.approvedAmount = finalAmount;
    intent.receipt = signVerdictReceipt({
      intentId: intent.id,
      agentName: intent.agentName,
      payee: intent.payee,
      requestedAmount: intent.requestedAmount,
      approvedAmount: finalAmount,
      verdict,
      verifiedByDtmf,
      callSid,
      reason
    });

    this.emitUpdate("intent_verdict", { intent, receipt: intent.receipt });
    return intent;
  }

  registerCall(callSid, meta) {
    this.activeCalls.set(callSid, { callSid, ...meta, startedAt: new Date().toISOString() });
    this.emitUpdate("call_started", { callSid, ...meta });
  }

  recordCallEvent(callSid, event) {
    this.emitUpdate("call_event", { callSid, ...event, ts: new Date().toISOString() });
  }

  endCall(callSid, summary) {
    this.activeCalls.delete(callSid);
    this.emitUpdate("call_ended", { callSid, ...summary, endedAt: new Date().toISOString() });
  }

  emitUpdate(type, payload) {
    eventBus.emit("update", { type, payload, ts: new Date().toISOString() });
  }
}

export const store = new IntentStore();
