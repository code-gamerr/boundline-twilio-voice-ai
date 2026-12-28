import test from "node:test";
import assert from "node:assert/strict";
import WebSocket from "ws";
import { createApp } from "../src/server.js";
import { store } from "../src/store.js";
import { verifyVerdictReceipt } from "../src/policy.js";

function collectUntilLast(ws, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    const frames = [];
    const timer = setTimeout(() => reject(new Error("Timed out waiting for last text token")), timeoutMs);
    const onMsg = (raw) => {
      const msg = JSON.parse(raw.toString("utf8"));
      frames.push(msg);
      if ((msg.type === "text" && msg.last === true) || msg.type === "end") {
        clearTimeout(timer);
        ws.off("message", onMsg);
        resolve(frames);
      }
    };
    ws.on("message", onMsg);
  });
}

test("ConversationRelay WS handles setup, streaming Q&A, barge-in interrupt, cap modification, out-of-band DTMF PIN, and signed receipt", async () => {
  process.env.NODE_ENV = "test";
  store.reset();
  const { server } = createApp();
  await new Promise((resolve) => server.listen(0, resolve));
  const { port } = server.address();

  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/conversation-relay`);
  await new Promise((resolve) => ws.once("open", resolve));

  try {
    // 1. Setup frame
    ws.send(JSON.stringify({
      type: "setup",
      sessionId: "VX-TEST-01",
      callSid: "CA-TEST-01",
      from: "+15550001111",
      to: "+15550002222",
      customParameters: { intentId: "INT-9042" }
    }));

    // 2. Ask vendor history -> expect streamed text tokens
    const p1 = collectUntilLast(ws);
    ws.send(JSON.stringify({ type: "prompt", voicePrompt: "Who is this vendor and do we have history?", lang: "en-US", last: true }));
    const frames1 = await p1;
    const reply1 = frames1.filter((f) => f.type === "text").map((f) => f.token).join("");
    assert.ok(frames1.length >= 2, "Expected streamed multi-chunk tokens");
    assert.match(reply1, /NovaCloud/i);

    // 3. Send barge-in interrupt frame
    ws.send(JSON.stringify({
      type: "interrupt",
      utteranceUntilInterrupt: "NovaCloud Consulting LLC is referenced on",
      durationUntilInterruptMs: 380
    }));

    // 4. Propose capping payment at $2,000 -> asks for 4-digit DTMF PIN
    const p2 = collectUntilLast(ws);
    ws.send(JSON.stringify({ type: "prompt", voicePrompt: "Hold on, cap it at $2,000 instead", lang: "en-US", last: true }));
    const frames2 = await p2;
    const reply2 = frames2.filter((f) => f.type === "text").map((f) => f.token).join("");
    assert.match(reply2, /2000/);
    assert.match(reply2, /PIN/i);

    // 5. Enter wrong PIN first -> rejected
    const pWrong = collectUntilLast(ws);
    for (const d of ["9", "9", "9", "9"]) {
      ws.send(JSON.stringify({ type: "dtmf", digit: d }));
    }
    const wrongFrames = await pWrong;
    const wrongReply = wrongFrames.filter((f) => f.type === "text").map((f) => f.token).join("");
    assert.match(wrongReply, /did not match/i);

    // 6. Enter valid demo PIN 2580 -> mints signed MODIFIED_AND_APPROVED receipt + emits end handoffData
    const endPromise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Timed out waiting for end frame")), 4000);
      const msgs = [];
      ws.on("message", (raw) => {
        const m = JSON.parse(raw.toString("utf8"));
        msgs.push(m);
        if (m.type === "end") {
          clearTimeout(timer);
          resolve(msgs);
        }
      });
    });

    for (const d of ["2", "5", "8", "0"]) {
      ws.send(JSON.stringify({ type: "dtmf", digit: d }));
    }
    const finalFrames = await endPromise;
    const endFrame = finalFrames.find((f) => f.type === "end");
    assert.ok(endFrame, "Expected ConversationRelay end frame");

    const handoff = JSON.parse(endFrame.handoffData);
    assert.equal(handoff.intentId, "INT-9042");
    assert.equal(handoff.verdict, "MODIFIED_AND_APPROVED");
    assert.equal(handoff.approvedAmount, 2000);

    const updated = store.getIntent("INT-9042");
    assert.equal(updated.status, "MODIFIED_AND_APPROVED");
    assert.equal(updated.approvedAmount, 2000);
    assert.equal(updated.receipt.verifiedByDtmf, true);
    assert.equal(verifyVerdictReceipt(updated.receipt), true);
  } finally {
    ws.close();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("ConversationRelay WS supports multilingual switch (Spanish) and immediate voice block", async () => {
  process.env.NODE_ENV = "test";
  store.reset();
  const { server } = createApp();
  await new Promise((resolve) => server.listen(0, resolve));
  const { port } = server.address();

  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/conversation-relay`);
  await new Promise((resolve) => ws.once("open", resolve));

  try {
    ws.send(JSON.stringify({
      type: "setup",
      sessionId: "VX-TEST-02",
      callSid: "CA-TEST-02",
      customParameters: { intentId: "INT-9043" }
    }));

    // Switch to Spanish -> emits ConversationRelay language message
    const pLang = collectUntilLast(ws);
    ws.send(JSON.stringify({ type: "prompt", voicePrompt: "Switch to Spanish please", lang: "en-US", last: true }));
    const langFrames = await pLang;
    const langMsg = langFrames.find((f) => f.type === "language");
    assert.ok(langMsg, "Expected language switch message");
    assert.equal(langMsg.ttsLanguage, "es-ES");

    // Block in Spanish
    const pBlock = collectUntilLast(ws);
    ws.send(JSON.stringify({ type: "prompt", voicePrompt: "Bloquear el pago", lang: "es-ES", last: true }));
    await pBlock;

    const updated = store.getIntent("INT-9043");
    assert.equal(updated.status, "BLOCKED");
    assert.equal(updated.approvedAmount, 0);
    assert.equal(verifyVerdictReceipt(updated.receipt), true);
  } finally {
    ws.close();
    await new Promise((resolve) => server.close(resolve));
  }
});
