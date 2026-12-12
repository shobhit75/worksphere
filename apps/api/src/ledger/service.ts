import { createHash, createHmac, timingSafeEqual } from "crypto";
import { PoolClient } from "pg";
import { withTx, query } from "../db";

export class LedgerError extends Error {
  constructor(public status: number, public code: string, message?: string) {
    super(message || code);
  }
}

export const MAX_AMOUNT_MINOR = 1_000_000_000_000; // 10^12 minor units: well inside BigInt and JS safe-integer range
const RETRYABLE = new Set(["40001", "40P01"]); // serialization failure, deadlock detected

/** Test seam: lets a test (or an evaluator's drill) crash the process between the steps of a posting. */
export const faults: { afterFirstEntry?: () => void } = {};

const sha = (v: unknown) => createHash("sha256").update(JSON.stringify(v)).digest("hex");

async function retrying<T>(fn: () => Promise<T>, attempts = 4): Promise<T> {
  for (let i = 1; ; i++) {
    try {
      return await fn();
    } catch (err: any) {
      if (RETRYABLE.has(err?.code) && i < attempts) {
        await new Promise((r) => setTimeout(r, 5 * i + Math.random() * 10));
        continue;
      }
      throw err;
    }
  }
}

function mapPgError(err: any): never {
  if (err instanceof LedgerError) throw err;
  if (err?.code === "23514" && /insufficient_funds/.test(err.message)) throw new LedgerError(409, "insufficient_funds");
  if (err?.code === "23514") throw new LedgerError(409, "ledger_invariant_violation");
  throw err;
}

export type Account = { id: string; organisation_id: string; name: string; kind: string; currency: string; balance_minor: string };

export async function createAccount(org: string, name: string, kind: "customer" | "settlement", currency = "USD"): Promise<Account> {
  try {
    const r = await query<Account>(
      `INSERT INTO ledger_accounts (organisation_id, name, kind, currency) VALUES ($1,$2,$3,$4) RETURNING *`,
      [org, name, kind, currency.toUpperCase()]
    );
    return r.rows[0];
  } catch (err: any) {
    if (err.code === "23505") throw new LedgerError(409, "account_exists");
    throw err;
  }
}

export async function listAccounts(org: string): Promise<Account[]> {
  return (await query<Account>(`SELECT * FROM ledger_accounts WHERE organisation_id=$1 ORDER BY created_at`, [org])).rows;
}

type PostLine = { accountId: string; amountMinor: number };

/** Inserts one balanced transaction. Lines are written in account-id order so concurrent postings take row locks in the
 *  same order (no lock cycles -> no deadlocks between A->B and B->A). Idempotent on (org, idempotencyKey). */
async function post(
  c: PoolClient,
  org: string,
  kind: "transfer" | "deposit" | "reversal",
  key: string,
  requestHash: string,
  lines: PostLine[],
  extra: { externalRef?: string; reversesId?: string; memo?: string } = {}
): Promise<{ id: string; replayed: boolean }> {
  const ins = await c.query(
    `INSERT INTO ledger_transactions (organisation_id, kind, idempotency_key, request_sha256, external_ref, reverses_id, memo)
     VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (organisation_id, idempotency_key) DO NOTHING RETURNING id`,
    [org, kind, key, requestHash, extra.externalRef ?? null, extra.reversesId ?? null, extra.memo ?? ""]
  );
  if (!ins.rowCount) {
    const prior = await c.query(`SELECT id, request_sha256 FROM ledger_transactions WHERE organisation_id=$1 AND idempotency_key=$2`, [org, key]);
    if (prior.rows[0].request_sha256 !== requestHash) throw new LedgerError(409, "idempotency_key_reused_with_different_request");
    return { id: prior.rows[0].id, replayed: true };
  }
  const txId = ins.rows[0].id as string;
  const ordered = [...lines].sort((a, b) => (a.accountId < b.accountId ? -1 : a.accountId > b.accountId ? 1 : 0));
  for (let i = 0; i < ordered.length; i++) {
    await c.query(`INSERT INTO ledger_entries (transaction_id, organisation_id, account_id, amount_minor) VALUES ($1,$2,$3,$4)`, [txId, org, ordered[i].accountId, ordered[i].amountMinor]);
    if (i === 0) faults.afterFirstEntry?.();
  }
  return { id: txId, replayed: false };
}

function checkAmount(n: unknown): number {
  if (!Number.isSafeInteger(n) || (n as number) <= 0 || (n as number) > MAX_AMOUNT_MINOR) throw new LedgerError(400, "invalid_amount");
  return n as number;
}

async function loadAccounts(c: PoolClient, org: string, ids: string[]) {
  const r = await c.query(`SELECT id, currency FROM ledger_accounts WHERE organisation_id=$1 AND id = ANY($2::uuid[])`, [org, ids]);
  if (r.rowCount !== new Set(ids).size) throw new LedgerError(404, "account_not_found"); // also covers other tenants' accounts
  return r.rows as { id: string; currency: string }[];
}

