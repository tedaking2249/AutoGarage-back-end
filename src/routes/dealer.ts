import { Router } from "express";
import { z } from "zod";
import { Prisma } from "@prisma/client";
import { prisma } from "../db";
import { requireAuth, requireRole } from "../middleware/auth";

const router = Router();
router.use("/dealer", requireAuth, requireRole("OWNER", "MANAGER"));

const D = (v: Prisma.Decimal.Value) => new Prisma.Decimal(v);

function withProfit(v: any) {
  const expenses = v.expenses.reduce((s: Prisma.Decimal, e: any) => s.plus(e.amount), D(0));
  const cost = D(v.acquisitionCost).plus(expenses);
  const profit = v.salePrice ? D(v.salePrice).minus(cost) : null;
  return {
    ...v,
    expensesTotal: expenses.toFixed(2),
    totalCost: cost.toFixed(2),
    profit: profit ? profit.toFixed(2) : null,
  };
}

router.get("/dealer/vehicles", async (req, res) => {
  const list = await prisma.dealerVehicle.findMany({
    where: { garageId: req.user!.garageId },
    include: { expenses: { orderBy: { createdAt: "asc" } } },
    orderBy: { id: "desc" },
  });
  res.json(list.map(withProfit));
});

router.get("/dealer/summary", async (req, res) => {
  const list = (await prisma.dealerVehicle.findMany({
    where: { garageId: req.user!.garageId },
    include: { expenses: true },
  })).map(withProfit);

  const unsold = list.filter((v) => v.status !== "SOLD");
  const sold = list.filter((v) => v.status === "SOLD");
  const sum = (arr: any[], f: (v: any) => Prisma.Decimal.Value) => arr.reduce((s, v) => s.plus(f(v)), D(0));

  res.json({
    inventoryCount: unsold.length,
    inventoryInvestment: sum(unsold, (v) => v.totalCost).toFixed(2),
    soldCount: sold.length,
    revenue: sum(sold, (v) => v.salePrice).toFixed(2),
    profit: sum(sold, (v) => v.profit ?? 0).toFixed(2),
  });
});

router.post("/dealer/vehicles", async (req, res) => {
  const parsed = z.object({
    make: z.string().min(2),
    model: z.string().min(1),
    year: z.number().int().optional(),
    vin: z.string().optional(),
    plate: z.string().optional(),
    acquisitionCost: z.number().nonnegative(),
    askingPrice: z.number().nonnegative().optional(),
  }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });
  const v = await prisma.dealerVehicle.create({ data: { ...parsed.data, garageId: req.user!.garageId } });
  res.status(201).json(v);
});

router.patch("/dealer/vehicles/:id", async (req, res) => {
  const parsed = z.object({
    status: z.enum(["IN_STOCK", "RECONDITIONING", "LISTED"]).optional(),
    askingPrice: z.number().nonnegative().optional(),
    plate: z.string().optional(),
  }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });

  const v = await prisma.dealerVehicle.findFirst({ where: { id: req.params.id as string, garageId: req.user!.garageId } });
  if (!v) return res.status(404).json({ error: "Vehicle not found" });
  if (v.status === "SOLD") return res.status(409).json({ error: "Vehicle is already sold" });
  res.json(await prisma.dealerVehicle.update({ where: { id: v.id }, data: parsed.data }));
});

router.post("/dealer/vehicles/:id/expenses", async (req, res) => {
  const parsed = z.object({ description: z.string().min(2), amount: z.number().positive() }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });

  const v = await prisma.dealerVehicle.findFirst({ where: { id: req.params.id as string, garageId: req.user!.garageId } });
  if (!v) return res.status(404).json({ error: "Vehicle not found" });
  if (v.status === "SOLD") return res.status(409).json({ error: "Vehicle is already sold" });
  res.status(201).json(await prisma.dealerExpense.create({ data: { dealerVehicleId: v.id, ...parsed.data } }));
});

router.delete("/dealer/expenses/:id", async (req, res) => {
  const r = await prisma.dealerExpense.deleteMany({
    where: { id: req.params.id as string, dealerVehicle: { garageId: req.user!.garageId, status: { not: "SOLD" } } },
  });
  if (r.count === 0) return res.status(404).json({ error: "Expense not found or vehicle already sold" });
  res.json({ ok: true });
});

router.post("/dealer/vehicles/:id/sell", async (req, res) => {
  const parsed = z.object({ salePrice: z.number().positive() }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });

  const v = await prisma.dealerVehicle.findFirst({ where: { id: req.params.id as string, garageId: req.user!.garageId } });
  if (!v) return res.status(404).json({ error: "Vehicle not found" });
  if (v.status === "SOLD") return res.status(409).json({ error: "Vehicle is already sold" });

  const sold = await prisma.dealerVehicle.update({
    where: { id: v.id },
    data: { status: "SOLD", salePrice: parsed.data.salePrice, soldAt: new Date() },
    include: { expenses: true },
  });
  res.json(withProfit(sold));
});

export default router;