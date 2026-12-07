import { Router } from "express";
import { z } from "zod";
import { Prisma } from "@prisma/client";
import { prisma } from "../db";
import { requireAuth, requireRole } from "../middleware/auth";

const router = Router();
router.use(requireAuth);

const D = (v: Prisma.Decimal.Value) => new Prisma.Decimal(v);

// Add a labor/service line to a job card
router.post("/jobs/:id/tasks", async (req, res) => {
  const parsed = z.object({
    description: z.string().min(2),
    price: z.number().nonnegative(),
  }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });

  const job = await prisma.jobCard.findFirst({
    where: { id: req.params.id as string, garageId: req.user!.garageId },
  });
  if (!job) return res.status(404).json({ error: "Job card not found" });
  if (job.status === "DELIVERED" || job.status === "CANCELLED") {
    return res.status(409).json({ error: "Job card is closed" });
  }

  const task = await prisma.jobTask.create({
    data: { jobCardId: job.id, description: parsed.data.description, price: parsed.data.price },
  });
  res.status(201).json(task);
});

// Create (or recalculate) the invoice from labor + parts
router.post("/jobs/:id/invoice", requireRole("OWNER", "MANAGER", "RECEPTIONIST"), async (req, res) => {
  const job = await prisma.jobCard.findFirst({
    where: { id: req.params.id as string, garageId: req.user!.garageId },
    include: { tasks: true, parts: true, invoice: { include: { payments: true } } },
  });
  if (!job) return res.status(404).json({ error: "Job card not found" });
  if (job.invoice && job.invoice.payments.length > 0) {
    return res.status(409).json({ error: "Invoice already has payments and cannot be recalculated" });
  }

  const labor = job.tasks.reduce((s, t) => s.plus(t.price), D(0));
  const partsTotal = job.parts.reduce((s, p) => s.plus(D(p.unitPrice).times(p.qty)), D(0));
  const total = labor.plus(partsTotal);

  const invoice = await prisma.invoice.upsert({
    where: { jobCardId: job.id },
    update: { total },
    create: { jobCardId: job.id, total },
  });
  res.status(201).json({
    ...invoice,
    labor: labor.toFixed(2),
    partsTotal: partsTotal.toFixed(2),
  });
});

// View an invoice with lines, payments and balance
router.get("/invoices/:id", async (req, res) => {
  const invoice = await prisma.invoice.findFirst({
    where: { id: req.params.id as string, jobCard: { garageId: req.user!.garageId } },
    include: {
      payments: { orderBy: { paidAt: "asc" } },
      jobCard: { include: { vehicle: true, customer: true, tasks: true, parts: { include: { part: true } } } },
    },
  });
  if (!invoice) return res.status(404).json({ error: "Invoice not found" });

  const paid = invoice.payments.reduce((s, p) => s.plus(p.amount), D(0));
  res.json({
    ...invoice,
    paid: paid.toFixed(2),
    balance: D(invoice.total).minus(paid).toFixed(2),
  });
});

// Record a payment (partial payments allowed, overpayment blocked)
router.post("/invoices/:id/payments", requireRole("OWNER", "MANAGER", "RECEPTIONIST"), async (req, res) => {
  const parsed = z.object({
    amount: z.number().positive(),
    method: z.string().min(2),
  }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });

  try {
    const result = await prisma.$transaction(async (tx) => {
      const invoice = await tx.invoice.findFirst({
        where: { id: req.params.id as string, jobCard: { garageId: req.user!.garageId } },
        include: { payments: true },
      });
      if (!invoice) throw new Error("NOT_FOUND");

      const paid = invoice.payments.reduce((s, p) => s.plus(p.amount), D(0));
      const balance = D(invoice.total).minus(paid);
      if (D(parsed.data.amount).gt(balance)) throw new Error("OVERPAY:" + balance.toFixed(2));

      const payment = await tx.payment.create({
        data: { invoiceId: invoice.id, amount: parsed.data.amount, method: parsed.data.method.toLowerCase() },
      });
      return { payment, balance: balance.minus(parsed.data.amount).toFixed(2) };
    });
    res.status(201).json(result);
  } catch (e: any) {
    if (e.message === "NOT_FOUND") return res.status(404).json({ error: "Invoice not found" });
    if (e.message?.startsWith("OVERPAY:")) {
      return res.status(409).json({ error: "Amount exceeds balance", balance: e.message.split(":")[1] });
    }
    console.error(e);
    res.status(500).json({ error: "Server error" });
  }
});

// Daily report. Example: /api/reports/daily?date=2026-12-07  (day cut at UTC+3)
router.get("/reports/daily", requireRole("OWNER", "MANAGER"), async (req, res) => {
  const garageId = req.user!.garageId;
  const q = typeof req.query.date === "string" ? req.query.date : "";
  const date = /^\d{4}-\d{2}-\d{2}$/.test(q)
    ? q
    : new Date(Date.now() + 3 * 3600 * 1000).toISOString().slice(0, 10);

  const start = new Date(`${date}T00:00:00+03:00`);
  const end = new Date(start.getTime() + 24 * 3600 * 1000);

  const invoices = await prisma.invoice.findMany({
    where: { createdAt: { gte: start, lt: end }, jobCard: { garageId } },
    include: { jobCard: { include: { parts: true } } },
  });
  const payments = await prisma.payment.findMany({
    where: { paidAt: { gte: start, lt: end }, invoice: { jobCard: { garageId } } },
  });

  const invoiced = invoices.reduce((s, i) => s.plus(i.total), D(0));
  const partsCost = invoices.reduce(
    (s, i) => i.jobCard.parts.reduce((s2, p) => s2.plus(D(p.unitCost).times(p.qty)), s),
    D(0)
  );
  const collected = payments.reduce((s, p) => s.plus(p.amount), D(0));
  const byMethod: Record<string, string> = {};
  for (const p of payments) {
    byMethod[p.method] = D(byMethod[p.method] ?? 0).plus(p.amount).toFixed(2);
  }

  res.json({
    date,
    invoices: invoices.length,
    invoiced: invoised(invoiced),
    partsCost: partsCost.toFixed(2),
    grossProfit: invoiced.minus(partsCost).toFixed(2),
    collected: collected.toFixed(2),
    collectedByMethod: byMethod,
  });
});

function invoised(v: Prisma.Decimal) {
  return v.toFixed(2);
}

export default router;
