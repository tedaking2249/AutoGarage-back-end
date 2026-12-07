import { Router } from "express";
import { z } from "zod";
import { prisma } from "../db";
import { requireAuth, requireRole } from "../middleware/auth";

const router = Router();
router.use(requireAuth);

router.get("/", async (req, res) => {
  const parts = await prisma.part.findMany({ where: { garageId: req.user!.garageId }, orderBy: { name: "asc" } });
  res.json(parts);
});

router.get("/low-stock", async (req, res) => {
  const parts = await prisma.$queryRaw`
    SELECT * FROM "Part" WHERE "garageId" = ${req.user!.garageId} AND quantity <= "lowStockAt" ORDER BY quantity ASC`;
  res.json(parts);
});

router.post("/", requireRole("OWNER", "MANAGER"), async (req, res) => {
  const parsed = z.object({
    name: z.string().min(2),
    sku: z.string().optional(),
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
      if (quantity > 0) await tx.stockMovement.create({ data: { partId: p.id, type: "PURCHASE", qty: quantity, note: "Opening stock" } });
      return p;
    });
    res.status(201).json(part);
  } catch {
    res.status(409).json({ error: "SKU already exists" });
  }
});

// Receive new stock
router.post("/:id/restock", requireRole("OWNER", "MANAGER"), async (req, res) => {
  const parsed = z.object({ qty: z.number().int().positive(), note: z.string().optional() }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Invalid input" });

  const garageId = req.user!.garageId;
  const result = await prisma.$transaction(async (tx) => {
    const upd = await tx.part.updateMany({ where: { id: req.params.id as string, garageId }, data: { quantity: { increment: parsed.data.qty } } });
    if (upd.count === 0) return null;
    await tx.stockMovement.create({ data: { partId: req.params.id as string, type: "PURCHASE", qty: parsed.data.qty, note: parsed.data.note } });
    return tx.part.findUnique({ where: { id: req.params.id as string } });
  });
  if (!result) return res.status(404).json({ error: "Part not found" });
  res.json(result);
});

export default router;
