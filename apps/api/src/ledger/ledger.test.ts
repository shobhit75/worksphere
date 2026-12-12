import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import request from "supertest";
import { randomUUID } from "crypto";
import { createApp } from "../app";
import { migrate } from "../migrate";
import { seed } from "../seed";
import { pool, query } from "../db";
import { connection } from "../queue";
import * as svc from "./service";

const hasDb = !!process.env.DATABASE_URL && process.env.RUN_DB_TESTS === "true";
process.env.LEDGER_WEBHOOK_SECRET = "test-ledger-webhook-secret";
const SECRET = process.env.LEDGER_WEBHOOK_SECRET;

describe.skipIf(!hasDb)("ledger (double entry, idempotency, webhooks, reversal)", () => {
  const app = createApp();
  const tok: Record<string, string> = {};
  let org = "", otherOrg = "";
  const as = (k: string) => ({ Authorization: `Bearer ${tok[k]}` });
  const key = () => `key-${randomUUID()}`;

  async function login(k: string, email: string) {
    tok[k] = (await request(app).post("/v1/auth/login").send({ email, password: "Password123!" })).body.accessToken;
  }
  async function mkAccount(k: string, name: string, kind: "customer" | "settlement" = "customer") {
    const r = await request(app).post("/v1/ledger/accounts").set(as(k)).send({ name: `${name}-${randomUUID().slice(0, 8)}`, kind });
    expect(r.status).toBe(201);
    return r.body.id as string;
  }
  const balance = async (id: string) => Number((await query(`SELECT balance_minor FROM ledger_accounts WHERE id=$1`, [id])).rows[0].balance_minor);
  const fund = async (settlement: string, account: string, amount: number) =>
    svc.handlePaymentEvent({ id: `evt-${randomUUID()}`, type: "payment.succeeded", payment_id: `pay-${randomUUID()}`, account_id: account, settlement_account_id: settlement, amount_minor: amount }, randomUUID());
  const transfer = (from: string, to: string, amount: number, k = key(), who = "owner") =>
    request(app).post("/v1/ledger/transfers").set(as(who)).set("Idempotency-Key", k).send({ fromAccountId: from, toAccountId: to, amountMinor: amount });
  const sign = (body: object, t = Math.floor(Date.now() / 1000), secret = SECRET) => {
    const raw = JSON.stringify(body);
    return { raw, header: `t=${t},v1=${svc.signPayload(secret, t, raw)}` };
  };
  const webhook = (body: object, opts: { t?: number; secret?: string; header?: string; raw?: string } = {}) => {
    const s = sign(body, opts.t, opts.secret);
    return request(app).post("/v1/ledger/webhooks/payments").set("content-type", "application/json").set("x-signature", opts.header ?? s.header).send(opts.raw ?? s.raw);
  };
  const audit = async () => (await request(app).get("/v1/ledger/audit").set(as("owner"))).body;
  // The books must always balance and match cached balances. Overdrafts are a separate, deliberately reported condition
  // (some tests create them on purpose, and the shared test organisation keeps them between runs).
  const bookErrors = async () => ((await audit()).violations as string[]).filter((v) => !v.includes("overdrawn"));

  beforeAll(async () => {
    await migrate();
    await seed();
    await login("owner", "owner@acme.local");
    await login("member", "member@acme.local");
    await login("auditor", "auditor@acme.local");
    await login("other", "owner@other.local");
    org = (await query(`SELECT organisation_id FROM memberships m JOIN users u ON u.id=m.user_id WHERE u.email='owner@acme.local'`)).rows[0].organisation_id;
    otherOrg = (await query(`SELECT organisation_id FROM memberships m JOIN users u ON u.id=m.user_id WHERE u.email='owner@other.local'`)).rows[0].organisation_id;
  });
  afterAll(async () => { svc.faults.afterFirstEntry = undefined; await pool.end(); await connection.quit(); });
  beforeEach(() => { svc.faults.afterFirstEntry = undefined; });

  describe("access control and validation", () => {
    it("only the billing role (organisation owner) can use the ledger", async () => {
      for (const who of ["member", "auditor"]) {
        expect((await request(app).get("/v1/ledger/accounts").set(as(who))).status).toBe(403);
        expect((await request(app).post("/v1/ledger/accounts").set(as(who)).send({ name: "x" })).status).toBe(403);
      }
      expect((await request(app).get("/v1/ledger/accounts")).status).toBe(401);
    });
    it("requires an idempotency key, positive integer amounts and distinct accounts", async () => {
      const a = await mkAccount("owner", "a"), b = await mkAccount("owner", "b");
      expect((await request(app).post("/v1/ledger/transfers").set(as("owner")).send({ fromAccountId: a, toAccountId: b, amountMinor: 5 })).body.error).toBe("idempotency_key_required");
      for (const bad of [0, -5, 1.5, 1e13, "10"]) expect((await transfer(a, b, bad as any)).status).toBe(400);
      expect((await transfer(a, a, 5)).body.error).toBe("same_account");
    });
    it("tenants cannot see or use each other's accounts or transactions", async () => {
      const mine = await mkAccount("owner", "mine"), settle = await mkAccount("owner", "settle", "settlement");
      await fund(settle, mine, 1000);
      const theirs = await mkAccount("other", "theirs");
      expect((await transfer(mine, theirs, 10, key(), "owner")).status).toBe(404);
      expect((await transfer(mine, theirs, 10, key(), "other")).status).toBe(404);
      const tx = (await query(`SELECT id FROM ledger_transactions WHERE organisation_id=$1 LIMIT 1`, [org])).rows[0].id;
      expect((await request(app).post(`/v1/ledger/transactions/${tx}/reverse`).set(as("other")).send({})).status).toBe(404);
      expect((await request(app).get("/v1/ledger/accounts").set(as("other"))).body.map((x: any) => x.id)).not.toContain(mine);
    });
  });

  describe("concurrent transfers", () => {
    it("never overspends: 20 parallel debits of 100 against a balance of 1000 succeed exactly 10 times", async () => {
      const src = await mkAccount("owner", "src"), dst = await mkAccount("owner", "dst"), settle = await mkAccount("owner", "settle", "settlement");
      await fund(settle, src, 1000);
      const results = await Promise.all(Array.from({ length: 20 }, () => transfer(src, dst, 100)));
      expect(results.filter((r) => r.status === 201)).toHaveLength(10);
      expect(results.filter((r) => r.status === 409).every((r) => r.body.error === "insufficient_funds")).toBe(true);
      expect(await balance(src)).toBe(0);
      expect(await balance(dst)).toBe(1000);
      expect(await bookErrors()).toEqual([]);
    });

    it("opposing transfers (A->B and B->A at once) do not deadlock and conserve money", async () => {
      const a = await mkAccount("owner", "a"), b = await mkAccount("owner", "b"), settle = await mkAccount("owner", "settle", "settlement");
      await fund(settle, a, 10_000); await fund(settle, b, 10_000);
      const calls = Array.from({ length: 60 }, (_, i) => (i % 2 ? transfer(a, b, 7) : transfer(b, a, 11)));
      const results = await Promise.all(calls);
      expect(results.every((r) => r.status === 201)).toBe(true);
      expect((await balance(a)) + (await balance(b))).toBe(20_000);
      expect(await bookErrors()).toEqual([]);
    });

    it("a retried request with the same idempotency key moves money once", async () => {
      const a = await mkAccount("owner", "a"), b = await mkAccount("owner", "b"), settle = await mkAccount("owner", "settle", "settlement");
      await fund(settle, a, 500);
      const k = key();
      const results = await Promise.all(Array.from({ length: 12 }, () => transfer(a, b, 100, k)));
      expect(results.every((r) => r.status === 200 || r.status === 201)).toBe(true);
      expect(new Set(results.map((r) => r.body.transactionId)).size).toBe(1);
      expect(results.filter((r) => r.body.replayed === false)).toHaveLength(1);
      expect(await balance(a)).toBe(400);
      expect(await balance(b)).toBe(100);
    });

    it("reusing a key for a DIFFERENT request is rejected, not silently ignored", async () => {
      const a = await mkAccount("owner", "a"), b = await mkAccount("owner", "b"), settle = await mkAccount("owner", "settle", "settlement");
      await fund(settle, a, 500);
      const k = key();
      expect((await transfer(a, b, 100, k)).status).toBe(201);
      const r = await transfer(a, b, 250, k);
      expect(r.status).toBe(409);
      expect(r.body.error).toBe("idempotency_key_reused_with_different_request");
      expect(await balance(b)).toBe(100);
    });
  });

  describe("payment webhooks", () => {
    let customer = "", settle = "";
    beforeEach(async () => { customer = await mkAccount("owner", "cust"); settle = await mkAccount("owner", "settle", "settlement"); });
    const paid = (id: string, paymentId: string, amount = 2500) => ({ id, type: "payment.succeeded", payment_id: paymentId, account_id: customer, settlement_account_id: settle, amount_minor: amount });

    it("credits once when the same event is delivered many times, even concurrently", async () => {
      const ev = paid(`evt-${randomUUID()}`, `pay-${randomUUID()}`);
      const results = await Promise.all(Array.from({ length: 10 }, () => webhook(ev)));
      expect(results.every((r) => r.status === 200)).toBe(true);
      expect(results.filter((r) => r.body.duplicate === false)).toHaveLength(1);
      expect(await balance(customer)).toBe(2500);
      expect((await webhook(ev)).body.duplicate).toBe(true); // and sequentially later
      expect(await balance(customer)).toBe(2500);
      expect(await bookErrors()).toEqual([]);
    });

    it("does not credit twice when the provider re-sends the same payment under a NEW event id", async () => {
      const pay = `pay-${randomUUID()}`;
      expect((await webhook(paid(`evt-${randomUUID()}`, pay))).status).toBe(200);
      const again = await webhook(paid(`evt-${randomUUID()}`, pay));
      expect(again.status).toBe(200);
      expect(again.body.duplicate).toBe(true);
      expect(await balance(customer)).toBe(2500);
    });

    it("rejects an event id reused with a different payload", async () => {
      const id = `evt-${randomUUID()}`;
      await webhook(paid(id, `pay-${randomUUID()}`, 100));
      const r = await webhook(paid(id, `pay-${randomUUID()}`, 999));
      expect(r.status).toBe(409);
      expect(await balance(customer)).toBe(100);
    });

    it("authenticates the provider: bad, missing, stale or tampered signatures are refused and change nothing", async () => {
      const ev = paid(`evt-${randomUUID()}`, `pay-${randomUUID()}`);
      expect((await webhook(ev, { secret: "wrong-secret" })).status).toBe(401);
      expect((await webhook(ev, { header: "" })).status).toBe(401);
      expect((await webhook(ev, { t: Math.floor(Date.now() / 1000) - 3600 })).status).toBe(401);
      const s = sign(ev);
      expect((await webhook(ev, { header: s.header, raw: JSON.stringify({ ...ev, amount_minor: 99999 }) })).status).toBe(401);
      expect(await balance(customer)).toBe(0);
      expect((await query(`SELECT 1 FROM payment_events WHERE event_id=$1`, [ev.id])).rowCount).toBe(0);
    });

    it("rejects unknown event types and unknown accounts without recording a deposit", async () => {
      expect((await webhook({ id: "e1", type: "payment.refunded", payment_id: "p" })).status).toBe(400);
      const r = await webhook({ ...paid(`evt-${randomUUID()}`, `pay-${randomUUID()}`), account_id: randomUUID() });
      expect(r.status).toBe(422);
    });
  });

  describe("failed settlement and reversal", () => {
    let customer = "", settle = "", other = "";
    beforeEach(async () => { customer = await mkAccount("owner", "cust"); settle = await mkAccount("owner", "settle", "settlement"); other = await mkAccount("owner", "other"); });
    const pay = async (paymentId: string, amount = 5000) => {
      const r = await webhook({ id: `evt-${randomUUID()}`, type: "payment.succeeded", payment_id: paymentId, account_id: customer, settlement_account_id: settle, amount_minor: amount });
      expect(r.status).toBe(200);
      return r.body.transactionId as string;
    };
    const fail = (paymentId: string, id = `evt-${randomUUID()}`) => webhook({ id, type: "settlement.failed", payment_id: paymentId });

    it("a failed settlement reverses the deposit exactly once, however often it is reported", async () => {
      const p = `pay-${randomUUID()}`;
      await pay(p);
      expect(await balance(customer)).toBe(5000);
      const results = await Promise.all(Array.from({ length: 6 }, () => fail(p)));   // same payment, DIFFERENT event ids, concurrent
      expect(results.every((r) => r.status === 200)).toBe(true);
      expect(await balance(customer)).toBe(0);
      expect(await balance(settle)).toBe(0);
      expect((await query(`SELECT count(*)::int AS n FROM ledger_transactions WHERE kind='reversal' AND organisation_id=$1 AND memo LIKE $2`, [org, `%${p}%`])).rows[0].n).toBe(1);
      expect(await bookErrors()).toEqual([]);
    });

    it("a settlement failure that arrives BEFORE the payment is refused (and not recorded) so the provider retries it", async () => {
      const p = `pay-${randomUUID()}`, evId = `evt-${randomUUID()}`;
      const early = await fail(p, evId);
      expect(early.status).toBe(409);
      expect(early.body.error).toBe("unknown_payment_retry_later");
      expect((await query(`SELECT 1 FROM payment_events WHERE event_id=$1`, [evId])).rowCount).toBe(0);
      await pay(p);
      expect((await fail(p, evId)).status).toBe(200);          // the provider's retry of the SAME event now succeeds
      expect(await balance(customer)).toBe(0);
    });

    it("manual reversal is idempotent and cannot be reversed again", async () => {
      const a = await mkAccount("owner", "a"), b = await mkAccount("owner", "b");
      await fund(settle, a, 300);
      const tx = (await transfer(a, b, 120)).body.transactionId;
      const r1 = await request(app).post(`/v1/ledger/transactions/${tx}/reverse`).set(as("owner")).send({ reason: "customer request" });
      const r2 = await request(app).post(`/v1/ledger/transactions/${tx}/reverse`).set(as("owner")).send({});
      expect([r1.status, r2.status]).toEqual([201, 200]);
      expect(r2.body.transactionId).toBe(r1.body.transactionId);
      expect(await balance(a)).toBe(300);
      expect(await balance(b)).toBe(0);
      expect((await request(app).post(`/v1/ledger/transactions/${r1.body.transactionId}/reverse`).set(as("owner")).send({})).status).toBe(409);
    });

    it("if the customer already spent the money, the reversal is still recorded: ledger stays balanced and the overdraft is flagged, not hidden", async () => {
      const p = `pay-${randomUUID()}`;
      await pay(p, 1000);
      expect((await transfer(customer, other, 900)).status).toBe(201);
      expect((await fail(p)).status).toBe(200);
      expect(await balance(customer)).toBe(-900);
      const a = await audit();
      expect(a.violations.some((v: string) => v.includes("overdrawn"))).toBe(true);
      expect(a.violations.every((v: string) => v.includes("overdrawn"))).toBe(true);  // the ONLY finding is the overdraft: no imbalance or drift
      expect((await transfer(customer, other, 1)).body.error).toBe("insufficient_funds"); // and an overdrawn account cannot spend
    });
  });

  describe("atomicity and database-enforced invariants", () => {
    it("a crash between the two entries leaves nothing behind", async () => {
      const a = await mkAccount("owner", "a"), b = await mkAccount("owner", "b"), settle = await mkAccount("owner", "settle", "settlement");
      await fund(settle, a, 400);
      const k = key();
      svc.faults.afterFirstEntry = () => { throw new Error("simulated crash"); };
      await expect(svc.transfer(org, { fromAccountId: a, toAccountId: b, amountMinor: 100 }, k)).rejects.toThrow("simulated crash");
      svc.faults.afterFirstEntry = undefined;
      expect((await query(`SELECT 1 FROM ledger_transactions WHERE idempotency_key=$1`, [k])).rowCount).toBe(0);
      expect(await balance(a)).toBe(400);
      expect((await transfer(a, b, 100, k)).status).toBe(201);  // the same key can be retried after the crash
      expect(await balance(a)).toBe(300);
    });

    it("a crash while applying a webhook leaves the event unrecorded, so the provider's retry is applied (not lost, not doubled)", async () => {
      const customer = await mkAccount("owner", "cust"), settle = await mkAccount("owner", "settle", "settlement");
      const ev = { id: `evt-${randomUUID()}`, type: "payment.succeeded", payment_id: `pay-${randomUUID()}`, account_id: customer, settlement_account_id: settle, amount_minor: 700 };
      svc.faults.afterFirstEntry = () => { throw new Error("simulated crash"); };
      expect((await webhook(ev)).status).toBe(500);
      svc.faults.afterFirstEntry = undefined;
      expect((await query(`SELECT 1 FROM payment_events WHERE event_id=$1`, [ev.id])).rowCount).toBe(0);
      expect(await balance(customer)).toBe(0);
      expect((await webhook(ev)).body.duplicate).toBe(false);
      expect(await balance(customer)).toBe(700);
    });

    it("the database itself refuses to break the books, even for code that bypasses the service", async () => {
      const a = await mkAccount("owner", "a"), b = await mkAccount("owner", "b");
      const mkTx = async (c: any) => (await c.query(`INSERT INTO ledger_transactions (organisation_id, kind, idempotency_key, request_sha256) VALUES ($1,'transfer',$2,'x') RETURNING id`, [org, key()])).rows[0].id;
      const client = await pool.connect();
      try {
        // 1) unbalanced: the INSERT succeeds but COMMIT is refused
        await client.query("BEGIN");
        const t1 = await mkTx(client);
        await client.query(`INSERT INTO ledger_entries (transaction_id, organisation_id, account_id, amount_minor) VALUES ($1,$2,$3,50)`, [t1, org, a]);
        await expect(client.query("COMMIT")).rejects.toThrow(/unbalanced/);
        await client.query("ROLLBACK");
        // 2) overdraw an empty customer account directly: refused on the spot
        await client.query("BEGIN");
        const t2 = await mkTx(client);
        await expect(client.query(`INSERT INTO ledger_entries (transaction_id, organisation_id, account_id, amount_minor) VALUES ($1,$2,$3,-50)`, [t2, org, a])).rejects.toThrow(/insufficient_funds/);
        await client.query("ROLLBACK");
        expect(b).toBeTruthy();
      } finally { await client.query("ROLLBACK").catch(() => undefined); client.release(); }
      // append-only
      const anyEntry = (await query(`SELECT id FROM ledger_entries LIMIT 1`)).rows[0].id;
      await expect(query(`UPDATE ledger_entries SET amount_minor = 1 WHERE id=$1`, [anyEntry])).rejects.toThrow(/append-only/);
      await expect(query(`DELETE FROM ledger_entries WHERE id=$1`, [anyEntry])).rejects.toThrow(/append-only/);
      await expect(query(`UPDATE ledger_transactions SET memo='x' WHERE organisation_id=$1`, [org])).rejects.toThrow(/append-only/);
      await expect(query(`TRUNCATE ledger_entries`)).rejects.toThrow(/append-only/);
    });

    it("mixed currencies cannot be posted", async () => {
      const usd = await mkAccount("owner", "usd");
      const eur = (await request(app).post("/v1/ledger/accounts").set(as("owner")).send({ name: `eur-${randomUUID().slice(0, 6)}`, currency: "EUR" })).body.id;
      expect((await transfer(usd, eur, 5)).body.error).toBe("currency_mismatch");
    });

    it("the whole-ledger audit holds after everything above", async () => {
      for (const o of [org, otherOrg]) {
        const a = await svc.auditLedger(o);
        expect(a.violations.filter((v) => !v.includes("overdrawn"))).toEqual([]);
      }
    });
  });
});
