import { Router } from "express";
import { z } from "zod";
import { prisma } from "../db";
import { requireAuth, requireRole } from "../middleware/auth";
import { ADMIN, FRONT } from "../rbac";

const router = Router();
router.use(requireAuth);
const front = requireRole(...FRONT);

const ACTIVE = ["SCHEDULED", "CONFIRMED", "ARRIVED"] as const;
const STATUS = z.enum(["SCHEDULED", "CONFIRMED", "ARRIVED", "COMPLETED", "CANCELLED", "NO_SHOW"]);
const eatToday = () => new Date(Date.now() + 3 * 3600000).toISOString().slice(0, 10);
const eatTime = (ms: number) => new Date(ms + 3 * 3600000).toISOString().slice(11, 16);

// A mechanic or a bay cannot hold two overlapping appointments
async function findConflict(p: { garageId: string; startsAt: Date; durationMin: number; mechanicId?: string | null; bayId?: string | null; excludeId?: string }) {
  if (!p.mechanicId && !p.bayId) return null;
  const end = new Date(p.startsAt.getTime() + p.durationMin * 60000);
  const near = await prisma.appointment.findMany({
    where: {
      garageId: p.garageId,
      status: { in: [...ACTIVE] },
      startsAt: { gte: new Date(p.startsAt.getTime() - 12 * 3600000), lt: end },
      ...(p.excludeId ? { id: { not: p.excludeId } } : {}),
      OR: [
        ...(p.mechanicId ? [{ mechanicId: p.mechanicId }] : []),
        ...(p.bayId ? [{ bayId: p.bayId }] : []),
      ],
    },
    include: { mechanic: { select: { name: true } }, bay: { select: { name: true } } },
  });
  for (const a of near) {
    const aStart = a.startsAt.getTime();
    const aEnd = aStart + a.durationMin * 60000;
    if (aEnd > p.startsAt.getTime()) {
      const who = p.mechanicId && a.mechanicId === p.mechanicId ? `${a.mechanic?.name ?? "The mechanic"} is already booked` : `${a.bay?.name ?? "The bay"} is already booked`;
      return `${who} from ${eatTime(aStart)} to ${eatTime(aEnd)}`;
    }
  }
  return null;
}

async function refsError(garageId: string, mechanicId?: string | null, bayId?: string | null) {
  if (mechanicId) {
    const m = await prisma.user.findFirst({ where: { id: mechanicId, garageId, active: true, role: "MECHANIC" } });
    if (!m) return "Mechanic not found";
  }
  if (bayId) {
    const b = await prisma.bay.findFirst({ where: { id: bayId, garageId, active: true } });
    if (!b) return "Bay not found";
  }
  return null;
}

router.get("/bays", requireRole(...FRONT, "MECHANIC"), async (req, res) => {
  res.json(await prisma.bay.findMany({ where: { garageId: req.user!.garageId }, orderBy: { name: "asc" } }));
});

router.post("/bays", requireRole(...ADMIN), async (req, res) => {
  const parsed = z.object({ name: z.string().min(1) }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });
  try {
    res.status(201).json(await prisma.bay.create({ data: { garageId: req.user!.garageId, name: parsed.data.name } }));
  } catch {
    res.status(409).json({ error: "A bay with that name already exists" });
  }
});

router.patch("/bays/:id", requireRole(...ADMIN), async (req, res) => {
  const parsed = z.object({ name: z.string().min(1).optional(), active: z.boolean().optional() }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });
  try {
    const r = await prisma.bay.updateMany({ where: { id: req.params.id as string, garageId: req.user!.garageId }, data: parsed.data });
    if (r.count === 0) return res.status(404).json({ error: "Bay not found" });
    res.json({ ok: true });
  } catch {
    res.status(409).json({ error: "A bay with that name already exists" });
  }
});

// ?date=YYYY-MM-DD (default today) &days=1..31
router.get("/appointments", requireRole(...FRONT, "MECHANIC"), async (req, res) => {
  const { garageId, role, userId } = req.user!;
  const q = String(req.query.date ?? "");
  const date = /^\d{4}-\d{2}-\d{2}$/.test(q) ? q : eatToday();
  const days = Math.min(Math.max(Number(req.query.days) || 1, 1), 31);
  const from = new Date(`${date}T00:00:00+03:00`);
  const to = new Date(from.getTime() + days * 86400000);

  const list = await prisma.appointment.findMany({
    where: { garageId, startsAt: { gte: from, lt: to }, ...(role === "MECHANIC" ? { mechanicId: userId } : {}) },
    include: {
      customer: { select: { id: true, name: true, phone: true } },
      vehicle: { select: { id: true, plate: true, make: true, model: true } },
      mechanic: { select: { id: true, name: true } },
      bay: { select: { id: true, name: true } },
    },
    orderBy: { startsAt: "asc" },
  });
  res.json(role === "MECHANIC" ? list.map((a) => ({ ...a, customer: { ...a.customer, phone: "" } })) : list);
});

