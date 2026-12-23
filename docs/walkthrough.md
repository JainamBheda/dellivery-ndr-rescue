# Walkthrough notes

## Role-play: explaining a wrong reschedule to the ops head

1. **Say what happened first.** "A customer asked for Thursday evening and we booked Wednesday evening. The courier went, and nobody was home. That is our mistake."
2. **Show the evidence.** Open the chat in the console. The timeline shows what the customer wrote, what we read back, their "yes", and the exact update we sent with its key.
3. **Say what is already done.** The customer has been contacted by a person, and a lead has replaced the booking.
4. **Say how many others are affected.** Search for other chats with the same phrase, and give a number. Do not say "probably just this one".
5. **Say what changes.** The phrase becomes a test. Until it passes, the agent sends that phrase to the desk. If several chats are affected, switch "New slot" off for the brand in Brand rules. That takes effect on the next message.
6. **Do not** blame the customer for confirming, the AI, or the TMS.

**A real one from testing.** "Abhi main bahar hoon, parso dopahar mein bhej dena" (I'm out now, send it the day after tomorrow, afternoon) was booked for today. The rules saw two days, "abhi" and "parso", and picked one. Gemini reads it correctly when asked directly, but did not settle it on that run. The read-back said today, and the scripted customer said yes. Now, with two days in one message the rules act on neither: Gemini decides, or the agent asks again. A test covers it.

## Scoping trade-offs

- **Left out: real WhatsApp.** It needs a verified business account.
- **Phone calls are built but switched off.** They need a paid account, a number and Legal's approval, and have not been tried with a real account. The browser call shows the same flow for free.
- **One call, after one reminder.** Ritu said "we don't spam", so the call is a single step before the desk and can be switched off with `VOICE_CALLS=false`.
- **Chose accuracy over charm.** Fixed replies and a confirmation step make chats slightly longer, but a wrong booking earns a courier penalty.
- **Sent hard cases to people.** Changed bookings, complaints, and customers we cannot understand go to the desk with the reason written on the chat.
- **What I would add next:** the delivery-result feed, WhatsApp, then switching on phone calls for the pilot brands.

## Week 1 of a real rollout

Start with two brands and keep a comparable group on the old phone process. Without that group, a lower RTO rate proves nothing.

| Measure daily | Why | Act when |
|---|---|---|
| Double bookings | Couriers get penalised | Any at all: stop automatic booking |
| Messages sent after STOP | Legal | Any at all: stop outreach |
| Contacted within 30 minutes | The main promise | Below 90% |
| Reply rate, by language and brand | Shows whether chat reaches people | A language is far below the others |
| 50 chats a day read by the desk | The only check on wrong outcomes | More than 2 wrong in 50 |
| Chats sent to the desk, and why | Shows what the agent cannot do yet | One reason dominates |
| Re-attempt success against the comparison group | The real result | From day 4, when the first re-attempts are done |
| Cost per rescued shipment | Ritu's question | Above ₹10 |
| Gemini calls that fail after the retry | The rules then understand less | Above 10%: check Google's status, move to a paid key |
