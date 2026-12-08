import { Router } from "express";
import { z } from "zod";
import { prisma } from "../db";
import { requireAuth, requireRole } from "../middleware/auth";
import { STORE } from "../rbac";

const router = Router();
router.use(requireAuth);

router.get("/stock/movements", requireRole(...STORE), async (req, res) => {
  const partId = typeof req.query.partId === "string" ? req.query.partId : undefined;
  const movements = await prisma.stockMovement.findMany({
    where: { part: { garageId: req.user!.garageId }, ...(partId ? { partId } : {}) },
    include: { part: { select: { name: true, unit: true } } },
    orderBy: { createdAt: "desc" },
    take: 200,
  });
  const ids = [...new Set(movements.map((m) => m.userId).filter(Boolean))] as string[];
  const users = await prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true, name: true } });
  const names = new Map(users.map((u) => [u.id, u.name]));
  res.json(movements.map((m) => ({ ...m, userName: m.userId ? names.get(m.userId) ?? null : null })));
});

// Stock count correction or recorded loss. qty may be negative. A note is required.
router.post("/parts/:id/adjust", requireRole(...STORE), async (req, res) => {
  const parsed = z.object({
    qty: z.number().int().refine((n) => n !== 0, "Quantity cannot be 0"),
    note: z.string().min(3),
  }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });

  const garageId = req.user!.garageId;
  const partId = req.params.id as string;
  const { qty, note } = parsed.data;

  const result = await prisma.$transaction(async (tx) => {
    const upd = await tx.part.updateMany({
      where: { id: partId, garageId, ...(qty < 0 ? { quantity: { gte: -qty } } : {}) },
      data: { quantity: { increment: qty } },
    });
    if (upd.count === 0) return null;
    await tx.stockMovement.create({ data: { partId, type: "ADJUSTMENT", qty, note, userId: req.user!.userId } });
    return tx.part.findUnique({ where: { id: partId } });
  });
  if (!result) return res.status(409).json({ error: "Part not found or adjustment would go below zero" });
  res.json(result);
});

export default router;