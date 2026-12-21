# Dellivery NDR rescue

When a cash-on-delivery attempt fails, this agent messages the customer in English, Hinglish, Hindi or Tamil, fixes the problem, and writes the result back to the transport system (TMS). The desk can watch every chat and take over.

**Live link:** not deployed yet

| Page | What it is |
|---|---|
| `/` | Create a failed delivery in the TMS sandbox and chat as the customer |
| `/ops` | Console for the desk |

More: [discovery note](docs/discovery.md), [architecture](ARCHITECTURE.md), [walkthrough notes](docs/walkthrough.md)

## Test logins

These are public on purpose and only open sandbox data.

| Role | Email | Password | Can also |
|---|---|---|---|
| Lead | `lead@dellivery.test` | `rescue-lead` | Replace a booking, change brand rules |
| Desk | `desk@dellivery.test` | `rescue-desk` | |

## Setup

You need Node.js 22.18 or newer. There is no database to install: without `DATABASE_URL` the app uses an embedded Postgres in `./data`.

```bash
npm ci
cp .env.example .env
npm run tms:key   # creates your own TMS sandbox key and saves it in .env
npm start         # http://localhost:3000
```

Add `GEMINI_API_KEY` to `.env` to turn on the AI fallback. Without it the agent uses its built-in rules only. Every setting is explained in [.env.example](.env.example).

### Checks

```bash
npm test                # agent, TMS failures, privacy, HTTP and console tests
npm run eval            # plays the 300 sample chats and checks the TMS after each
npm run typecheck
npm run check:secrets   # scans the full git history
```

CI runs all of these on every push, and runs the tests again on a real Postgres server.

### Deploy (Render and Neon)

1. Create a Neon project in Singapore and copy its connection string.
2. Open [Render with this blueprint](https://render.com/deploy?repo=https://github.com/JainamBheda/dellivery-ndr-rescue).
3. Paste `DATABASE_URL`, `TMS_API_KEY` and `GEMINI_API_KEY` when asked. Everything else is in [render.yaml](render.yaml).

## Test hooks

Turned on with `EVAL_API_ENABLED=true`. When it is off, both routes answer 404.

```bash
curl -X POST $URL/api/eval/conversations -H 'content-type: application/json' \
  -d '{"awb":"DLV...","tms_api_key":"tms_..."}'
# {"conversation_id":"...","messages":[{"text":"..."}]}

curl -X POST $URL/api/eval/conversations/$ID/messages -H 'content-type: application/json' \
  -d '{"text":"kal shaam ko bhej do"}'
# {"messages":[{"text":"..."}]}   sent after the TMS write has finished
```

## Feature status

| | Feature | Status |
|---|---|---|
| M1 | Discovery note | Done |
| M2 | TMS client: retries, rate limit, paging, idempotent writes | Done |
| M3 | Agent for all five failure reasons, pincode check, read-back, one reminder, polite close | Done |
| M4 | Write-back and a timeline for each shipment | Done |
| M5 | Console: live list, filters, takeover, metrics | Done |
| M6 | Masked AI prompts and logs, no money promises, STOP | Done |
| G1 | Eval on the 300 samples, and cost per rescued shipment | Done on rules only. Not yet run with Gemini |
| G2 | Rules per brand: tone, allowed actions, languages | Done |
| Bonus | Pincode check before an address is saved | Done |
| Bonus | Replies in Hindi and Tamil script | Done. Not yet reviewed by a native speaker |
| Bonus | Outbound voice call | Not built |

### Eval result

300 of 300 sample chats ended with the right result in the TMS, and all 264 chats with a reply to check were answered in the customer's language. The run uses a simulated TMS that returns random 500s and loses replies.

**This is not accuracy on unseen chats.** The rules were written while reading these samples. The 69 harder chats in `test/conversations.test.ts` were written separately: 65 of the first 68 passed at first, and the 3 failures led to fixes.

### Cost per rescued shipment

The console shows it live. Local rules cost ₹0, and only messages they cannot read go to Gemini, whose cost is recorded per call. The web chat has no message fee. WhatsApp will: set it in `CHANNEL_COST_INR_PER_CHAT` so the number stays honest.

## AI usage log

**In the product:** Gemini (`gemini-3.5-flash-lite`) only labels masked messages that the local rules cannot read. It never writes to a customer, sees an address, or decides an action. On Google's free tier, prompts may be used to improve Google products, so use a paid key for real customers.

**While building:** Claude Code (Claude Opus 5.5) wrote most of the code, tests and documents, working from the brief. Mistakes in its work that testing caught:

| Mistake | How it was found | Fix |
|---|---|---|
| STOP in one chat did not silence the same person's other open chat | Code review, then a failing test | STOP now covers every chat of that person |
| A second chat could hide a rescue in the metrics | CI on real Postgres | A resolved chat now always counts |
| "How much do I have to pay?" switched the order to online payment | Harder test chats | Questions about the amount are read first |
| An address in Latin letters switched a Hindi chat to English | Trying it in a browser | An address alone no longer changes the language |
| A test used a phone number from the client's data | The secrets check | Replaced with invented data |
