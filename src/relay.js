import { generateVoiceReply, chunkForSpeechStream } from "./orchestrator.js";
import { store } from "./store.js";

const EXPECTED_PIN = () => process.env.BOUNDLINE_APPROVAL_PIN || "2580";

function sendJson(ws, payload) {
  if (ws.readyState === 1) {
    ws.send(JSON.stringify(payload));
  }
}

/**
 * Streams a reply as Twilio ConversationRelay "text" token messages,
 * supporting real-time barge-in cancellation via AbortSignal.
 */
async function streamSpeechTokens(ws, session, text, { interruptible = true, chunkDelayMs = 25, signal } = {}) {
  const chunks = chunkForSpeechStream(text);
  let spokenSoFar = "";

  for (let i = 0; i < chunks.length; i++) {
    if (signal?.aborted) {
      return { interrupted: true, spokenSoFar };
    }
    const isLast = i === chunks.length - 1;
    const token = chunks[i];
    spokenSoFar += token;

    sendJson(ws, {
      type: "text",
      token,
      last: isLast,
      interruptible
    });

    if (!isLast && chunkDelayMs > 0) {
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, chunkDelayMs);
        signal?.addEventListener("abort", () => {
          clearTimeout(timer);
          resolve();
        }, { once: true });
      });
    }
  }
  return { interrupted: Boolean(signal?.aborted), spokenSoFar };
}

/**
 * Attaches the Twilio ConversationRelay WebSocket protocol handler to a WS connection.
 */
