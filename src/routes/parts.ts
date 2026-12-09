import { Router } from "express";
import { z } from "zod";
import { Prisma } from "@prisma/client";
import { prisma } from "../db";
import { requireAuth, requireRole } from "../middleware/auth";
import { STORE, can } from "../rbac";
import { putStock, resolveWarehouse } from "../services/inventory";

const router = Router();
router.use(requireAuth);
const store = requireRole(...STORE);
const D = (v: Prisma.Decimal.Value) => new Prisma.Decimal(v);

// Everyone sees the catalog and totals; cost prices and per-warehouse levels go to stock staff only
router.get("/", async (req, res) => {
  const parts = await prisma.part.findMany({
    where: { garageId: req.user!.garageId },
    orderBy: { name: "asc" },
    include: { levels: { include: { warehouse: { select: { id: true, name: true } } } } },
  });
  if (can(STORE, req.user!.role)) return res.json(parts);
  res.json(parts.map(({ costPrice, levels, ...p }) => p));
});

router.get("/low-stock", store, async (req, res) => {
  const parts = await prisma.$queryRaw`
    SELECT * FROM "Part" WHERE "garageId" = ${req.user!.garageId} AND quantity <= "lowStockAt" ORDER BY quantity ASC`;
  res.json(parts);
});

// Part requests waiting for the storekeeper, with stock per warehouse
router.get("/requests", store, async (req, res) => {
  const lines = await prisma.jobPart.findMany({
    where: { status: "REQUESTED", jobCard: { garageId: req.user!.garageId } },
    include: {
      part: {
        select: {
          id: true, name: true, quantity: true, unit: true, binLocation: true,
          levels: { select: { warehouseId: true, quantity: true, bin: true, warehouse: { select: { name: true, active: true } } } },
        },
      },
      jobCard: { select: { id: true, number: true, vehicle: { select: { plate: true } }, mechanic: { select: { name: true } } } },
    },
    orderBy: { id: "asc" },
  });
  res.json(lines);
});

router.post("/", store, async (req, res) => {
  const parsed = z.object({
    name: z.string().min(2),
    sku: z.string().optional(),
    category: z.string().optional(),
    compatibleWith: z.string().optional(),
    binLocation: z.string().optional(),
    unit: z.string().default("pcs"),
    costPrice: z.number().nonnegative(),
    sellPrice: z.number().nonnegative(),
    quantity: z.number().int().nonnegative().default(0),
    lowStockAt: z.number().int().nonnegative().default(5),
    warehouseId: z.string().optional(),
  }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });

  const { quantity, warehouseId, ...rest } = parsed.data;
  const { garageId, userId } = req.user!;
  try {
    const part = await prisma.$transaction(async (tx) => {
      const wh = await resolveWarehouse(tx, garageId, warehouseId);
      const p = await tx.part.create({ data: { ...rest, quantity: 0, garageId } });
      if (quantity > 0) {
        await putStock(tx, { partId: p.id, warehouseId: wh.id, qty: quantity });
        await tx.stockMovement.create({ data: { partId: p.id, type: "PURCHASE", qty: quantity, userId, warehouseId: wh.id, note: "Opening stock" } });
      }
      return tx.part.findUnique({ where: { id: p.id } });
    });
    res.status(201).json(part);
  } catch (e: any) {
    if (e?.message === "WAREHOUSE_NOT_FOUND") return res.status(404).json({ error: "Warehouse not found" });
    res.status(409).json({ error: "SKU already exists" });
  }
});

router.patch("/:id", store, async (req, res) => {
  const parsed = z.object({
    name: z.string().min(2).optional(),
    sku: z.string().nullable().optional(),
    category: z.string().nullable().optional(),
    compatibleWith: z.string().nullable().optional(),
    binLocation: z.string().nullable().optional(),
    unit: z.string().optional(),
    costPrice: z.number().nonnegative().optional(),
    sellPrice: z.number().nonnegative().optional(),
    lowStockAt: z.number().int().nonnegative().optional(),
  }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });

  const id = req.params.id as string;
  try {
    const r = await prisma.part.updateMany({ where: { id, garageId: req.user!.garageId }, data: parsed.data });
    if (r.count === 0) return res.status(404).json({ error: "Part not found" });
    res.json(await prisma.part.findUnique({ where: { id } }));
  } catch {
    res.status(409).json({ error: "SKU already exists" });
  }
});

// Supplier restock into a warehouse. A new unit cost is blended into a weighted average.
router.post("/:id/restock", store, async (req, res) => {
  const parsed = z.object({
    qty: z.number().int().positive(),
    warehouseId: z.string().optional(),
    bin: z.string().optional(),
    supplier: z.string().optional(),
    note: z.string().optional(),
    costPrice: z.number().nonnegative().optional(),
  }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Invalid input" });

  const { garageId, userId } = req.user!;
  const id = req.params.id as string;
  const { qty, costPrice } = parsed.data;
  const note = [parsed.data.supplier ? `Supplier: ${parsed.data.supplier}` : null, parsed.data.note].filter(Boolean).join(" - ") || "Restock";

  try {
    const result = await prisma.$transaction(async (tx) => {
      const part = await tx.part.findFirst({ where: { id, garageId } });
      if (!part) return null;
      const wh = await resolveWarehouse(tx, garageId, parsed.data.warehouseId);

      if (costPrice !== undefined) {
        const oldQty = Math.max(part.quantity, 0);
        const blended = D(part.costPrice).times(oldQty).plus(D(costPrice).times(qty)).div(oldQty + qty).toDecimalPlaces(2);
        await tx.part.update({ where: { id }, data: { costPrice: blended } });
      }
      await putStock(tx, { partId: id, warehouseId: wh.id, qty, bin: parsed.data.bin });
      await tx.stockMovement.create({ data: { partId: id, type: "PURCHASE", qty, userId, warehouseId: wh.id, note } });
      return tx.part.findUnique({ where: { id } });
    });
    if (!result) return res.status(404).json({ error: "Part not found" });
    res.json(result);
  } catch (e: any) {
    if (e?.message === "WAREHOUSE_NOT_FOUND") return res.status(404).json({ error: "Warehouse not found" });
    console.error(e);
    res.status(500).json({ error: "Server error" });
  }
});

export default router;