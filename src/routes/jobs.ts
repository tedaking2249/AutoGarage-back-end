import { Router } from "express";
import { z } from "zod";
import { prisma } from "../db";
import { requireAuth, requireRole } from "../middleware/auth";

const router = Router();
router.use(requireAuth);

// Open a job card
router.post("/", async (req, res) => {
  const parsed = z.object({
    vehicleId: z.string(),
    complaint: z.string().optional(),
    mileageIn: z.number().int().optional(),
    mechanicId: z.string().optional(),
  }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });

  const garageId = req.user!.garageId;
  const vehicle = await prisma.vehicle.findFirst({ where: { id: parsed.data.vehicleId, garageId } });
  if (!vehicle) return res.status(404).json({ error: "Vehicle not found" });

  const job = await prisma.$transaction(async (tx) => {
    const last = await tx.jobCard.aggregate({ where: { garageId }, _max: { number: true } });
    return tx.jobCard.create({
      data: {
        garageId,
        number: (last._max.number ?? 0) + 1,
        vehicleId: vehicle.id,
        customerId: vehicle.customerId,
        complaint: parsed.data.complaint,
        mileageIn: parsed.data.mileageIn,
        mechanicId: parsed.data.mechanicId,
      },
    });
  });
  res.status(201).json(job);
});

// Add a part to a job: deduct stock + write ledger entry atomically
router.post("/:id/parts", async (req, res) => {
  const parsed = z.object({
    partId: z.string(),
    qty: z.number().int().positive(),
  }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });

  const garageId = req.user!.garageId;
  const jobId = req.params.id as string;
  const { partId, qty } = parsed.data;

  try {
    const result = await prisma.$transaction(async (tx) => {
      const job = await tx.jobCard.findFirst({ where: { id: jobId, garageId } });
      if (!job) throw new Error("JOB_NOT_FOUND");
      if (job.status === "DELIVERED" || job.status === "CANCELLED") throw new Error("JOB_CLOSED");

      const part = await tx.part.findFirst({ where: { id: partId, garageId } });
      if (!part) throw new Error("PART_NOT_FOUND");

      // Conditional update prevents going below zero even with simultaneous requests
      const updated = await tx.part.updateMany({
        where: { id: partId, garageId, quantity: { gte: qty } },
        data: { quantity: { decrement: qty } },
      });
      if (updated.count === 0) throw new Error("INSUFFICIENT_STOCK");

      const jobPart = await tx.jobPart.create({
        data: { jobCardId: jobId, partId, qty, unitPrice: part.sellPrice, unitCost: part.costPrice },
      });
      await tx.stockMovement.create({
        data: { partId, type: "JOB_USAGE", qty: -qty, jobCardId: jobId },
      });

      const after = await tx.part.findUnique({ where: { id: partId } });
      return { jobPart, remaining: after!.quantity, lowStock: after!.quantity <= after!.lowStockAt };
    });
    res.status(201).json(result);
  } catch (e: any) {
    const map: Record<string, [number, string]> = {
      JOB_NOT_FOUND: [404, "Job card not found"],
      JOB_CLOSED: [409, "Job card is closed"],
      PART_NOT_FOUND: [404, "Part not found"],
      INSUFFICIENT_STOCK: [409, "Not enough stock"],
    };
    const hit = map[e.message];
    if (hit) return res.status(hit[0]).json({ error: hit[1] });
    console.error(e);
    res.status(500).json({ error: "Server error" });
  }
});

// Change job status (mechanics may move work forward; delivery by staff)
router.patch("/:id/status", requireRole("OWNER", "MANAGER", "MECHANIC", "RECEPTIONIST"), async (req, res) => {
  const parsed = z.object({
    status: z.enum(["RECEIVED", "DIAGNOSED", "APPROVED", "IN_PROGRESS", "READY", "DELIVERED", "CANCELLED"]),
  }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Invalid status" });

  const garageId = req.user!.garageId;
  const job = await prisma.jobCard.findFirst({ where: { id: req.params.id as string, garageId } });
  if (!job) return res.status(404).json({ error: "Job card not found" });

  const closed = parsed.data.status === "DELIVERED";
  const updated = await prisma.jobCard.update({
    where: { id: job.id },
    data: { status: parsed.data.status, closedAt: closed ? new Date() : null },
  });
  res.json(updated);
});

// List open jobs (add ?all=1 to include delivered/cancelled)
router.get("/", async (req, res) => {
  const all = req.query.all === "1";
  const jobs = await prisma.jobCard.findMany({
    where: {
      garageId: req.user!.garageId,
      status: all ? undefined : { notIn: ["DELIVERED", "CANCELLED"] },
    },
    include: { vehicle: true, customer: true },
    orderBy: { openedAt: "desc" },
    take: 100,
  });
  res.json(jobs);
});

// One job with everything on it
router.get("/:id", async (req, res) => {
  const job = await prisma.jobCard.findFirst({
    where: { id: req.params.id as string, garageId: req.user!.garageId },
    include: {
      vehicle: true,
      customer: true,
      tasks: true,
      parts: { include: { part: true } },
      invoice: { include: { payments: { orderBy: { paidAt: "asc" } } } },
    },
  });
  if (!job) return res.status(404).json({ error: "Job card not found" });
  res.json(job);
});
export default router;
