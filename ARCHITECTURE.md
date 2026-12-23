# Architecture

One Node.js service and one Postgres database. The service reads failed deliveries from the TMS, chats with customers, writes outcomes back, and serves the desk console.

```mermaid
flowchart LR
  TMS[(TMS sandbox)]
  subgraph service[Node.js service]
    IN[Poller + webhook]
    CONV[Conversation service]
    RULES[Local rules]
    MASK[PII masking]
    POLICY[Policy and fixed replies]
    OUT[Write outbox]
    CLIENT[TMS client:<br/>rate limit, retries, paging]
  end
  LLM[Gemini]
  CUST[Customer web chat]
  DESK[Ops console]
  EVAL[Test hooks /api/eval]
  DB[(Postgres)]

  TMS --> CLIENT --> IN --> CONV
  CUST <--> CONV
  EVAL <--> CONV
  DESK <--> CONV
  CONV --> RULES -->|not understood| MASK --> LLM
  RULES --> POLICY
  LLM -->|labels only| POLICY
  POLICY --> OUT --> CLIENT --> TMS
  CONV <--> DB
  OUT <--> DB
```

## How one message is handled

1. The message is saved. If this person ever said STOP, nothing else happens.
2. **Local rules** read it: dates, slots, addresses, pincodes, yes/no, refusal, STOP, in four languages. If they explain every meaningful word, no AI is called. If they find two different days, or a refusal that comes with a delivery time, they act on neither.
3. Otherwise the text is **masked** and sent to Gemini, which returns labels such as "wants tomorrow evening". It never writes a reply and never sees an address. If text still looks like an address after masking, it is not sent.
4. **Policy** (plain code) decides the next step: ask, check a pincode, read the details back, write, hand to the desk, or close.
5. The reply is a **fixed template** in the customer's language. The AI cannot promise a discount because it cannot write to the customer.
6. Writes go through the **outbox**, and the reply waits until the TMS has answered.

Gemini answers "high demand" (503) or hangs in bursts. A failed or slow call (6 seconds) gets one retry on a second model, `gemini-3.1-flash-lite`, within 12 seconds in all; the two rarely fail at the same moment. A 400 or a 429 is not retried. After three failed messages in a row, Gemini is skipped for a minute. Whenever it cannot help, the rules' reading is used, and if that is not enough the agent asks again, then hands the chat to the desk.

## Reminder, voice call, desk

Silence leads to one reminder, then one voice call, then the desk. The chat stores the call's state (`ringing`, `active`, `ended`, `missed`, `declined`), and the customer's page shows it. The browser does the speaking and listening ([public/call.js](public/call.js)); the server only ever sees text, which goes through steps 1 to 6 above. If the device has no voice for the language, the server makes the sound ([src/voice.ts](src/voice.ts)). If the page is closed, an empty push wakes a small worker, which asks our server whether a call is waiting ([src/push.ts](src/push.ts), [public/sw.js](public/sw.js)).

With a Twilio account, the same step dials a phone instead ([src/phone.ts](src/phone.ts)). Each key becomes the sentence a customer would have typed, so the keypad has no booking logic of its own. The call is saved before dialling and the request is never retried, so a crash or a lost answer cannot ring twice. Requests from Twilio must carry a valid signature, and a repeated key press is ignored.

 There is no call outside contact hours, after STOP, or while a person has the chat.

## Never booking twice

The TMS books again for every new idempotency key, and it sometimes loses the reply to a write that worked. Four things prevent a double booking:

| Layer | What it stops |
|---|---|
| The key is a hash of shipment, failure, action and details | A retry, a double tap or a restarted server always sends the same key |
| Unique index `writebacks_once` in Postgres | Two different bookings for one failed delivery, whatever the code does |
| The intent is saved before the first call | A crash mid-write is picked up again after restart, with the same key |
| The shipment is read before the first try and after a lost reply | Booking over a visit someone else already made |

If a customer changes their mind after booking, the chat goes to the desk. Only a lead can replace a booking, because the courier may already have the first one.

## Data model

| Table | One row per | Notes |
|---|---|---|
| `tms_accounts` | TMS key | The key is encrypted. Test-hook keys are kept apart from the live one |
| `shipments` | AWB | Latest TMS state, and a keyed hash of the phone for STOP |
| `conversations` | Chat | State, language, who controls it, outcome, reminder time |
| `messages` | Message | Customer, agent or human |
| `events` | Timeline entry | Everything that happened to a shipment, and who did it |
| `writebacks` | Intended TMS write | The outbox: key, status, attempts, response |
| `opt_outs` | Person who said STOP | Checked before every message, including the desk's |
| `llm_calls` | AI call | Masked prompt, tokens, cost in rupees, time |
| `brand_configs` | Brand | Tone, allowed actions, languages |

The schema is in [src/db.ts](src/db.ts).

## Trade-offs

| Choice | Why | What it costs |
|---|---|---|
| Rules first, AI second | Cheaper, instant, and no customer data leaves for ordinary messages | More code to maintain. New phrasings depend on the AI until a rule is added |
| Gemini Flash-Lite with a second model as backup | About ₹0.018 a call, and labelling needs no bigger model | Google overloads often: in testing a quarter to a third of single calls failed, and about 1 in 10 still fail after the retry |
| Fixed replies instead of AI-written ones | No false promises, in any language | Replies are less varied |
| Always confirm before writing | A wrong booking costs more than one extra message | One more message per chat |
| Polling every 2 minutes plus the webhook | The TMS team says the webhook drops events | Uses part of the 30 requests a minute |
| One process, with locks in memory | Simple, and enough for the pilot | For several servers, the per-chat lock must move to Postgres. Bookings are already safe, because the database enforces them |
| Voice call in the browser | Free, works today, and uses the same agent and guards | Ringing a closed page needs the customer's permission. Without the on-device download, the browser maker's service turns speech into text, so addresses are typed |
| Keypad, not speech, on real phones | Works the same in all four languages, and no speech is recorded or turned into text | A caller cannot give an address, only choices |
| Web chat instead of WhatsApp | Real WhatsApp needs business approval | The channel still has to be connected |
| "Rescued" means confirmed and accepted by the TMS | The sandbox never reports the final delivery | It overstates real deliveries until that feed exists |
| Plain JavaScript pages, no build step | Fast to load and easy to change on site | A larger console would need a framework |

## Security

- Customer chats open only through a random link. Console users sign in, and the session cookie is signed, HttpOnly and SameSite=Strict.
- Phone numbers are masked in the console. Showing one is recorded in the timeline.
- Logs pass through the same masking as AI prompts.
- `npm run check:secrets` scans the full git history. CI runs it on every push.

## Known limits

- The four-language rules were written while reading the 300 sample chats, so the 100% sample score is not a measure of unseen chats. On 48 chats written later, the first run scored 40 with rules alone and 42 with Gemini (see README).
- Hindi and Tamil templates have not been reviewed by a native speaker.
- STOP is matched by phone number, so it covers a person across parcels but not across two phones.
