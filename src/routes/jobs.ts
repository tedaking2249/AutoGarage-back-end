import { Router, type Request, type Response } from "express";
import { z } from "zod";
import { prisma } from "../db";
import { requireAuth, requireRole, type Role } from "../middleware/auth";
import { FRONT, STORE, MECHANIC_STATUSES, can } from "../rbac";
import { pickWarehouse, putStock, returnWarehouse, takeStock } from "../services/inventory";

const router = Router();
router.use(requireAuth);

const REMINDER_DAYS = Number(process.env.REMINDER_DAYS) || 90;
const CLOSED = ["DELIVERED", "CANCELLED"] as const;
const isClosed = (s: string) => (CLOSED as readonly string[]).includes(s);
const front = requireRole(...FRONT);
const STATUS = z.enum(["PENDING", "IN_PROGRESS", "WAITING_PARTS", "QUALITY_CHECK", "READY", "DELIVERED", "CANCELLED"]);

const ERRORS: Record<string, [number, string]> = {
  JOB_NOT_FOUND: [404, "Job card not found"],
  JOB_CLOSED: [409, "Job card is closed"],
  PAID: [409, "Invoice already has payments"],
  PART_NOT_FOUND: [404, "Part not found"],
  LINE_NOT_FOUND: [404, "Part line not found"],
  WAREHOUSE_NOT_FOUND: [404, "Warehouse not found"],
  INSUFFICIENT_STOCK: [409, "Not enough stock"],
  ALREADY_ISSUED: [409, "This part line is already issued"],
  FORBIDDEN: [403, "Not allowed"],
};

function fail(res: Response, e: any) {
  const hit = ERRORS[e?.message];
  if (hit) return res.status(hit[0]).json({ error: hit[1] });
  console.error(e);
  return res.status(500).json({ error: "Server error" });
}

// Hide wholesale cost from roles that must not see it; hide money from mechanics and storekeepers
function present(job: any, role: Role) {
  const out = { ...job };
  if (!can(STORE, role) && Array.isArray(out.parts)) {
    out.parts = out.parts.map((p: any) => {
      const { unitCost, ...rest } = p;
      if (rest.part) {
        const { costPrice, ...part } = rest.part;
        rest.part = part;
      }
      return rest;
    });
  }
  if (role === "MECHANIC" || role === "STOREKEEPER") delete out.invoice;
  return out;
}

// A job the caller may touch. Mechanics only get their own jobs.
async function ownJob(req: Request, id: string) {
  const job = await prisma.jobCard.findFirst({ where: { id, garageId: req.user!.garageId } });
  if (!job) return null;
  if (req.user!.role === "MECHANIC" && job.mechanicId !== req.user!.userId) return null;
  return job;
}

async function hasPayments(jobId: string) {
  return (await prisma.payment.count({ where: { invoice: { jobCardId: jobId } } })) > 0;
}

// List jobs. Filters: q (plate, customer, phone, complaint, job number), mechanicId ("none" = unassigned), from, to, all=1
router.get("/", requireRole(...FRONT, "MECHANIC"), async (req, res) => {
  const { role, userId, garageId } = req.user!;
  const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");
  const q = str(req.query.q);
  const mechanicId = str(req.query.mechanicId);
  const day = (v: unknown) => (/^\d{4}-\d{2}-\d{2}$/.test(str(v)) ? new Date(`${str(v)}T00:00:00+03:00`) : null);
  const from = day(req.query.from);
  const toStart = day(req.query.to);
  const to = toStart ? new Date(toStart.getTime() + 86400000) : null;

  const where: any = { garageId };
  if (role === "MECHANIC") where.mechanicId = userId;
  else if (mechanicId) where.mechanicId = mechanicId === "none" ? null : mechanicId;
  if (req.query.all !== "1") where.status = { notIn: [...CLOSED] };
  if (from || to) where.openedAt = { ...(from ? { gte: from } : {}), ...(to ? { lt: to } : {}) };
  if (q) {
    const num = Number(q.replace("#", ""));
    where.OR = [
      { vehicle: { plate: { contains: q.toUpperCase().replace(/\s/g, "") } } },
      { customer: { name: { contains: q, mode: "insensitive" } } },
      { complaint: { contains: q, mode: "insensitive" } },
      ...(role === "MECHANIC" ? [] : [{ customer: { phone: { contains: q } } }]),
      ...(Number.isInteger(num) && num > 0 ? [{ number: num }] : []),
    ];
  }

  const jobs = await prisma.jobCard.findMany({
    where,
    include: {
      vehicle: true,
      customer: true,
      mechanic: { select: { id: true, name: true } },
      invoice: { select: { total: true, payments: { select: { amount: true } } } },
      _count: { select: { parts: { where: { status: "REQUESTED" } } } },
    },
    orderBy: { openedAt: "desc" },
    take: 300,
  });

  res.json(
    jobs.map(({ invoice, _count, ...j }) => {
      const out: any = { ...j, pendingParts: _count.parts };
      if (role !== "MECHANIC") {
        const paid = invoice ? invoice.payments.reduce((s, p) => s + Number(p.amount), 0) : 0;
        out.invoiced = Boolean(invoice);
        out.balance = invoice ? Number(invoice.total) - paid : 0;
      }
      return out;
    })
  );
});

