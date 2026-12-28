import crypto from "node:crypto";

const DEFAULT_SECRET = process.env.BOUNDLINE_SIGNING_SECRET || "boundline-demo-hmac-key-2026";

/**
 * Evaluates an AI agent's requested action against the human owner's pre-approved policy.
 * Returns structured intent diffs, risk score (0-100), and human-friendly spoken summary.
 */
export function evaluateIntentPolicy(intent) {
  const violations = [];
  let riskScore = 15;

  const amountDelta = intent.requestedAmount - intent.approvedBudget;
  if (amountDelta > 0) {
    const pctOver = Math.round((amountDelta / Math.max(intent.approvedBudget, 1)) * 100);
    violations.push({
      code: "AMOUNT_OVER_BUDGET",
      severity: pctOver >= 80 ? "CRITICAL" : "HIGH",
      field: "amount",
      expected: `$${intent.approvedBudget.toLocaleString("en-US")}`,
      actual: `$${intent.requestedAmount.toLocaleString("en-US")}`,
      detail: `Exceeds approved cap by $${amountDelta.toLocaleString("en-US")} (+${pctOver}%)`
    });
    riskScore += Math.min(45, 20 + Math.round(pctOver / 4));
  }

  if (!intent.vendorKnown) {
    violations.push({
      code: "NEW_UNVERIFIED_PAYEE",
      severity: "HIGH",
      field: "payee",
      expected: "Pre-approved vendor allowlist",
      actual: intent.payee,
      detail: `First-time payee with zero prior settled transactions`
    });
    riskScore += 22;
  }

  if (intent.nonRefundable) {
    violations.push({
      code: "IRREVERSIBLE_SETTLEMENT",
      severity: "MEDIUM",
      field: "settlement",
      expected: "Reversible / standard terms",
      actual: "Immediate / non-refundable",
      detail: "Funds cannot be clawed back after execution"
    });
    riskScore += 14;
  }

  if (intent.outsideBusinessHours) {
    violations.push({
      code: "OFF_HOURS_EXECUTION",
      severity: "LOW",
      field: "timing",
      expected: "08:00-20:00 local",
      actual: "Off-hours autonomous run",
      detail: "Triggered outside normal approval window"
    });
    riskScore += 8;
  }

  riskScore = Math.min(100, riskScore);
  const riskLevel = riskScore >= 85 ? "CRITICAL" : riskScore >= 65 ? "HIGH" : riskScore >= 40 ? "MEDIUM" : "LOW";

  return {
    requiresVoiceVerification: violations.length > 0 || riskScore >= 50,
    riskScore,
    riskLevel,
    amountDelta,
    violations
  };
}

/**
 * Mints a cryptographically signed (HMAC-SHA256) Intent Verdict Receipt.
 * The paused AI agent verifies this signature before releasing funds or aborting.
 */
export function signVerdictReceipt({
  intentId,
  agentName,
  payee,
  requestedAmount,
  approvedAmount,
  verdict,
  verifiedByDtmf,
  callSid,
  reason
}, secret = DEFAULT_SECRET) {
  const receiptId = `RCP-${crypto.randomBytes(4).toString("hex").toUpperCase()}`;
  const issuedAt = new Date().toISOString();
  const payload = {
    receiptId,
    intentId,
    agentName,
    payee,
    requestedAmount,
    approvedAmount,
    verdict,
    verifiedByDtmf: Boolean(verifiedByDtmf),
    callSid: callSid || "SIM-CALL",
    reason: reason || "",
    issuedAt
  };
  const canonical = JSON.stringify(payload);
  const signature = crypto
    .createHmac("sha256", secret)
    .update(canonical)
    .digest("hex");

  return {
    ...payload,
    algorithm: "HMAC-SHA256",
    signature
  };
}

/**
 * Verifies a signed Intent Verdict Receipt against tampering.
 */
export function verifyVerdictReceipt(receipt, secret = DEFAULT_SECRET) {
  if (!receipt || !receipt.signature) return false;
  const { signature, algorithm, ...payload } = receipt;
  const expected = crypto
    .createHmac("sha256", secret)
    .update(JSON.stringify(payload))
    .digest("hex");
  const sigBuf = Buffer.from(signature, "utf8");
  const expBuf = Buffer.from(expected, "utf8");
  if (sigBuf.length !== expBuf.length) return false;
  return crypto.timingSafeEqual(sigBuf, expBuf);
}
