# BoundLine — Real-Time Voice Intent-Integrity Hotline for Autonomous AI Agents

**Team Pulse** · Built for the **Twilio Voice AI Hackathon** (Track 1: The Voice AI Agent)  
**Author**: Arnav Singh — CS Student & AI Engineer ([@code-gamerr](https://github.com/code-gamerr))

> When an autonomous AI agent is about to wire $4,850 to a first-time vendor or book a $3,120 non-refundable flight over budget, it shouldn't send a buried email. **BoundLine** pauses the agent and calls you live over **Twilio ConversationRelay**—so you can interrogate the intent diff, interrupt mid-sentence, cap the amount, and sign the verdict with an out-of-band DTMF PIN.

---

## Why BoundLine?

Autonomous AI agents are increasingly given wallets, corporate cards, and cloud APIs. Existing approval flows (Slack pings, emails, SMS) get missed, rubber-stamped, or phished. BoundLine flips the voice-agent paradigm: instead of humans calling a generic support bot, **AI agents call you** over a real-time Twilio ConversationRelay line whenever an action breaches a financial or policy threshold.

## Key Features (Twilio ConversationRelay)

- **Outbound & Inbound Voice Calls**: Trigger real outbound calls (`POST /api/calls/trigger`) or dial in directly (`POST /twiml/voice`) via `<Connect><ConversationRelay>` TwiML.
- **Low-Latency Streaming Speech**: Streams natural phrase chunks as `{ type: "text", token, last, interruptible: true }` frames over WebSocket.
- **True Barge-In Interruption Handling**: Handles `{ type: "interrupt", utteranceUntilInterrupt, durationUntilInterruptMs }` by immediately aborting in-flight token streaming via `AbortController` and truncating conversation history to only what the caller actually heard.
- **Out-of-Band DTMF Step-Up PIN**: Collects 4-digit keypad PINs via `{ type: "dtmf", digit }` completely outside the LLM prompt/history so credentials never touch model context.
- **Cryptographically Signed Intent Receipts**: Mints an **HMAC-SHA256** signed verdict (`APPROVED`, `MODIFIED_AND_APPROVED`, `BLOCKED`, or `ESCALATED`) with tamper verification (`POST /api/receipts/verify`) and emits it in ConversationRelay's `{ type: "end", handoffData }` payload.
- **Live Multilingual Switching**: Mid-call language switching (`en-US`, `es-ES`, `hi-IN`) via ConversationRelay `{ type: "language", ttsLanguage, transcriptionLanguage }` frames.
- **Plug-and-Play LLM + Zero-Key Demo Mode**: Supports OpenAI (`OPENAI_API_KEY`) with automatic fallback to the built-in BoundLine Policy Voice Engine, plus a **Browser ConversationRelay Simulator** that speaks the exact Twilio WebSocket JSON protocol so judges can test immediately without a phone.

---

## Architecture

```
┌────────────────────┐   High-Risk Action   ┌────────────────────────────┐
│ Autonomous AI Agent│ ───────────────────► │ BoundLine Policy Diff      │
│ (Treasury/Travel/  │   POST /api/intents  │ Engine (Risk Score 0-100)  │
│  CloudOps Agent)   │                      └─────────────┬──────────────┘
└─────────▲──────────┘                                    │ Breach Detected
          │                                               ▼
          │ Signed HMAC-SHA256                 ┌─────────────────────────┐
          │ Intent Receipt                     │ Twilio Programmable     │
          │ (APPROVE / CAP / BLOCK)            │ Voice + ConversationRelay│
          │                                    │ (<Connect> TwiML)       │
          │                                    └──────────┬──────────────┘
          │                                               │ wss:// /ws/conversation-relay
          │                                               │ setup | prompt | interrupt
          │                                               │ dtmf  | text   | language | end
          │                                               ▼
┌─────────┴───────────────────────────────────────────────┴──────────────┐
│ BoundLine ConversationRelay Server (Node.js + Express + ws)            │
│  • AI Voice Orchestrator (OpenAI / Built-in Policy Voice Engine)       │
│  • Out-of-Band DTMF PIN Guardrail (never enters LLM context)           │
│  • AbortController Barge-In Streamer + Real-Time SSE Mission Control   │
└────────────────────────────────────────────────────────────────────────┘
```

---

## Quick Start (Local)

```bash
git clone https://github.com/code-gamerr/boundline-twilio-voice-ai.git
cd boundline-twilio-voice-ai
npm install
cp .env.example .env
npm start
# Open http://localhost:3000
```

### Connecting a Real Twilio Phone Number

1. Create/upgrade a Twilio account (use the Hackathon $25 promo code to unlock ConversationRelay).
2. Set `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_PHONE_NUMBER`, and `PUBLIC_BASE_URL` (your Render URL or ngrok tunnel) in `.env` or Render Environment Variables.
3. In Twilio Console → Phone Numbers → Voice Configuration, set **"A call comes in"** Webhook to:
   `https://<your-host>/twiml/voice` (`HTTP POST`).
4. Optional: set `OPENAI_API_KEY` for GPT-4o-mini conversational Q&A, and `VALIDATE_TWILIO_SIGNATURE=true` in production.

---

## Verified Automated Test Results

Run `npm test` (Node.js built-in test runner):

```
✔ HTTP API & TwiML ConversationRelay endpoints work end-to-end (67.98ms)
✔ evaluateIntentPolicy flags over-budget, unknown vendor, and irreversible settlement (47.44ms)
✔ signVerdictReceipt produces verifiable HMAC-SHA256 signature and detects tampering (1.79ms)
✔ ConversationRelay WS handles setup, streaming Q&A, barge-in interrupt, cap modification, out-of-band DTMF PIN, and signed receipt (192.11ms)
✔ ConversationRelay WS supports multilingual switch (Spanish) and immediate voice block (59.19ms)
tests: 5 | pass: 5 | fail: 0 | duration: 487.59ms
```

## License

MIT License — see [LICENSE](./LICENSE).