export function attachConversationRelay(ws, req) {
  const session = {
    sessionId: null,
    callSid: null,
    from: null,
    to: null,
    intentId: null,
    language: "en-US",
    history: [],
    pendingDecision: null,
    dtmfBuffer: "",
    activeAbort: null,
    interruptCount: 0,
    turnCount: 0,
    latenciesMs: []
  };

  ws.on("message", async (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw.toString("utf8"));
    } catch {
      sendJson(ws, { type: "error", description: "Invalid JSON payload" });
      return;
    }

    switch (msg.type) {
      case "setup": {
        session.sessionId = msg.sessionId || `VX-${Date.now()}`;
        session.callSid = msg.callSid || `CA-${Date.now()}`;
        session.from = msg.from || "BrowserSimulator";
        session.to = msg.to || process.env.TWILIO_PHONE_NUMBER || "+1-BOUNDLINE";
        const requestedIntentId = msg.customParameters?.intentId;
        const intent = (requestedIntentId && store.getIntent(requestedIntentId)) || store.getNextPendingIntent();
        session.intentId = intent?.id || null;

        store.registerCall(session.callSid, {
          sessionId: session.sessionId,
          intentId: session.intentId,
          from: session.from,
          to: session.to,
          direction: msg.direction || "outbound-api",
          connectionType: msg.connectionType || "initial"
        });

        store.recordCallEvent(session.callSid, {
          kind: "setup",
          intentId: session.intentId,
          from: session.from,
          connectionType: msg.connectionType || "initial"
        });
        break;
      }

      case "prompt": {
        // Ignore interim partial prompts until caller finishes turn (last: true)
        if (msg.last === false) {
          store.recordCallEvent(session.callSid, {
            kind: "partial_prompt",
            text: msg.voicePrompt || "",
            turnState: msg.turnState || "interim"
          });
          return;
        }

        const utterance = (msg.voicePrompt || "").trim();
        if (!utterance) return;

        // Abort any in-flight speech stream
        if (session.activeAbort) {
          session.activeAbort.abort();
        }
        const abortController = new AbortController();
        session.activeAbort = abortController;

        const startedAt = performance.now();
        session.turnCount += 1;

        if (msg.lang && msg.lang !== session.language) {
          session.language = msg.lang;
        }

        const intent = (session.intentId && store.getIntent(session.intentId)) || store.getNextPendingIntent();
        if (!intent) {
          await streamSpeechTokens(ws, session, "No pending AI agent intents were found.", { signal: abortController.signal });
          return;
        }

        store.recordCallEvent(session.callSid, {
          kind: "caller_prompt",
          text: utterance,
          lang: session.language
        });

        try {
          const reply = await generateVoiceReply({
            utterance,
            session,
            intent,
            store,
            signal: abortController.signal
          });

          if (abortController.signal.aborted) return;

          if (reply.languageSwitch) {
            sendJson(ws, {
              type: "language",
              ttsLanguage: reply.languageSwitch.ttsLanguage,
              transcriptionLanguage: reply.languageSwitch.transcriptionLanguage
            });
          }

          const firstTokenMs = Math.round(performance.now() - startedAt);
          session.latenciesMs.push(firstTokenMs);

          session.history.push({ role: "user", content: utterance });
          session.history.push({ role: "assistant", content: reply.text });

          store.recordCallEvent(session.callSid, {
            kind: "agent_reply",
            text: reply.text,
            toolCalls: reply.toolCalls || [],
            provider: reply.provider,
            firstTokenMs
          });

          await streamSpeechTokens(ws, session, reply.text, {
            interruptible: true,
            chunkDelayMs: process.env.NODE_ENV === "test" ? 5 : 22,
            signal: abortController.signal
          });

          if (reply.endSession && !abortController.signal.aborted) {
            sendJson(ws, {
              type: "end",
              handoffData: JSON.stringify(reply.endSession)
            });
          }
        } catch (err) {
          if (err.name !== "AbortError") {
            store.recordCallEvent(session.callSid, { kind: "error", message: err.message });
            await streamSpeechTokens(ws, session, "I hit a temporary processing issue. Could you repeat that?", { signal: abortController.signal });
          }
        } finally {
          if (session.activeAbort === abortController) {
            session.activeAbort = null;
          }
        }
        break;
      }

      case "interrupt": {
        // Immediately stop in-flight token streaming
        if (session.activeAbort) {
          session.activeAbort.abort();
          session.activeAbort = null;
        }
        session.interruptCount += 1;

        // Truncate the last assistant turn to ONLY what the caller actually heard
        const heard = (msg.utteranceUntilInterrupt || "").trim();
        if (heard && session.history.length > 0) {
          const lastTurn = session.history[session.history.length - 1];
          if (lastTurn.role === "assistant") {
            lastTurn.content = `${heard} [interrupted by caller]`;
          }
        }

        store.recordCallEvent(session.callSid, {
          kind: "interrupt",
          utteranceUntilInterrupt: heard,
          durationUntilInterruptMs: msg.durationUntilInterruptMs || 0,
          interruptCount: session.interruptCount
        });
        break;
      }

      case "dtmf": {
        // Out-of-band PIN verification: digits NEVER enter session.history or any LLM prompt!
        const digit = String(msg.digit || "");
        if (!/^[0-9#*]$/.test(digit)) return;

        if (digit === "*") {
          session.dtmfBuffer = "";
          store.recordCallEvent(session.callSid, { kind: "dtmf_cleared" });
          await streamSpeechTokens(ws, session, "PIN cleared. Please enter your four-digit PIN.", { interruptible: true, chunkDelayMs: 10 });
          return;
        }

        if (digit !== "#") {
          session.dtmfBuffer += digit;
        }

        store.recordCallEvent(session.callSid, {
          kind: "dtmf_digit",
          maskedLength: session.dtmfBuffer.length
        });

        if (session.dtmfBuffer.length >= 4 || digit === "#") {
          const entered = session.dtmfBuffer;
          session.dtmfBuffer = "";
          const intent = session.intentId && store.getIntent(session.intentId);

          if (!intent) return;

          if (entered === EXPECTED_PIN()) {
            const decision = session.pendingDecision || {
              verdict: "APPROVED",
              approvedAmount: intent.requestedAmount,
              reason: "Owner confirmed via out-of-band DTMF PIN"
            };
            session.pendingDecision = null;

            const updated = store.applyVerdict(intent.id, {
              verdict: decision.verdict,
              approvedAmount: decision.approvedAmount,
              verifiedByDtmf: true,
              callSid: session.callSid,
              reason: decision.reason
            });

            const rcp = updated.receipt;
            const confirmText =
              decision.verdict === "MODIFIED_AND_APPROVED"
                ? `PIN verified. I capped the payment to ${intent.payee} at ${decision.approvedAmount} dollars and issued signed receipt ${rcp.receiptId}. Your agent is resuming now. Goodbye.`
                : `PIN verified. Full ${decision.approvedAmount} dollar payment to ${intent.payee} is approved under signed receipt ${rcp.receiptId}. Your agent is resuming now. Goodbye.`;

            store.recordCallEvent(session.callSid, {
              kind: "dtmf_verified",
              verdict: decision.verdict,
              approvedAmount: decision.approvedAmount,
              receiptId: rcp.receiptId
            });

            await streamSpeechTokens(ws, session, confirmText, { interruptible: false, chunkDelayMs: 10 });
            sendJson(ws, {
              type: "end",
              handoffData: JSON.stringify({
                intentId: intent.id,
                verdict: decision.verdict,
                approvedAmount: decision.approvedAmount,
                receiptId: rcp.receiptId,
                signature: rcp.signature
              })
            });
          } else {
            store.recordCallEvent(session.callSid, { kind: "dtmf_rejected" });
            await streamSpeechTokens(ws, session, "That PIN did not match. Please try your four-digit PIN again, or say block to cancel.", { interruptible: true, chunkDelayMs: 10 });
          }
        }
        break;
      }

      case "info":
      case "error": {
        store.recordCallEvent(session.callSid, { kind: msg.type, payload: msg });
        break;
      }

      default:
        break;
    }
  });

  ws.on("close", () => {
    if (session.activeAbort) {
      session.activeAbort.abort();
    }
    if (session.callSid) {
      const avgLatency = session.latenciesMs.length
        ? Math.round(session.latenciesMs.reduce((a, b) => a + b, 0) / session.latenciesMs.length)
        : 0;
      store.endCall(session.callSid, {
        intentId: session.intentId,
        turnCount: session.turnCount,
        interruptCount: session.interruptCount,
        avgFirstTokenMs: avgLatency
      });
    }
  });
}
