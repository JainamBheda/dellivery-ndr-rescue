# Dellivery NDR rescue

[![CI](https://github.com/JainamBheda/dellivery-ndr-rescue/actions/workflows/ci.yml/badge.svg)](https://github.com/JainamBheda/dellivery-ndr-rescue/actions/workflows/ci.yml)

When a cash-on-delivery attempt fails, this agent messages the customer in English, Hinglish, Hindi or Tamil, fixes the problem, and writes the result back to the transport system (TMS). If the customer ignores the chat and one reminder, it calls them once by voice. The desk can watch every chat and take over.

**Live link:** https://dellivery-ndr-rescue-snbq.onrender.com

| Page | What it is |
|---|---|
| `/` | Create a failed delivery in the TMS sandbox and chat as the customer |
| `/ops` | Console for the desk |

More: [discovery note](docs/discovery.md), [architecture](ARCHITECTURE.md), [walkthrough notes](docs/walkthrough.md)

![The desk console: chat list, conversation, shipment, timeline and TMS updates](docs/screenshots/console.png)

**Contents:** [Try it](#try-it-in-two-minutes) · [Screenshots](#screenshots) · [Setup](#setup) · [Test hooks](#test-hooks) · [Feature status](#feature-status) · [Eval](#eval-result) · [Cost](#cost-per-rescued-shipment) · [AI usage log](#ai-usage-log)

## Try it in two minutes

1. Open the [live link](https://dellivery-ndr-rescue-snbq.onrender.com), pick **Address issue** and start the chat.
2. Send `Flat 12, Rose Garden, City Mall ke paas, Mumbai 40001`. The pincode is one digit short, so the agent asks again. Send `400013`, then `haan`.
3. Send one of the days it offers with a time, such as `Monday evening`, then `yes`. The panel beside the chat shows what the TMS now holds. Visits can be booked from today to 3 days ahead, never on a Sunday.
4. Open [/ops](https://dellivery-ndr-rescue-snbq.onrender.com/ops), sign in with a login below, and find your chat. Take it over, reply as a person, and read the timeline.
5. Start another chat and send `STOP`. Nothing is sent after that, not even by the desk.

Step 1 creates a delivery in the TMS sandbox. If the page says the TMS is not answering, the sandbox itself is down.

## Test logins

These are public on purpose and only open sandbox data.

| Role | Email | Password | Can also |
|---|---|---|---|
| Lead | `lead@dellivery.test` | `rescue-lead` | Replace a booking, change brand rules |
| Desk | `desk@dellivery.test` | `rescue-desk` | |

## Screenshots

Taken from this app running on the simulated TMS from the tests. Every customer and brand in them is invented, so the numbers are not results.

| Pincode checked, address read back and saved | Tamil: switched to online payment |
|---|---|
| ![Hinglish chat that rejects a five-digit pincode and then saves the address](docs/screenshots/chat-address.png) | ![Tamil chat that switches the order to online payment](docs/screenshots/chat-tamil.png) |
| **A person takes over the chat** | **Metrics** |
| ![Console with a desk user replying to a customer](docs/screenshots/takeover.png) | ![Contacted, replied, resolved, rescued, time to resolve and cost](docs/screenshots/metrics.png) |
| **Voice call when nobody replies** | **Rules per brand** |
| ![Incoming voice call on the customer's chat page](docs/screenshots/voice-call.png) | ![Tone, allowed actions and languages for each brand](docs/screenshots/brand-rules.png) |

<details><summary>Start page</summary>

![Start page with the five failure reasons](docs/screenshots/start.png)

</details>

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
npm run eval -- --unseen --llm   # 48 unseen chats with real Gemini calls (needs GEMINI_API_KEY)
npm run check:hooks     # plays 18 customers through the test hooks against the real TMS sandbox
npm run typecheck
npm run check:secrets   # scans the full git history
```

CI runs all of these on every push except the two that need the real Gemini or TMS, and runs the tests again on a real Postgres server.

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

| | Feature | Status | Where |
|---|---|---|---|
| M1 | Discovery note | Done | [docs/discovery.md](docs/discovery.md) |
| M2 | TMS client: retries, rate limit, paging, idempotent writes | Done | [client.ts](src/tms/client.ts), [limiter.ts](src/tms/limiter.ts), [outbox.ts](src/outbox.ts) |
| M3 | Agent for all five failure reasons, pincode check, read-back, one reminder, polite close | Done | [src/agent](src/agent), [service.ts](src/service.ts) |
| M4 | Write-back and a timeline for each shipment | Done | [outbox.ts](src/outbox.ts), [service.ts](src/service.ts) |
| M5 | Console: live list, filters, takeover, metrics | Done | [ops.ts](src/ops.ts), [public/ops.js](public/ops.js) |
| M6 | Masked AI prompts and logs, no money promises, STOP | Done | [mask.ts](src/agent/mask.ts), [replies.ts](src/agent/replies.ts), [guarantees.test.ts](test/guarantees.test.ts) |
| G1 | Eval on the 300 samples and 48 unseen chats, and cost per rescued shipment | Done, with and without Gemini | [eval/run.ts](eval/run.ts) |
| G2 | Rules per brand: tone, allowed actions, languages | Done | Console, **Brand rules** |
| Bonus | Pincode check before an address is saved | Done | [policy.ts](src/agent/policy.ts) |
| Bonus | Replies in Hindi and Tamil script | Done. Not yet reviewed by a native speaker | [replies.ts](src/agent/replies.ts) |
| Bonus | Voice call when the customer does not reply | Done in the browser. Real phone calls are built, but need a Twilio account and have not been tried with one | [call.js](public/call.js), [phone.ts](src/phone.ts) |

### Voice call

If the reminder gets no answer, the agent calls the customer once, inside contact hours. If nobody answers, the desk gets the chat and the customer can still call back from the chat page. To try it, start a chat and press **Ring this customer**.

**In the browser (on by default, free)**
- The agent's fixed replies are spoken aloud, and the customer's words take the same path as a typed message. So it reads the details back before booking, STOP works, and it cannot book twice.
- It rings with the page closed too, if the customer pressed **Allow** on the chat page. The notification we send is empty, so the browser maker's push service sees no name, order or address. On an iPhone this only works if the page was added to the home screen.
- If the device has no Hindi or Tamil voice, our own server speaks the line with the open-source eSpeak NG. It sounds robotic, but no words leave our server. In address chats, online browser voices are never used.
- Recent desktop Chrome can understand English and Hindi on the device itself after a one-time download, which the call screen offers. In address chats the microphone only works that way; otherwise the customer types the address. There is no Tamil download, so Tamil addresses are always typed.
- In other chats without the download, speech goes to the browser maker's service, and a customer could still say an address aloud.

**On a real phone (off until you add a Twilio account)**
- The customer answers with the keypad: a day, a time, yes or no, 0 for a person, 9 for STOP. We do not record the call or turn speech into text. An address is never spoken: address chats are asked to type it in the chat.
- Pressing no key, or a voicemail box, counts as a missed call. There is only ever one call.
- Set `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_FROM_NUMBER` and `PHONE_TEST_NUMBER`. Demo chats then ring the test number. Customers are only dialled if their number is in `PHONE_ALLOWLIST`, because sandbox data may hold strangers' numbers. Chats from the test hooks never dial.
- **Not yet tried with a real Twilio account.** The tests use a stand-in for it. Calling real customers in India also needs a suitable number and Legal's approval.

### Test through the hooks

`npm run check:hooks` creates fresh deliveries in the real TMS sandbox, plays 18 customers in four languages through `/api/eval`, then reads the TMS. On 23 Dec 2026, with real Gemini and a third of write responses lost on purpose, 18 of 18 ended right and nothing was booked twice. These 18 are common cases and we wrote them, so this checks the whole path and is not a measure of unseen accuracy.

### Eval result

300 of 300 sample chats ended with the right result in the TMS, and all 264 chats with a reply to check were answered in the customer's language. The run uses a simulated TMS that returns random 500s and loses replies.

**This is not accuracy on unseen chats.** The rules were written while reading these samples. The 69 harder chats in `test/conversations.test.ts` were written separately: 65 of the first 68 passed at first, and the 3 failures led to fixes.

### Unseen chats

The rules explain every message in the 300 samples, so those chats never reach Gemini and cannot measure it. [eval/data/unseen_conversations.jsonl](eval/data/unseen_conversations.jsonl) holds 48 new chats, 12 in each language, written after the rules were frozen and committed before their first run.

| | Rules only | Rules + Gemini |
|---|---|---|
| First run | 40 of 48, with 5 wrong writes to the TMS | 42 of 48, with 6 wrong writes |
| After fixing the wrong writes it found | 42 of 48, no wrong write | 47 of 48, no wrong write |

The wrong writes were: a remark like "the flat number got missed" saved as part of the address (3 in each run), a guess between two days in one message (2 with rules only, 1 with Gemini), and Gemini reading an angry message as STOP (2). Those were fixed, along with three ways to say STOP and one word with two meanings found while checking the fixes, and Gemini got its backup model. Words the rules do not know, such as "after lunch", were left alone: that is the job Gemini does. **The second row is no longer unseen**, and it is one run: Gemini's results change with Google's load. In the last run 4 of 41 Gemini calls failed even after a retry, and those chats fell back to the rules.

### Cost per rescued shipment

The console shows it live. Local rules cost ₹0, and only messages they cannot read go to Gemini, whose cost is recorded per call. The web chat has no message fee. WhatsApp will: set it in `CHANNEL_COST_INR_PER_CHAT` so the number stays honest.

Measured on the unseen chats with Gemini: 41 calls for 48 chats cost ₹0.74, so about **₹0.018 per call and ₹0.032 per rescued shipment** (23 rescued). On the 300 samples the rules answer everything, so the AI cost there is ₹0. Prices are Google's paid tier, checked on 22 Dec 2026: $0.30 in and $2.50 out per million tokens for `gemini-3.5-flash-lite`, $0.25 and $1.50 for `gemini-3.1-flash-lite`, at ₹90 to the dollar. A call that times out is not counted, because Google returns no token count for it, though Google may still bill it.

## AI usage log

**In the product:** Gemini only labels masked messages that the local rules cannot read. It never writes to a customer, sees an address, or decides an action. `gemini-3.5-flash-lite` answers first. If Google is overloaded or slow, one retry goes to `gemini-3.1-flash-lite`, within 12 seconds in all. In tests on 22 Dec 2026, a quarter to a third of single calls failed with "high demand" (503) or a timeout, and the retry on a second model cut that to about 1 in 10. When both fail, the rules answer, and they ask again rather than guess. On Google's free tier, prompts may be used to improve Google products, so use a paid key for real customers.

**While building:** Claude Code (Claude Opus 5.5 and 5.6) wrote most of the code, tests and documents, working from the brief. Mistakes in its work that testing caught:

| Mistake | How it was found | Fix |
|---|---|---|
| STOP in one chat did not silence the same person's other open chat | Code review, then a failing test | STOP now covers every chat of that person |
| A second chat could hide a rescue in the metrics | CI on real Postgres | A resolved chat now always counts |
| "How much do I have to pay?" switched the order to online payment | Harder test chats | Questions about the amount are read first |
| An address in Latin letters switched a Hindi chat to English | Trying it in a browser | An address alone no longer changes the language |
| A test used a phone number from the client's data | The secrets check | Replaced with invented data |
| A remark like "the flat number got missed" was saved as part of the address | Unseen eval | Remarks about the address are dropped |
| "Wapas aa jaunga" (I'll come back) counted as "send it back", and the same in Hindi and Tamil | Unseen eval | These words now need a verb such as "le jao" or "bhej do" |
| With two days in one message, the rules picked one | Unseen eval | They ask again. A refusal that gives a delivery time is not acted on either |
| Gemini read angry messages as STOP, so the TMS got an opt-out | Unseen eval, real Gemini calls | The prompt follows the client's rule: anger gets a polite close |
| Customer chats could wait behind the background TMS sync | Reading the limiter after five chats at once timed out on the live site | The sync now uses a third of its share while people are chatting |
| The chat page cut off the newest message, kept "Pay online" after the switch, and offered "Tomorrow" on a Saturday | Taking the screenshots for this page | It scrolls last, hides the used option, and offers Monday |
| "Koi message nahi chahiye" and similar Hindi and Tamil ways to say STOP were caught only by Gemini | Checking the fix above | Added to the local STOP rules, which work without Gemini |