router.get("/:id", requireRole(...FRONT, "MECHANIC", "STOREKEEPER"), async (req, res) => {
  const where: any = { id: req.params.id as string, garageId: req.user!.garageId };
  if (req.user!.role === "MECHANIC") where.mechanicId = req.user!.userId;
  const job = await prisma.jobCard.findFirst({
    where,
    include: {
      vehicle: true,
      customer: true,
      mechanic: { select: { id: true, name: true } },
      tasks: true,
      parts: { include: { part: true }, orderBy: { id: "asc" } },
      invoice: { include: { payments: { orderBy: { paidAt: "asc" } } } },
    },
  });
  if (!job) return res.status(404).json({ error: "Job card not found" });
  res.json(present(job, req.user!.role));
});

router.post("/", front, async (req, res) => {
  const parsed = z.object({
    vehicleId: z.string(),
    complaint: z.string().optional(),
    mileageIn: z.number().int().nonnegative().optional(),
    mechanicId: z.string().optional(),
    estimatedReady: z.string().optional(),
  }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });

  const garageId = req.user!.garageId;
  const est = parsed.data.estimatedReady ? new Date(parsed.data.estimatedReady) : undefined;
  if (est && Number.isNaN(est.getTime())) return res.status(400).json({ error: "Invalid date" });

  const vehicle = await prisma.vehicle.findFirst({ where: { id: parsed.data.vehicleId, garageId } });
  if (!vehicle) return res.status(404).json({ error: "Vehicle not found" });
  if (parsed.data.mechanicId) {
    const m = await prisma.user.findFirst({ where: { id: parsed.data.mechanicId, garageId, active: true } });
    if (!m) return res.status(400).json({ error: "Mechanic not found" });
  }

  const job = await prisma.$transaction(async (tx) => {
    const last = await tx.jobCard.aggregate({ where: { garageId }, _max: { number: true } });
    const j = await tx.jobCard.create({
      data: {
        garageId,
        number: (last._max.number ?? 0) + 1,
        vehicleId: vehicle.id,
        customerId: vehicle.customerId,
        complaint: parsed.data.complaint,
        mileageIn: parsed.data.mileageIn,
        mechanicId: parsed.data.mechanicId,
        estimatedReady: est,
      },
    });
    if (parsed.data.mileageIn && parsed.data.mileageIn > (vehicle.mileage ?? 0)) {
      await tx.vehicle.update({ where: { id: vehicle.id }, data: { mileage: parsed.data.mileageIn } });
    }
    return j;
  });
  res.status(201).json(job);
});

// Advisors edit everything; mechanics may only log inspection notes and mileage on their own jobs
router.patch("/:id", requireRole(...FRONT, "MECHANIC"), async (req, res) => {
  const parsed = z.object({
    mechanicId: z.string().nullable().optional(),
    complaint: z.string().nullable().optional(),
    notes: z.string().nullable().optional(),
    mileageIn: z.number().int().nonnegative().nullable().optional(),
    estimatedReady: z.string().nullable().optional(),
  }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });

  const job = await ownJob(req, req.params.id as string);
  if (!job) return res.status(404).json({ error: "Job card not found" });

  const data: any = { ...parsed.data };
  if (req.user!.role === "MECHANIC") {
    delete data.mechanicId;
    delete data.complaint;
    delete data.estimatedReady;
  }
  if (data.estimatedReady !== undefined) {
    if (data.estimatedReady) {
      data.estimatedReady = new Date(data.estimatedReady);
      if (Number.isNaN(data.estimatedReady.getTime())) return res.status(400).json({ error: "Invalid date" });
    } else {
      data.estimatedReady = null;
    }
  }
  if (data.mechanicId) {
    const m = await prisma.user.findFirst({ where: { id: data.mechanicId, garageId: req.user!.garageId, active: true } });
    if (!m) return res.status(400).json({ error: "Mechanic not found" });
  }

  const updated = await prisma.jobCard.update({ where: { id: job.id }, data });
  if (typeof data.mileageIn === "number") {
    await prisma.vehicle.updateMany({
      where: { id: job.vehicleId, OR: [{ mileage: null }, { mileage: { lt: data.mileageIn } }] },
      data: { mileage: data.mileageIn },
    });
  }
  res.json(updated);
});

