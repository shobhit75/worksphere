import { createHash } from "crypto";
import { z } from "zod";
import { asyncRouter } from "../asyncRouter";
import { authMiddleware, requirePermission, requireWrite } from "../auth";
import { writeAudit } from "../audit";
import { AuthedRequest } from "../types";
import * as svc from "./service";

export const ledgerRouter = asyncRouter();
const WEBHOOK_SECRET = () => process.env.LEDGER_WEBHOOK_SECRET || "";
const uuid = z.string().uuid();

function fail(res: any, err: unknown) {
  if (err instanceof svc.LedgerError) return res.status(err.status).json({ error: err.code, requestId: res.getHeader("x-request-id") });
  throw err;
}

ledgerRouter.get("/accounts", authMiddleware, requirePermission("org:billing"), async (req: AuthedRequest, res) => {
  res.json(await svc.listAccounts(req.user!.organisationId!));
});

ledgerRouter.post("/accounts", authMiddleware, requirePermission("org:billing"), requireWrite, async (req: AuthedRequest, res) => {
  const b = z.object({ name: z.string().trim().min(1).max(120), kind: z.enum(["customer", "settlement"]).default("customer"), currency: z.string().length(3).default("USD") }).strict().parse(req.body);
  try { res.status(201).json(await svc.createAccount(req.user!.organisationId!, b.name, b.kind, b.currency)); } catch (e) { fail(res, e); }
});

ledgerRouter.post("/transfers", authMiddleware, requirePermission("org:billing"), requireWrite, async (req: AuthedRequest, res) => {
  const key = req.get("idempotency-key");
  if (!key || key.length < 8 || key.length > 200) return res.status(400).json({ error: "idempotency_key_required" });
  const b = z.object({ fromAccountId: uuid, toAccountId: uuid, amountMinor: z.number().int(), memo: z.string().max(500).optional() }).strict().parse(req.body);
  try {
    const r = await svc.transfer(req.user!.organisationId!, b, key);
    if (!r.replayed) await writeAudit(null, { organisationId: req.user!.organisationId, actorId: req.user!.id, action: "ledger.transfer", resourceType: "ledger_transaction", resourceId: r.id, metadata: { amountMinor: b.amountMinor } });
    res.status(r.replayed ? 200 : 201).json({ transactionId: r.id, replayed: r.replayed });
  } catch (e) { fail(res, e); }
});

ledgerRouter.post("/transactions/:id/reverse", authMiddleware, requirePermission("org:billing"), requireWrite, async (req: AuthedRequest, res) => {
  const reason = z.object({ reason: z.string().max(500).optional() }).strict().parse(req.body ?? {}).reason;
  try {
    const id = uuid.parse(req.params.id);
    const r = await svc.reverse(req.user!.organisationId!, id, reason);
    if (!r.replayed) await writeAudit(null, { organisationId: req.user!.organisationId, actorId: req.user!.id, action: "ledger.reverse", resourceType: "ledger_transaction", resourceId: id });
    res.status(r.replayed ? 200 : 201).json({ transactionId: r.id, replayed: r.replayed });
  } catch (e) { fail(res, e); }
});

ledgerRouter.get("/audit", authMiddleware, requirePermission("org:billing"), async (req: AuthedRequest, res) => {
  res.json(await svc.auditLedger(req.user!.organisationId!));
});

// Provider webhook: authenticated by HMAC signature (not by user session). Returns 200 for duplicates so the provider stops retrying.
ledgerRouter.post("/webhooks/payments", async (req: any, res) => {
  const raw: string = req.rawBody?.toString("utf8") ?? "";
  if (!svc.verifySignature(WEBHOOK_SECRET(), req.get("x-signature"), raw)) {
    await writeAudit(null, { action: "ledger.webhook_rejected", resourceType: "payment_event", metadata: { reason: "bad_signature" }, ip: req.ip });
    return res.status(401).json({ error: "invalid_signature" });
  }
  const ev = z.discriminatedUnion("type", [
    z.object({ id: z.string().min(1).max(200), type: z.literal("payment.succeeded"), payment_id: z.string().min(1).max(200), account_id: uuid, settlement_account_id: uuid, amount_minor: z.number().int() }).strict(),
    z.object({ id: z.string().min(1).max(200), type: z.literal("settlement.failed"), payment_id: z.string().min(1).max(200) }).strict(),
  ]).parse(req.body);
  try {
    const r = await svc.handlePaymentEvent(ev, createHash("sha256").update(raw).digest("hex"));
    res.status(200).json({ received: true, duplicate: r.duplicate, transactionId: r.transactionId });
  } catch (e) { fail(res, e); }
});
