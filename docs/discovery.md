# Discovery note: NDR rescue pilot

Sources: client brief, kick-off call, 2,000 NDR events, 300 sample chats, and tests against the TMS sandbox.

## Problem and today's process

About 18% of cash-on-delivery shipments fail on the first attempt. The courier marks a failed delivery (an NDR), the 40-person desk works through a spreadsheet by phone, and whoever answers gets a new slot or address typed into the TMS. The desk reaches about 35% of customers, usually after the courier has already marked the return (RTO). Each return costs the brand ₹150 to ₹200.

## Users

| User | What they need |
|---|---|
| Customer | A quick way to say when, where or how to pay, in their own language |
| NDR desk (Fatima) | Every chat on one screen, only the hard ones to handle, takeover with full context |
| Ops head (Ritu) | How many shipments were rescued, and at what cost |
| TMS team (Karan) | A client that respects the limits and never books twice |

## What the data says (2,000 NDRs, 11 to 16 December)

| Reason | Share | Can chat fix it? |
|---|---|---|
| Customer not reachable | 38% | Yes, with a new slot |
| Address issue | 23% | Yes, with house number, landmark and pincode |
| Asked for a later day | 14% | Yes, with a new slot |
| Customer refused | 13% | Sometimes. Otherwise confirm the return early |
| Cash not ready | 12% | Yes, by paying online or with a new slot |

51% are already on the second attempt, so speed matters most. 31% have no language on file, so the agent opens in English and follows whatever the customer writes.

## Success metrics

| Metric | Today | Target in 4 weeks |
|---|---|---|
| RTO rate, pilot brands | 31% | below 24% |
| Re-attempt success | not measured | above 70% |
| Contacted within 30 minutes, inside contact hours | not measured | 95% |
| Median time to resolve | not measured | under 2 hours |
| Cost per rescued shipment | not measured | under ₹10 |
| Double bookings, messages after STOP, promises of money | not measured | zero |

"Rescued" in the console means the customer confirmed a fix and the TMS accepted it. It does **not** mean delivered. The sandbox never reports the result of the next attempt, so the first two metrics need that feed from the TMS team.

## Scope

**In:** reading NDRs; chat for all five reasons in English, Hinglish, Hindi and Tamil; new slot, corrected address with pincode check, switch to online payment, confirmed return; one reminder, one voice call, then the desk; console with takeover, timeline and metrics; rules per brand.

**Out, and why:**
- **Real WhatsApp:** needs a verified business account and approved templates. The web chat runs the same agent, so only the channel changes.
- **Phone calls to real customers:** built with keypad answers, but off. They need a Twilio account, a suitable number and Legal's approval. Until then the one voice call rings in the browser.
- **Changing a booked slot automatically:** the TMS books a second visit instead of replacing the first, so a change goes to the desk.
- **Discounts, refunds, free delivery:** forbidden by the brief.

## Risks

| Risk | What we do about it |
|---|---|
| The TMS loses the reply to a booking that worked, and a retry books twice | One key per booking, a database rule that allows one booking per failure, and a check of the shipment before a retry |
| Personal data reaches the AI provider | Most messages never leave our server. The rest are masked, and text that still looks like an address is not sent |
| The agent misreads a slot | Nothing is written until the customer confirms the exact day and slot |
| 30 TMS requests a minute is too few | A chat uses 3 to 7, so one key handles roughly 350 chats an hour. A full rollout needs a higher limit |
| Hindi and Tamil wording sounds unnatural | Native speakers on the desk approve the templates before launch |

## Questions for Ritu and Karan

1. Which hours may we message customers? We assumed 8:00 to 21:00.
2. Can the TMS send us the result of each re-attempt?
3. Can a booked slot be changed instead of booked again?
4. Does STOP cover the person or only that parcel? We assumed the person.