router.patch("/:id/status", requireRole(...FRONT, "MECHANIC"), async (req, res) => {
  const parsed = z.object({
    status: STATUS,
    nextServiceDate: z.string().optional(),
    nextServiceInKm: z.number().int().positive().optional(),
    reason: z.string().min(2).optional(),
  }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Invalid status" });

  const job = await ownJob(req, req.params.id as string);
  if (!job) return res.status(404).json({ error: "Job card not found" });

  const { status } = parsed.data;
  if (req.user!.role === "MECHANIC" && (isClosed(job.status) || !MECHANIC_STATUSES.includes(status))) {
    return res.status(403).json({ error: "Mechanics can set: In progress, Waiting for parts, Quality check, Ready" });
  }

  const delivering = status === "DELIVERED" && job.status !== "DELIVERED";
  let due: Date | undefined;
  if (delivering && parsed.data.nextServiceDate) {
    due = new Date(parsed.data.nextServiceDate);
    if (Number.isNaN(due.getTime())) return res.status(400).json({ error: "Invalid next service date" });
  }

  const vehicle = await prisma.vehicle.findUnique({ where: { id: job.vehicleId } });
  const base = job.mileageIn ?? vehicle?.mileage ?? null;
  const nextMileage = parsed.data.nextServiceInKm && base !== null ? base + parsed.data.nextServiceInKm : undefined;

  const updated = await prisma.$transaction(async (tx) => {
    const u = await tx.jobCard.update({
      where: { id: job.id },
      data: { status, closedAt: status === "DELIVERED" ? new Date() : null },
    });
    if (delivering) {
      const dueDate = due ?? new Date(Date.now() + REMINDER_DAYS * 86400000);
      const explicit = Boolean(due || nextMileage);
      const pending = await tx.reminder.findFirst({ where: { vehicleId: job.vehicleId, status: "PENDING" } });
      if (!pending) {
        await tx.reminder.create({
          data: {
            garageId: job.garageId,
            vehicleId: job.vehicleId,
            reason: parsed.data.reason ?? "Routine service",
            dueDate,
            nextMileage,
            channel: "TELEGRAM",
          },
        });
      } else if (explicit) {
        await tx.reminder.update({
          where: { id: pending.id },
          data: { dueDate, nextMileage, reason: parsed.data.reason ?? pending.reason },
        });
      }
    }
    return u;
  });
  res.json(updated);
});

// Labor lines
router.post("/:id/tasks", front, async (req, res) => {
  const parsed = z.object({ description: z.string().min(2), price: z.number().nonnegative() }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });

  const job = await ownJob(req, req.params.id as string);
  if (!job) return res.status(404).json({ error: "Job card not found" });
  if (isClosed(job.status)) return res.status(409).json({ error: "Job card is closed" });
  if (await hasPayments(job.id)) return res.status(409).json({ error: "Invoice already has payments" });

  const task = await prisma.jobTask.create({ data: { jobCardId: job.id, ...parsed.data } });
  res.status(201).json(task);
});

router.delete("/:id/tasks/:taskId", front, async (req, res) => {
  const job = await ownJob(req, req.params.id as string);
  if (!job) return res.status(404).json({ error: "Job card not found" });
  if (await hasPayments(job.id)) return res.status(409).json({ error: "Invoice already has payments" });
  const r = await prisma.jobTask.deleteMany({ where: { id: req.params.taskId as string, jobCardId: job.id } });
  if (r.count === 0) return res.status(404).json({ error: "Labor line not found" });
  res.json({ ok: true });
});

