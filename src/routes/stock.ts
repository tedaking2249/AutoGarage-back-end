import { Router, type Response } from "express";
import { z } from "zod";
import { Prisma } from "@prisma/client";
import { prisma } from "../db";
import { requireAuth, requireRole } from "../middleware/auth";
import { ADMIN, STORE } from "../rbac";
import { damageStock, putStock, resolveWarehouse, takeStock } from "../services/inventory";

const router = Router();
router.use(requireAuth);
const D = (v: Prisma.Decimal.Value) => new Prisma.Decimal(v);

const ERRORS: Record<string, [number, string]> = {
  PART_NOT_FOUND: [404, "Part not found"],
  WAREHOUSE_NOT_FOUND: [404, "Warehouse not found"],
  INSUFFICIENT_STOCK: [409, "Not enough stock in that warehouse"],
  SAME_WAREHOUSE: [400, "Choose two different warehouses"],
};

function fail(res: Response, e: any) {
  const hit = ERRORS[e?.message];
  if (hit) return res.status(hit[0]).json({ error: hit[1] });
  console.error(e);
  return res.status(500).json({ error: "Server error" });
}

router.get("/stock/movements", requireRole(...STORE), async (req, res) => {
  const partId = typeof req.query.partId === "string" ? req.query.partId : undefined;
  const movements = await prisma.stockMovement.findMany({
    where: { part: { garageId: req.user!.garageId }, ...(partId ? { partId } : {}) },
    include: { part: { select: { name: true, unit: true } } },
    orderBy: { createdAt: "desc" },
    take: 200,
  });
  const userIds = [...new Set(movements.map((m) => m.userId).filter(Boolean))] as string[];
  const whIds = [...new Set(movements.map((m) => m.warehouseId).filter(Boolean))] as string[];
  const users = await prisma.user.findMany({ where: { id: { in: userIds } }, select: { id: true, name: true } });
  const whs = await prisma.warehouse.findMany({ where: { id: { in: whIds } }, select: { id: true, name: true } });
  const userNames = new Map(users.map((u) => [u.id, u.name]));
  const whNames = new Map(whs.map((w) => [w.id, w.name]));
  res.json(
    movements.map((m) => ({
      ...m,
      userName: m.userId ? userNames.get(m.userId) ?? null : null,
      warehouseName: m.warehouseId ? whNames.get(m.warehouseId) ?? null : null,
    }))
  );
});

// Count correction or loss in one warehouse. qty may be negative. A note is required.
router.post("/parts/:id/adjust", requireRole(...STORE), async (req, res) => {
  const parsed = z.object({
    qty: z.number().int().refine((n) => n !== 0, "Quantity cannot be 0"),
    note: z.string().min(3),
    warehouseId: z.string().optional(),
  }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });

  const { garageId, userId } = req.user!;
  const partId = req.params.id as string;
  const { qty, note } = parsed.data;

  try {
    const result = await prisma.$transaction(async (tx) => {
      const part = await tx.part.findFirst({ where: { id: partId, garageId } });
      if (!part) throw new Error("PART_NOT_FOUND");
      const wh = await resolveWarehouse(tx, garageId, parsed.data.warehouseId);
      if (qty < 0) await takeStock(tx, { garageId, partId, warehouseId: wh.id, qty: -qty });
      else await putStock(tx, { partId, warehouseId: wh.id, qty });
      await tx.stockMovement.create({ data: { partId, type: "ADJUSTMENT", qty, note, userId, warehouseId: wh.id } });
      return tx.part.findUnique({ where: { id: partId } });
    });
    res.json(result);
  } catch (e) {
    fail(res, e);
  }
});

// Mark good stock as damaged (leaves available stock, stays on record)
router.post("/parts/:id/damage", requireRole(...STORE), async (req, res) => {
  const parsed = z.object({
    qty: z.number().int().positive(),
    note: z.string().optional(),
    warehouseId: z.string().optional(),
  }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });

  const { garageId, userId } = req.user!;
  const partId = req.params.id as string;
  const { qty } = parsed.data;

  try {
    const result = await prisma.$transaction(async (tx) => {
      const part = await tx.part.findFirst({ where: { id: partId, garageId } });
      if (!part) throw new Error("PART_NOT_FOUND");
      const wh = await resolveWarehouse(tx, garageId, parsed.data.warehouseId);
      await damageStock(tx, { garageId, partId, warehouseId: wh.id, qty });
      await tx.stockMovement.create({
        data: { partId, type: "DAMAGED", qty: -qty, note: parsed.data.note ?? "Damaged", userId, warehouseId: wh.id },
      });
      return tx.part.findUnique({ where: { id: partId } });
    });
    res.json(result);
  } catch (e) {
    fail(res, e);
  }
});

