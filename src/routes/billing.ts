import { Router } from "express";
import { z } from "zod";
import { Prisma } from "@prisma/client";
import { prisma } from "../db";
import { requireAuth, requireRole } from "../middleware/auth";
import { ADMIN, FRONT } from "../rbac";

const router = Router();
router.use(requireAuth);

const D = (v: Prisma.Decimal.Value) => new Prisma.Decimal(v);
const front = requireRole(...FRONT);

// Create or recalculate the invoice: subtotal, discount, VAT (garage rate), total
router.post("/jobs/:id/invoice", front, async (req, res) => {
  const parsed = z.object({ discount: z.number().nonnegative().optional() }).safeParse(req.body ?? {});
  if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });

  const garageId = req.user!.garageId;
  const job = await prisma.jobCard.findFirst({
    where: { id: req.params.id as string, garageId },
    include: { tasks: true, parts: true, invoice: { include: { payments: true } } },
  });
  if (!job) return res.status(404).json({ error: "Job card not found" });
  if (job.invoice && job.invoice.payments.length > 0) {
    return res.status(409).json({ error: "Invoice already has payments and cannot be recalculated" });
  }
  const waiting = job.parts.filter((p) => p.status === "REQUESTED").length;
  if (waiting > 0) {
    return res.status(409).json({ error: `${waiting} part line(s) are still waiting for storekeeper approval` });
  }

  const garage = await prisma.garage.findUnique({ where: { id: garageId } });
  const labor = job.tasks.reduce((s, t) => s.plus(t.price), D(0));
  const partsTotal = job.parts.reduce((s, p) => s.plus(D(p.unitPrice).times(p.qty)), D(0));
  const subtotal = labor.plus(partsTotal);
  const discount = D(parsed.data.discount ?? (job.invoice ? job.invoice.discount : 0));
  if (discount.gt(subtotal)) return res.status(400).json({ error: "Discount is larger than the subtotal" });

  const taxRate = D(garage!.vatRate);
  const taxable = subtotal.minus(discount);
  const taxAmount = taxable.times(taxRate).div(100).toDecimalPlaces(2);
  const total = taxable.plus(taxAmount);
  const data = { subtotal, discount, taxRate, taxAmount, total };

  const invoice = await prisma.invoice.upsert({
    where: { jobCardId: job.id },
    update: data,
    create: { jobCardId: job.id, ...data },
  });
  res.status(201).json({ ...invoice, labor: labor.toFixed(2), partsTotal: partsTotal.toFixed(2) });
});

router.get("/invoices/:id", front, async (req, res) => {
  const garageId = req.user!.garageId;
  const invoice = await prisma.invoice.findFirst({
    where: { id: req.params.id as string, jobCard: { garageId } },
    include: {
      payments: { orderBy: { paidAt: "asc" } },
      jobCard: {
        include: {
          vehicle: true,
          customer: true,
          tasks: true,
          parts: { include: { part: { select: { name: true } } } },
        },
      },
    },
  });
  if (!invoice) return res.status(404).json({ error: "Invoice not found" });

  const garage = await prisma.garage.findUnique({
    where: { id: garageId },
    select: { name: true, phone: true, address: true, tinNumber: true },
  });
  const paid = invoice.payments.reduce((s, p) => s.plus(p.amount), D(0));
  const { jobCard, ...rest } = invoice;
  const parts = jobCard.parts.map(({ unitCost, ...p }) => p);
  res.json({
    ...rest,
    garage,
    jobCard: { ...jobCard, parts },
    paid: paid.toFixed(2),
    balance: D(invoice.total).minus(paid).toFixed(2),
  });
});

router.post("/invoices/:id/payments", front, async (req, res) => {
  const parsed = z.object({
    amount: z.number().positive(),
    method: z.enum(["cash", "bank_transfer", "mobile_money"]),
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
        data: { invoiceId: invoice.id, amount: parsed.data.amount, method: parsed.data.method },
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
router.get("/reports/daily", requireRole(...ADMIN), async (req, res) => {
  const garageId = req.user!.garageId;
  const q = typeof req.query.date === "string" ? req.query.date : "";
  const date = /^\d{4}-\d{2}-\d{2}$/.test(q)
    ? q
    : new Date(Date.now() + 3 * 3600 * 1000).toISOString().slice(0, 10);

  const start = new Date(`${date}T00:00:00+03:00`);
  const end = new Date(start.getTime() + 24 * 3600 * 1000);

  const invoices = await prisma.invoice.findMany({
    where: { createdAt: { gte: start, lt: end }, jobCard: { garageId } },
    include: { jobCard: { include: { parts: { where: { status: "ISSUED" } } } } },
  });
  const payments = await prisma.payment.findMany({
    where: { paidAt: { gte: start, lt: end }, invoice: { jobCard: { garageId } } },
  });

  const invoiced = invoices.reduce((s, i) => s.plus(i.total), D(0));
  const vat = invoices.reduce((s, i) => s.plus(i.taxAmount), D(0));
  const netSales = invoices.reduce((s, i) => s.plus(i.subtotal).minus(i.discount), D(0));
  const partsCost = invoices.reduce(
    (s, i) => i.jobCard.parts.reduce((s2, p) => s2.plus(D(p.unitCost).times(p.qty)), s),
    D(0)
  );
  const collected = payments.reduce((s, p) => s.plus(p.amount), D(0));
  const byMethod: Record<string, string> = {};
  for (const p of payments) byMethod[p.method] = D(byMethod[p.method] ?? 0).plus(p.amount).toFixed(2);

  res.json({
    date,
    invoices: invoices.length,
    invoiced: invoiced.toFixed(2),
    vat: vat.toFixed(2),
    netSales: netSales.toFixed(2),
    partsCost: partsCost.toFixed(2),
    grossProfit: netSales.minus(partsCost).toFixed(2),
    collected: collected.toFixed(2),
    collectedByMethod: byMethod,
  });
});

export default router;