// Parts: owner, manager and storekeeper issue immediately; everyone else sends a request
router.post("/:id/parts", requireRole(...FRONT, "MECHANIC", "STOREKEEPER"), async (req, res) => {
  const parsed = z.object({
    partId: z.string(),
    qty: z.number().int().positive(),
    warehouseId: z.string().optional(),
  }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });

  const { userId, garageId, role } = req.user!;
  const jobId = req.params.id as string;
  const { partId, qty } = parsed.data;
  const direct = can(STORE, role);

  try {
    const result = await prisma.$transaction(async (tx) => {
      const job = await tx.jobCard.findFirst({ where: { id: jobId, garageId } });
      if (!job || (role === "MECHANIC" && job.mechanicId !== userId)) throw new Error("JOB_NOT_FOUND");
      if (isClosed(job.status)) throw new Error("JOB_CLOSED");
      const paid = await tx.payment.count({ where: { invoice: { jobCardId: jobId } } });
      if (paid > 0) throw new Error("PAID");

      const part = await tx.part.findFirst({ where: { id: partId, garageId } });
      if (!part) throw new Error("PART_NOT_FOUND");

      let warehouseId: string | null = null;
      if (direct) {
        warehouseId = await pickWarehouse(tx, garageId, partId, qty, parsed.data.warehouseId);
        await takeStock(tx, { garageId, partId, warehouseId, qty });
      } else if (part.quantity < qty) {
        throw new Error("INSUFFICIENT_STOCK");
      }

      const line = await tx.jobPart.create({
        data: {
          jobCardId: jobId,
          partId,
          qty,
          unitPrice: part.sellPrice,
          unitCost: part.costPrice,
          status: direct ? "ISSUED" : "REQUESTED",
          requestedBy: userId,
          issuedBy: direct ? userId : null,
          warehouseId,
        },
      });
      if (direct) {
        await tx.stockMovement.create({ data: { partId, type: "JOB_USAGE", qty: -qty, jobCardId: jobId, userId, warehouseId } });
      }
      const after = await tx.part.findUnique({ where: { id: partId } });
      return { status: line.status, remaining: after!.quantity, lowStock: after!.quantity <= after!.lowStockAt };
    });
    res.status(201).json(result);
  } catch (e) {
    fail(res, e);
  }
});

// Storekeeper approves a request: stock is deducted here, atomically, from the chosen (or best) warehouse
router.post("/:id/parts/:lineId/approve", requireRole(...STORE), async (req, res) => {
  const { userId, garageId } = req.user!;
  const jobId = req.params.id as string;
  const lineId = req.params.lineId as string;
  const body = z.object({ warehouseId: z.string().optional() }).safeParse(req.body ?? {});
  const preferred = body.success ? body.data.warehouseId : undefined;

  try {
    const result = await prisma.$transaction(async (tx) => {
      const line = await tx.jobPart.findFirst({
        where: { id: lineId, jobCardId: jobId, jobCard: { garageId } },
        include: { jobCard: true },
      });
      if (!line) throw new Error("LINE_NOT_FOUND");
      if (line.status !== "REQUESTED") throw new Error("ALREADY_ISSUED");
      if (isClosed(line.jobCard.status)) throw new Error("JOB_CLOSED");

      const warehouseId = await pickWarehouse(tx, garageId, line.partId, line.qty, preferred);
      await takeStock(tx, { garageId, partId: line.partId, warehouseId, qty: line.qty });

      await tx.jobPart.update({ where: { id: line.id }, data: { status: "ISSUED", issuedBy: userId, warehouseId } });
      await tx.stockMovement.create({
        data: { partId: line.partId, type: "JOB_USAGE", qty: -line.qty, jobCardId: jobId, userId, warehouseId, note: "Issued on approval" },
      });
      const after = await tx.part.findUnique({ where: { id: line.partId } });
      return { remaining: after!.quantity, lowStock: after!.quantity <= after!.lowStockAt };
    });
    res.json(result);
  } catch (e) {
    fail(res, e);
  }
});

// Remove a line. Requests can be cancelled by anyone involved; issued parts only by stock staff (stock goes back).
router.delete("/:id/parts/:lineId", requireRole(...FRONT, "MECHANIC", "STOREKEEPER"), async (req, res) => {
  const { userId, garageId, role } = req.user!;
  const jobId = req.params.id as string;
  try {
    await prisma.$transaction(async (tx) => {
      const line = await tx.jobPart.findFirst({
        where: { id: req.params.lineId as string, jobCardId: jobId, jobCard: { garageId } },
        include: { jobCard: true },
      });
      if (!line) throw new Error("LINE_NOT_FOUND");
      if (role === "MECHANIC" && line.jobCard.mechanicId !== userId) throw new Error("LINE_NOT_FOUND");
      if (isClosed(line.jobCard.status)) throw new Error("JOB_CLOSED");
      const paid = await tx.payment.count({ where: { invoice: { jobCardId: jobId } } });
      if (paid > 0) throw new Error("PAID");

      if (line.status === "ISSUED") {
        if (!can(STORE, role)) throw new Error("FORBIDDEN");
        const wh = await returnWarehouse(tx, garageId, line.warehouseId);
        await putStock(tx, { partId: line.partId, warehouseId: wh.id, qty: line.qty });
        await tx.stockMovement.create({
          data: { partId: line.partId, type: "RETURN", qty: line.qty, jobCardId: jobId, userId, warehouseId: wh.id, note: "Removed from job card" },
        });
      }
      await tx.jobPart.delete({ where: { id: line.id } });
    });
    res.json({ ok: true });
  } catch (e) {
    fail(res, e);
  }
});

export default router;