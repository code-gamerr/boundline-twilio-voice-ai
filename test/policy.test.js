import test from "node:test";
import assert from "node:assert/strict";
import { evaluateIntentPolicy, signVerdictReceipt, verifyVerdictReceipt } from "../src/policy.js";

test("evaluateIntentPolicy flags over-budget, unknown vendor, and irreversible settlement", () => {
  const res = evaluateIntentPolicy({
    requestedAmount: 4850,
    approvedBudget: 2500,
    payee: "NovaCloud Consulting LLC",
    vendorKnown: false,
    nonRefundable: true,
    outsideBusinessHours: false
  });

  assert.equal(res.requiresVoiceVerification, true);
  assert.equal(res.amountDelta, 2350);
  assert.ok(res.riskScore >= 75, `expected high risk score, got ${res.riskScore}`);
  assert.equal(res.violations.length, 3);
  assert.deepEqual(
    res.violations.map((v) => v.code),
    ["AMOUNT_OVER_BUDGET", "NEW_UNVERIFIED_PAYEE", "IRREVERSIBLE_SETTLEMENT"]
  );
});

test("signVerdictReceipt produces verifiable HMAC-SHA256 signature and detects tampering", () => {
  const receipt = signVerdictReceipt({
    intentId: "INT-9042",
    agentName: "TreasuryAgent-v2",
    payee: "NovaCloud Consulting LLC",
    requestedAmount: 4850,
    approvedAmount: 2000,
    verdict: "MODIFIED_AND_APPROVED",
    verifiedByDtmf: true,
    callSid: "CA-TEST-1",
    reason: "Capped via voice + DTMF"
  }, "test-secret");

  assert.equal(verifyVerdictReceipt(receipt, "test-secret"), true);
  assert.equal(verifyVerdictReceipt({ ...receipt, approvedAmount: 4850 }, "test-secret"), false);
  assert.equal(verifyVerdictReceipt(receipt, "wrong-secret"), false);
});