router.post("/appointments", front, async (req, res) => {
  const parsed = z.object({
    vehicleId: z.string(),
    serviceType: z.string().min(2),
    startsAt: z.string(),
    durationMin: z.number().int().min(15).max(720).default(60),
    mechanicId: z.string().nullable().optional(),
    bayId: z.string().nullable().optional(),
    notes: z.string().optional(),
  }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });

  const { garageId, userId } = req.user!;
  const d = parsed.data;
  const start = new Date(d.startsAt);
  if (Number.isNaN(start.getTime())) return res.status(400).json({ error: "Invalid date and time" });

  const vehicle = await prisma.vehicle.findFirst({ where: { id: d.vehicleId, garageId } });
  if (!vehicle) return res.status(404).json({ error: "Vehicle not found" });
  const bad = await refsError(garageId, d.mechanicId, d.bayId);
  if (bad) return res.status(400).json({ error: bad });
  const clash = await findConflict({ garageId, startsAt: start, durationMin: d.durationMin, mechanicId: d.mechanicId, bayId: d.bayId });
  if (clash) return res.status(409).json({ error: clash });

  const a = await prisma.appointment.create({
    data: {
      garageId,
      customerId: vehicle.customerId,
      vehicleId: vehicle.id,
      serviceType: d.serviceType,
      startsAt: start,
      durationMin: d.durationMin,
      mechanicId: d.mechanicId ?? null,
      bayId: d.bayId ?? null,
      notes: d.notes,
      createdBy: userId,
    },
  });
  res.status(201).json(a);
});

// Reschedule, reassign, change status
router.patch("/appointments/:id", front, async (req, res) => {
  const parsed = z.object({
    serviceType: z.string().min(2).optional(),
    startsAt: z.string().optional(),
    durationMin: z.number().int().min(15).max(720).optional(),
    mechanicId: z.string().nullable().optional(),
    bayId: z.string().nullable().optional(),
    notes: z.string().nullable().optional(),
    status: STATUS.optional(),
  }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });

  const garageId = req.user!.garageId;
  const cur = await prisma.appointment.findFirst({ where: { id: req.params.id as string, garageId } });
  if (!cur) return res.status(404).json({ error: "Appointment not found" });
  const p = parsed.data;

  const next = {
    startsAt: p.startsAt ? new Date(p.startsAt) : cur.startsAt,
    durationMin: p.durationMin ?? cur.durationMin,
    mechanicId: p.mechanicId === undefined ? cur.mechanicId : p.mechanicId,
    bayId: p.bayId === undefined ? cur.bayId : p.bayId,
    status: p.status ?? cur.status,
  };
  if (Number.isNaN(next.startsAt.getTime())) return res.status(400).json({ error: "Invalid date and time" });

  if ((ACTIVE as readonly string[]).includes(next.status)) {
    const bad = await refsError(garageId, next.mechanicId, next.bayId);
    if (bad) return res.status(400).json({ error: bad });
    const clash = await findConflict({ garageId, ...next, excludeId: cur.id });
    if (clash) return res.status(409).json({ error: clash });
  }

  const data: any = {};
  if (p.serviceType !== undefined) data.serviceType = p.serviceType;
  if (p.startsAt !== undefined) data.startsAt = next.startsAt;
  if (p.durationMin !== undefined) data.durationMin = p.durationMin;
  if (p.mechanicId !== undefined) data.mechanicId = p.mechanicId;
  if (p.bayId !== undefined) data.bayId = p.bayId;
  if (p.notes !== undefined) data.notes = p.notes;
  if (p.status !== undefined) data.status = p.status;
  res.json(await prisma.appointment.update({ where: { id: cur.id }, data }));
});

// Customer arrived: open a job card from the appointment
router.post("/appointments/:id/checkin", front, async (req, res) => {
  const garageId = req.user!.garageId;
  const a = await prisma.appointment.findFirst({ where: { id: req.params.id as string, garageId } });
  if (!a) return res.status(404).json({ error: "Appointment not found" });
  if (a.jobCardId) return res.status(409).json({ error: "A job card already exists for this appointment" });
  if (a.status === "CANCELLED" || a.status === "NO_SHOW" || a.status === "COMPLETED") {
    return res.status(409).json({ error: "This appointment is closed" });
  }

  const job = await prisma.$transaction(async (tx) => {
    const last = await tx.jobCard.aggregate({ where: { garageId }, _max: { number: true } });
    const j = await tx.jobCard.create({
      data: {
        garageId,
        number: (last._max.number ?? 0) + 1,
        vehicleId: a.vehicleId,
        customerId: a.customerId,
        complaint: [a.serviceType, a.notes].filter(Boolean).join(" - "),
        mechanicId: a.mechanicId,
        estimatedReady: new Date(a.startsAt.getTime() + a.durationMin * 60000),
      },
    });
    await tx.appointment.update({ where: { id: a.id }, data: { status: "ARRIVED", jobCardId: j.id } });
    return j;
  });
  res.status(201).json(job);
});

export default router;