export async function transfer(org: string, input: { fromAccountId: string; toAccountId: string; amountMinor: number; memo?: string }, idempotencyKey: string) {
  const amount = checkAmount(input.amountMinor);
  if (input.fromAccountId === input.toAccountId) throw new LedgerError(400, "same_account");
  const hash = sha({ t: "transfer", ...input, amountMinor: amount });
  try {
    return await retrying(() =>
      withTx(async (c) => {
        const accts = await loadAccounts(c, org, [input.fromAccountId, input.toAccountId]);
        if (accts[0].currency !== accts[1].currency) throw new LedgerError(400, "currency_mismatch");
        return post(c, org, "transfer", idempotencyKey, hash, [
          { accountId: input.fromAccountId, amountMinor: -amount },
          { accountId: input.toAccountId, amountMinor: amount },
        ], { memo: input.memo });
      })
    );
  } catch (err) {
    return mapPgError(err);
  }
}

export async function reverse(org: string, transactionId: string, reason = "") {
  try {
    return await retrying(() =>
      withTx(async (c) => {
        const orig = await c.query(`SELECT id, kind FROM ledger_transactions WHERE id=$1 AND organisation_id=$2`, [transactionId, org]);
        if (!orig.rowCount) throw new LedgerError(404, "transaction_not_found");
        if (orig.rows[0].kind === "reversal") throw new LedgerError(409, "cannot_reverse_a_reversal");
        const entries = await c.query(`SELECT account_id, amount_minor FROM ledger_entries WHERE transaction_id=$1`, [transactionId]);
        // Deterministic key: reversing the same transaction twice (retry, double click, duplicate event) is the same request.
        return post(c, org, "reversal", `reversal:${transactionId}`, sha({ t: "reversal", transactionId }),
          entries.rows.map((e: any) => ({ accountId: e.account_id, amountMinor: -Number(e.amount_minor) })),
          { reversesId: transactionId, memo: reason.slice(0, 500) });
      })
    );
  } catch (err: any) {
    if (err?.code === "23505" && /reverses_id/.test(err.constraint || err.detail || "")) {
      const existing = await query(`SELECT id FROM ledger_transactions WHERE reverses_id=$1 AND organisation_id=$2`, [transactionId, org]);
      return { id: existing.rows[0].id as string, replayed: true };
    }
    return mapPgError(err);
  }
}

// ------------------------------------------------------------------------------------------------ webhooks
export function signPayload(secret: string, timestamp: number, rawBody: string): string {
  return createHmac("sha256", secret).update(`${timestamp}.${rawBody}`).digest("hex");
}

/** Header format: `t=<unix seconds>,v1=<hex hmac>`. Rejects stale timestamps (replay) and uses a constant-time compare. */
export function verifySignature(secret: string, header: string | undefined, rawBody: string, now = Date.now(), toleranceS = 300): boolean {
  if (!header || !secret) return false;
  const parts = Object.fromEntries(header.split(",").map((p) => p.split("=") as [string, string]));
  const t = Number(parts.t);
  if (!Number.isFinite(t) || Math.abs(now / 1000 - t) > toleranceS || !/^[0-9a-f]{64}$/.test(parts.v1 ?? "")) return false;
  const expected = Buffer.from(signPayload(secret, t, rawBody), "hex");
  return timingSafeEqual(expected, Buffer.from(parts.v1, "hex"));
}

export type PaymentEvent =
  | { id: string; type: "payment.succeeded"; payment_id: string; account_id: string; amount_minor: number; settlement_account_id: string }
  | { id: string; type: "settlement.failed"; payment_id: string };

const PROVIDER = "payments";

/** Applies a provider event EXACTLY ONCE. The dedupe row and the money movement share one DB transaction, so either both
 *  happen or neither does: a crash can neither lose the event (provider retries) nor double-apply it. */
