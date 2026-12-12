# Ledger capstone: concurrent transfers, duplicate webhooks, failed settlement, reversal

WorkSphere had no money-movement code (the only billing code was a stub that logged a webhook body), so this adds a **small, self-contained double-entry ledger** to demonstrate the capstone requirements. It is deliberately minimal and **not connected to a real payment provider**; treat it as a reference implementation of the invariants, not a payments product.

Code: `apps/api/migrations/005_ledger.sql`, `apps/api/src/ledger/{service,routes}.ts`. Tests: `apps/api/src/ledger/ledger.test.ts` (21, real Postgres).

## Invariants and where they are enforced
| Invariant | Enforced by |
|---|---|
| Every transaction nets to zero, single currency | deferred constraint trigger, checked at COMMIT (no partial write can become visible) |
| Entries and transactions are never edited or deleted | triggers on UPDATE/DELETE/TRUNCATE; corrections are new *reversal* transactions |
| Balance always equals the sum of entries | trigger maintains the balance in the same statement; `GET /v1/ledger/audit` re-derives it from entries |
| A customer account cannot be overdrawn (except by a reversal) | the same trigger; the account row lock also serialises concurrent spenders |
| A client request is applied once | `Idempotency-Key` → UNIQUE(org, key) + request hash (same key, different body → `409`) |
| A provider event is applied once | `payment_events` PK(provider, event_id) inserted in the **same transaction** as the postings |
| The same payment is credited once even under a *new* event id | deposit key is `payment:<payment_id>` (the payment, not the delivery) |
| A transaction is reversed at most once | UNIQUE(reverses_id); deterministic key `reversal:<tx id>` |
| Tenants are separate | every FK includes `organisation_id`; other tenants' accounts/transactions return `404` |

Concurrency: lines are posted in account-id order so opposing transfers (A→B, B→A) take locks in the same order (no deadlock); serialisation/deadlock errors are retried (bounded).

## API (`/v1/ledger`, owner role `org:billing`)
`POST /accounts` · `GET /accounts` · `POST /transfers` (header `Idempotency-Key`) · `POST /transactions/:id/reverse` · `GET /audit` · `POST /webhooks/payments` (HMAC `x-signature: t=<unix>,v1=<hmac_sha256(t.rawBody)>`, 5-minute tolerance, secret `LEDGER_WEBHOOK_SECRET`). Events: `payment.succeeded {payment_id, account_id, settlement_account_id, amount_minor}` credits the customer from the settlement account; `settlement.failed {payment_id}` reverses that deposit. Duplicates return `200 {duplicate:true}` so the provider stops retrying.

## Behaviour choices (read these)
- **Reversal after spending:** if a failed settlement arrives after the customer spent the money, the reversal is still recorded (the books must match reality). The account goes negative, the ledger stays balanced, `GET /audit` reports the overdraft explicitly, and the account cannot spend until it's cured. Alternatives (hold funds, block spending until settled) are a product decision.
- **Out-of-order events:** `settlement.failed` before its payment is refused with `409 unknown_payment_retry_later` and **not recorded**, so the provider's retry of the same event succeeds once the payment is in.
- **Unknown account / bad payload:** refused (`422`/`400`) without posting anything.

## Evidence (all in `ledger.test.ts`)
- 20 parallel debits of 100 against 1000 → exactly 10 succeed, balance 0.
- 60 opposing concurrent transfers → all succeed, money conserved, no deadlock.
- 12 concurrent retries with one key → one transaction; different body with the same key → 409.
- Same event ×10 concurrently → one credit; same payment under a new event id → no second credit; event id reused with a different payload → 409.
- Failed settlement reported 6× concurrently under different event ids → exactly one reversal.
- Crash between the two entries (injected) → nothing persisted; the same key succeeds on retry. Crash mid-webhook → event unrecorded, provider retry applies once.
- Raw SQL that bypasses the service: unbalanced insert refused at commit, overdraft refused, UPDATE/DELETE/TRUNCATE refused.
- Bad/missing/stale/tampered signatures → 401, nothing changes.

## Reproduce → root-cause → fix → regression (the one defect found)
**Reproduce:** the first run of the webhook tests failed `does not credit twice when the provider re-sends the same payment under a NEW event id` with `409` instead of a clean duplicate (the other 20 cases passed).
**Root cause:** the deposit's request hash was computed over the whole event, including the *event id*. A re-send of the same payment under a new event id therefore reached the deterministic `payment:<id>` key with a different hash and was treated as "same key, different request" rather than "same payment again". (It could not double-credit, because the key is unique, but it returned an error, so a provider retrying would loop and an operator would see a false conflict.)
**Fix:** hash only the payment's identity (`payment_id`, accounts, amount), and report `duplicate:true` when the posting was replayed.
**Regression test:** that same test, kept. **Recurrence prevention:** identity of a business operation ≠ identity of a delivery. The comment in `service.ts` states it, and the tests cover the three keys separately: client idempotency key, provider event id, payment id.

## Controlled-failure drill (for an evaluator)
`faults.afterFirstEntry` (in `service.ts`) throws between the first and second entry of any posting. Set it in a test (see `atomicity` cases) or a REPL, post a transfer or webhook, and observe: HTTP 500, **zero** rows in `ledger_transactions`/`ledger_entries`/`payment_events`, balances unchanged, and a retry succeeds exactly once. `GET /v1/ledger/audit` must remain `ok` apart from any intentional overdraft.

## Limitations
Single currency per transaction, no FX; no fees or holds; no per-account locking beyond row locks; amounts are integers in minor units up to 10^12; the webhook secret is one shared secret (rotate by redeploying; there is no dual-secret window yet); no UI.