router.post("/stock/transfer", requireRole(...STORE), async (req, res) => {
  const parsed = z.object({
    partId: z.string(),
    fromWarehouseId: z.string(),
    toWarehouseId: z.string(),
    qty: z.number().int().positive(),
    note: z.string().optional(),
  }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });

  const { garageId, userId } = req.user!;
  const { partId, fromWarehouseId, toWarehouseId, qty } = parsed.data;
  const note = parsed.data.note ?? "Transfer";

  try {
    if (fromWarehouseId === toWarehouseId) throw new Error("SAME_WAREHOUSE");
    await prisma.$transaction(async (tx) => {
      const part = await tx.part.findFirst({ where: { id: partId, garageId } });
      if (!part) throw new Error("PART_NOT_FOUND");
      const from = await resolveWarehouse(tx, garageId, fromWarehouseId);
      const to = await resolveWarehouse(tx, garageId, toWarehouseId);
      await takeStock(tx, { garageId, partId, warehouseId: from.id, qty });
      await putStock(tx, { partId, warehouseId: to.id, qty });
      await tx.stockMovement.create({ data: { partId, type: "TRANSFER_OUT", qty: -qty, note: `${note} to ${to.name}`, userId, warehouseId: from.id } });
      await tx.stockMovement.create({ data: { partId, type: "TRANSFER_IN", qty, note: `${note} from ${from.name}`, userId, warehouseId: to.id } });
    });
    res.json({ ok: true });
  } catch (e) {
    fail(res, e);
  }
});

router.get("/warehouses", requireRole(...STORE), async (req, res) => {
  res.json(await prisma.warehouse.findMany({
    where: { garageId: req.user!.garageId },
    orderBy: [{ isDefault: "desc" }, { name: "asc" }],
  }));
});

router.post("/warehouses", requireRole(...ADMIN), async (req, res) => {
  const parsed = z.object({ name: z.string().min(2), location: z.string().optional() }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });
  try {
    const w = await prisma.warehouse.create({ data: { ...parsed.data, garageId: req.user!.garageId } });
    res.status(201).json(w);
  } catch {
    res.status(409).json({ error: "A warehouse with that name already exists" });
  }
});

router.patch("/warehouses/:id", requireRole(...ADMIN), async (req, res) => {
  const parsed = z.object({
    name: z.string().min(2).optional(),
    location: z.string().nullable().optional(),
    isDefault: z.literal(true).optional(),
    active: z.boolean().optional(),
  }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });

  const garageId = req.user!.garageId;
  const id = req.params.id as string;
  const w = await prisma.warehouse.findFirst({ where: { id, garageId } });
  if (!w) return res.status(404).json({ error: "Warehouse not found" });

  if (parsed.data.active === false) {
    if (w.isDefault) return res.status(409).json({ error: "Make another warehouse the default first" });
    const s = await prisma.stockLevel.aggregate({ where: { warehouseId: id }, _sum: { quantity: true, damaged: true } });
    if ((s._sum.quantity ?? 0) > 0 || (s._sum.damaged ?? 0) > 0) {
      return res.status(409).json({ error: "Transfer the stock out of this warehouse first" });
    }
  }

  try {
    const updated = await prisma.$transaction(async (tx) => {
      if (parsed.data.isDefault) await tx.warehouse.updateMany({ where: { garageId }, data: { isDefault: false } });
      return tx.warehouse.update({
        where: { id },
        data: {
          ...(parsed.data.name !== undefined ? { name: parsed.data.name } : {}),
          ...(parsed.data.location !== undefined ? { location: parsed.data.location } : {}),
          ...(parsed.data.active !== undefined ? { active: parsed.data.active } : {}),
          ...(parsed.data.isDefault ? { isDefault: true, active: true } : {}),
        },
      });
    });
    res.json(updated);
  } catch {
    res.status(409).json({ error: "A warehouse with that name already exists" });
  }
});

// Stock value per warehouse at current (weighted average) cost
router.get("/stock/valuation", requireRole(...STORE), async (req, res) => {
  const levels = await prisma.stockLevel.findMany({
    where: { warehouse: { garageId: req.user!.garageId } },
    include: { part: { select: { costPrice: true, sellPrice: true } }, warehouse: { select: { id: true, name: true } } },
  });

  const byWh = new Map<string, { id: string; name: string; items: number; units: number; value: Prisma.Decimal; retail: Prisma.Decimal; damagedUnits: number; damagedValue: Prisma.Decimal }>();
  for (const l of levels) {
    const row = byWh.get(l.warehouseId) ?? { id: l.warehouse.id, name: l.warehouse.name, items: 0, units: 0, value: D(0), retail: D(0), damagedUnits: 0, damagedValue: D(0) };
    if (l.quantity > 0) row.items += 1;
    row.units += l.quantity;
    row.value = row.value.plus(D(l.part.costPrice).times(l.quantity));
    row.retail = row.retail.plus(D(l.part.sellPrice).times(l.quantity));
    row.damagedUnits += l.damaged;
    row.damagedValue = row.damagedValue.plus(D(l.part.costPrice).times(l.damaged));
    byWh.set(l.warehouseId, row);
  }

  const rows = [...byWh.values()];
  const fmt = (r: (typeof rows)[number]) => ({ ...r, value: r.value.toFixed(2), retail: r.retail.toFixed(2), damagedValue: r.damagedValue.toFixed(2) });
  res.json({
    method: "weighted average cost",
    warehouses: rows.map(fmt),
    total: {
      units: rows.reduce((s, r) => s + r.units, 0),
      value: rows.reduce((s, r) => s.plus(r.value), D(0)).toFixed(2),
      retail: rows.reduce((s, r) => s.plus(r.retail), D(0)).toFixed(2),
      damagedUnits: rows.reduce((s, r) => s + r.damagedUnits, 0),
      damagedValue: rows.reduce((s, r) => s.plus(r.damagedValue), D(0)).toFixed(2),
    },
  });
});

export default router;