export async function handlePaymentEvent(ev: PaymentEvent, rawBodyHash: string): Promise<{ duplicate: boolean; transactionId?: string; status: string }> {
  try {
    return await retrying(() =>
      withTx(async (c) => {
        const seen = await c.query(
          `INSERT INTO payment_events (provider, event_id, type, payload_sha256, status) VALUES ($1,$2,$3,$4,'processed')
           ON CONFLICT (provider, event_id) DO NOTHING RETURNING event_id`,
          [PROVIDER, ev.id, ev.type, rawBodyHash]
        );
        if (!seen.rowCount) {
          const prior = await c.query(`SELECT payload_sha256, status, transaction_id FROM payment_events WHERE provider=$1 AND event_id=$2`, [PROVIDER, ev.id]);
          if (prior.rows[0].payload_sha256 !== rawBodyHash) throw new LedgerError(409, "event_id_reused_with_different_payload");
          return { duplicate: true, transactionId: prior.rows[0].transaction_id ?? undefined, status: prior.rows[0].status };
        }
        let txId: string; let org: string; let replayed = false;
        if (ev.type === "payment.succeeded") {
          const acct = await c.query(`SELECT organisation_id FROM ledger_accounts WHERE id=$1`, [ev.account_id]);
          if (!acct.rowCount) throw new LedgerError(422, "unknown_account");
          org = acct.rows[0].organisation_id;
          const amount = checkAmount(ev.amount_minor);
          const accts = await loadAccounts(c, org, [ev.account_id, ev.settlement_account_id]);
          if (accts[0].currency !== accts[1].currency) throw new LedgerError(400, "currency_mismatch");
          // Identity of a deposit is the PAYMENT, not the delivery: the hash must not include the event id, otherwise a
          // re-send under a new event id looks like "same key, different request" instead of a harmless duplicate.
          const posted = await post(c, org, "deposit", `payment:${ev.payment_id}`,
            sha({ t: "deposit", payment_id: ev.payment_id, account_id: ev.account_id, settlement_account_id: ev.settlement_account_id, amount_minor: amount }), [
            { accountId: ev.settlement_account_id, amountMinor: -amount },
            { accountId: ev.account_id, amountMinor: amount },
          ], { externalRef: ev.payment_id });
          txId = posted.id;
          replayed = posted.replayed;
        } else {
          const dep = await c.query(`SELECT id, organisation_id FROM ledger_transactions WHERE kind='deposit' AND external_ref=$1`, [ev.payment_id]);
          // Out-of-order delivery (failure before the payment): refuse WITHOUT recording the event so the provider retries later.
          if (!dep.rowCount) throw new LedgerError(409, "unknown_payment_retry_later");
          org = dep.rows[0].organisation_id;
          const entries = await c.query(`SELECT account_id, amount_minor FROM ledger_entries WHERE transaction_id=$1`, [dep.rows[0].id]);
          const posted = await post(c, org, "reversal", `reversal:${dep.rows[0].id}`, sha({ t: "reversal", transactionId: dep.rows[0].id }),
            entries.rows.map((e: any) => ({ accountId: e.account_id, amountMinor: -Number(e.amount_minor) })),
            { reversesId: dep.rows[0].id, memo: `settlement failed for ${ev.payment_id}` });
          txId = posted.id;
          replayed = posted.replayed;
        }
        await c.query(`UPDATE payment_events SET organisation_id=$3, transaction_id=$4 WHERE provider=$1 AND event_id=$2`, [PROVIDER, ev.id, org, txId]);
        return { duplicate: replayed, transactionId: txId, status: "processed" };
      })
    );
  } catch (err: any) {
    // The same payment delivered under a NEW event id (provider quirk) hits the deterministic transaction key: not a double credit.
    if (err?.code === "23505" && /reverses_id/.test(err.constraint || "")) return { duplicate: true, status: "processed" };
    return mapPgError(err);
  }
}

// ------------------------------------------------------------------------------------------------ audit
export type AuditResult = { ok: boolean; violations: string[]; accounts: number; transactions: number };

/** Re-derives everything from the immutable entries and compares with the cached balances. Safe to run any time. */
export async function auditLedger(org: string): Promise<AuditResult> {
  const v: string[] = [];
  const unbalanced = await query(
    `SELECT transaction_id, sum(amount_minor)::text AS s FROM ledger_entries WHERE organisation_id=$1 GROUP BY transaction_id HAVING sum(amount_minor) <> 0`, [org]);
  unbalanced.rows.forEach((r) => v.push(`transaction ${r.transaction_id} sums to ${r.s}`));
  const drift = await query(
    `SELECT a.id, a.balance_minor::text AS cached, COALESCE(sum(e.amount_minor),0)::text AS derived
       FROM ledger_accounts a LEFT JOIN ledger_entries e ON e.account_id=a.id
      WHERE a.organisation_id=$1 GROUP BY a.id HAVING a.balance_minor <> COALESCE(sum(e.amount_minor),0)`, [org]);
  drift.rows.forEach((r) => v.push(`account ${r.id} cached ${r.cached} != derived ${r.derived}`));
  const total = await query(`SELECT COALESCE(sum(amount_minor),0)::text AS s FROM ledger_entries WHERE organisation_id=$1`, [org]);
  if (total.rows[0].s !== "0") v.push(`ledger total is ${total.rows[0].s}, expected 0`);
  const overdrawn = await query(`SELECT id, balance_minor::text AS b FROM ledger_accounts WHERE organisation_id=$1 AND kind='customer' AND balance_minor < 0`, [org]);
  overdrawn.rows.forEach((r) => v.push(`account ${r.id} is overdrawn (${r.b}): a reversal took back money that was already spent; needs follow-up`));
  const counts = await query(`SELECT (SELECT count(*)::int FROM ledger_accounts WHERE organisation_id=$1) AS a, (SELECT count(*)::int FROM ledger_transactions WHERE organisation_id=$1) AS t`, [org]);
  return { ok: v.length === 0, violations: v, accounts: counts.rows[0].a, transactions: counts.rows[0].t };
}
