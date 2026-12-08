import { Router } from "express";
import { z } from "zod";
import { prisma } from "../db";
import { requireAuth, requireRole } from "../middleware/auth";
import { STORE, can } from "../rbac";

const router = Router();
router.use(requireAuth);
const store = requireRole(...STORE);

// Everyone can see the catalog; wholesale cost only goes to stock staff
router.get("/", async (req, res) => {
  const parts = await prisma.part.findMany({ where: { garageId: req.user!.garageId }, orderBy: { name: "asc" } });
  if (can(STORE, req.user!.role)) return res.json(parts);
  res.json(parts.map(({ costPrice, ...p }) => p));
});

router.get("/low-stock", store, async (req, res) => {
  const parts = await prisma.$queryRaw`
    SELECT * FROM "Part" WHERE "garageId" = ${req.user!.garageId} AND quantity <= "lowStockAt" ORDER BY quantity ASC`;
  res.json(parts);
});

// Part requests waiting for the storekeeper
router.get("/requests", store, async (req, res) => {
  const lines = await prisma.jobPart.findMany({
    where: { status: "REQUESTED", jobCard: { garageId: req.user!.garageId } },
    include: {
      part: { select: { id: true, name: true, quantity: true, unit: true, binLocation: true } },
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
  }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });

  const { quantity, ...rest } = parsed.data;
  try {
    const part = await prisma.$transaction(async (tx) => {
      const p = await tx.part.create({ data: { ...rest, quantity, garageId: req.user!.garageId } });
      if (quantity > 0) {
        await tx.stockMovement.create({ data: { partId: p.id, type: "PURCHASE", qty: quantity, userId: req.user!.userId, note: "Opening stock" } });
      }
      return p;
    });
    res.status(201).json(part);
  } catch {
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

// Supplier restock
router.post("/:id/restock", store, async (req, res) => {
  const parsed = z.object({
    qty: z.number().int().positive(),
    supplier: z.string().optional(),
    note: z.string().optional(),
    costPrice: z.number().nonnegative().optional(),
  }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Invalid input" });

  const garageId = req.user!.garageId;
  const id = req.params.id as string;
  const note = [parsed.data.supplier ? `Supplier: ${parsed.data.supplier}` : null, parsed.data.note].filter(Boolean).join(" - ") || "Restock";

  const result = await prisma.$transaction(async (tx) => {
    const upd = await tx.part.updateMany({
      where: { id, garageId },
      data: { quantity: { increment: parsed.data.qty }, ...(parsed.data.costPrice !== undefined ? { costPrice: parsed.data.costPrice } : {}) },
    });
    if (upd.count === 0) return null;
    await tx.stockMovement.create({ data: { partId: id, type: "PURCHASE", qty: parsed.data.qty, userId: req.user!.userId, note } });
    return tx.part.findUnique({ where: { id } });
  });
  if (!result) return res.status(404).json({ error: "Part not found" });
  res.json(result);
});

export default router;