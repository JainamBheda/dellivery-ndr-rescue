import type { Slot } from "../tms/types.ts";
import type { AddressParts } from "./address.ts";
import type { DayRef } from "./dates.ts";
import type { Lang } from "./text.ts";

export type Topic = "order" | "amount" | "who" | "when" | "payment" | "other";

/** Everything the policy needs to know about one customer message. */
export interface Understanding {
  optOut: boolean;
  human: boolean;
  /** Asked for a discount, refund, freebie or compensation. */
  bargain: boolean;
  abusive: boolean;
  affirm: boolean;
  deny: boolean;
  /** Wants the parcel, with or without saying when. */
  wants: boolean;
  /** Does not want it; `notOrdered` when they say they never ordered. */
  refuses: boolean;
  notOrdered: boolean;
  day: DayRef | null;
  slot: Slot | null;
  prepaid: boolean;
  /** Prefers to pay the courier in cash. */
  cash: boolean;
  address: AddressParts | null;
  /** Says the address is wrong or asks to change it, maybe without giving the new one. */
  addressWrong: boolean;
  question: Topic | null;
  offTopic: boolean;
  thanks: boolean;
  greeting: boolean;
  /** Needs a person: already delivered, damaged, fraud claim, courier complaint. */
  complaint: boolean;
  lang: Lang | null;
  source: "rules" | "llm";
}

export const NOTHING: Omit<Understanding, "lang" | "source"> = {
  optOut: false, human: false, bargain: false, abusive: false, affirm: false, deny: false,
  wants: false, refuses: false, notOrdered: false, day: null, slot: null, prepaid: false, cash: false,
  address: null, addressWrong: false, question: null, offTopic: false, thanks: false,
  greeting: false, complaint: false,
};
