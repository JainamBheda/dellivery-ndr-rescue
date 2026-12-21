export type Slot = "morning" | "afternoon" | "evening";
export const SLOTS: readonly Slot[] = ["morning", "afternoon", "evening"];

export type ReasonCode =
  | "CUSTOMER_NOT_REACHABLE"
  | "ADDRESS_ISSUE"
  | "FUTURE_DELIVERY_REQUESTED"
  | "CUSTOMER_REFUSED"
  | "COD_NOT_READY";

export interface Address {
  line1: string;
  landmark?: string | null;
  city: string;
  pincode: string;
}

export interface NdrEvent {
  ndr_id: string;
  awb: string;
  brand: string;
  reason_code: ReasonCode;
  courier_remark: string;
  attempt_no: number;
  attempted_at: string;
  payment_mode: string;
  cod_amount: number;
  customer: { name: string; phone: string; preferred_language: string | null };
  address: Address;
  items: { sku: string; name: string; qty: number }[];
  status?: string;
}

export interface NdrPage {
  data: NdrEvent[];
  page: number;
  per_page: number;
  total: number;
  next_page: number | null;
}

/** Every write returns this; GET /shipments adds brand, cod_amount and timeline. */
export interface ShipmentState {
  awb: string;
  status: string;
  next_attempt: { date: string; slot: Slot } | null;
  address: Address;
  payment_mode: string;
  payment_link?: string | null;
  opted_out: boolean;
  timeline?: { at: string; event: string; detail: string }[];
}

export type WriteKind = "reattempt" | "address" | "prepaid" | "rto" | "opt_out";

export interface WritePayloads {
  reattempt: { date: string; slot: Slot; note?: string };
  address: Address;
  prepaid: { mode: "prepaid" };
  rto: { reason: string };
  opt_out: Record<string, never>;
}
