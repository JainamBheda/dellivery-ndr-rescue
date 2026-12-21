import { sha256 } from "./crypto.ts";
import type { Queryable, Row } from "./db.ts";
import { TmsRejected, TmsUnavailable, type TmsClient } from "./tms/client.ts";
import type { ShipmentState, WriteKind } from "./tms/types.ts";
import type { WriteIntent, WriteResult } from "./agent/policy.ts";

const canonical = (o: unknown): string =>
  o && typeof o === "object" && !Array.isArray(o)
    ? `{${Object.keys(o).sort().map((k) => `${JSON.stringify(k)}:${canonical((o as Row)[k])}`).join(",")}}`
    : JSON.stringify(o) ?? "null";

/**
 * The key comes from what is being done, not from when or by which process. A retry after a
 * crash, a double tap or a second server all produce the same key. The payload is part of it
 * because the TMS answers a reused key with the first result, even if the body changed.
 */
export function idempotencyKey(o: { account: string; awb: string; ndrId: string; kind: WriteKind; seq: number; payload: unknown }): string {
  return `ndr-${sha256([o.account, o.awb, o.ndrId, o.kind, o.seq, canonical(o.payload)].join("|")).slice(0, 40)}`;
}

/** Records the intent before anything is sent. Returns null if a different one already holds the slot. */
export async function enqueue(
  q: Queryable,
  o: { shipment: Row; account: string; conversationId: string | null; intent: WriteIntent; actor: string; seq?: number },
): Promise<Row | null> {
  const seq = o.seq ?? 1;
  const key = idempotencyKey({ account: o.account, awb: o.shipment.awb, ndrId: o.shipment.ndr_id, kind: o.intent.kind, seq, payload: o.intent.payload });
  await q.query(
    `insert into writebacks (shipment_id, conversation_id, ndr_id, kind, seq, payload, idempotency_key, actor)
     values ($1,$2,$3,$4,$5,$6::jsonb,$7,$8) on conflict do nothing`,
    [o.shipment.id, o.conversationId, o.shipment.ndr_id, o.intent.kind, seq, JSON.stringify(o.intent.payload), key, o.actor],
  );
  // A write we once gave up on may be tried again: same key, so still at most one effect.
  await q.query("update writebacks set status='pending' where idempotency_key=$1 and status in ('failed','cancelled')", [key]);
  return (await q.query("select * from writebacks where idempotency_key=$1", [key]))[0] ?? null;
}

/** Does the shipment already look the way this write wants it to? */
export function reflects(s: ShipmentState, kind: WriteKind, payload: Row): boolean {
  switch (kind) {
    case "reattempt":
      return s.status === "REATTEMPT_SCHEDULED" && s.next_attempt?.date === payload.date && s.next_attempt?.slot === payload.slot;
    case "address":
      return s.address.line1 === payload.line1 && s.address.pincode === payload.pincode && (s.address.landmark ?? "") === (payload.landmark ?? "");
    case "prepaid":
      return /^PREPAID/.test(s.payment_mode);
    case "rto":
      return s.status === "RTO_CONFIRMED";
    case "opt_out":
      return s.opted_out;
  }
}

/** Sends one recorded write. Never claims success or failure it has not seen. */
export async function send(q: Queryable, tms: TmsClient, awb: string, w: Row): Promise<WriteResult> {
  const kind = w.kind as WriteKind;
  if (w.status === "succeeded") return { kind, status: "succeeded", tms: w.response };
  if (w.status === "rejected") return { kind, status: "rejected", code: w.code };

  const finish = async (status: string, extra: { code?: string; response?: unknown } = {}) => {
    await q.query("update writebacks set status=$2, code=$3, response=$4::jsonb, done_at=clock_timestamp() where id=$1", [
      w.id, status, extra.code ?? null, extra.response ? JSON.stringify(extra.response) : null,
    ]);
  };
  const ok = async (tmsState: ShipmentState): Promise<WriteResult> => {
    await finish("succeeded", { response: tmsState });
    return { kind, status: "succeeded", tms: tmsState };
  };

  // The TMS books again for any new key, so before the first send we look for a booking
  // made by someone else (the desk, another tool). Later sends reuse our key and are safe.
  if (kind === "reattempt" && w.attempts === 0 && w.seq === 1) {
    let now: ShipmentState;
    try {
      now = await tms.getShipment(awb);
    } catch (err) {
      if (err instanceof TmsUnavailable) return { kind, status: "pending" };
      throw err;
    }
    if (reflects(now, kind, w.payload)) return ok(now);
    if (now.status === "REATTEMPT_SCHEDULED" || now.status === "RTO_CONFIRMED") {
      await finish("cancelled", { code: "CONFLICT" });
      return { kind, status: "conflict", tms: now };
    }
  }

  // Counted before sending: after a crash we must assume it may have gone out.
  await q.query("update writebacks set attempts = attempts + 1 where id=$1", [w.id]);
  try {
    return await ok(await tms.write(kind, awb, w.payload, w.idempotency_key));
  } catch (err) {
    if (err instanceof TmsRejected) {
      await finish("rejected", { code: err.code });
      return { kind, status: "rejected", code: err.code };
    }
    if (!(err instanceof TmsUnavailable)) throw err;
    try {
      const now = await tms.getShipment(awb);
      if (reflects(now, kind, w.payload)) return ok(now);
    } catch {
      // Still down. The row stays pending and is retried with the same key.
    }
    return { kind, status: "pending" };
  }
}
