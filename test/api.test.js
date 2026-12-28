import test from "node:test";
import assert from "node:assert/strict";
import { createApp } from "../src/server.js";
import { store } from "../src/store.js";

test("HTTP API & TwiML ConversationRelay endpoints work end-to-end", async () => {
  store.reset();
  const { server } = createApp();
  await new Promise((resolve) => server.listen(0, resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. Health check
    const health = await fetch(`${baseUrl}/healthz`).then((r) => r.json());
    assert.equal(health.ok, true);
    assert.equal(health.pendingIntents, 3);

    // 2. TwiML ConversationRelay XML
    const twimlRes = await fetch(`${baseUrl}/twiml/voice?intentId=INT-9042`, { method: "POST" });
    assert.equal(twimlRes.status, 200);
    const xml = await twimlRes.text();
    assert.match(xml, /<Connect>/);
    assert.match(xml, /<ConversationRelay/);
    assert.match(xml, /dtmfDetection="true"/);
    assert.match(xml, /<Parameter name="intentId" value="INT-9042"/);

    // 3. Create custom intent
    const created = await fetch(`${baseUrl}/api/intents`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        agentName: "TestBot",
        payee: "Beta Vendor",
        requestedAmount: 5000,
        approvedBudget: 1000,
        purpose: "Emergency hardware order"
      })
    }).then((r) => r.json());
    assert.equal(created.intent.agentName, "TestBot");
    assert.equal(created.intent.policy.requiresVoiceVerification, true);

    // 4. Outbound call trigger falls back cleanly to simulator mode when Twilio keys are absent
    const trig = await fetch(`${baseUrl}/api/calls/trigger`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ intentId: "INT-9042" })
    }).then((r) => r.json());
    assert.equal(trig.mode, "simulator");
    assert.equal(trig.intentId, "INT-9042");
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
