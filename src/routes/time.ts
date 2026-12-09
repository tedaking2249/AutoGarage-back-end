import { Router } from "express";
import { z } from "zod";
import { prisma } from "../db";
import { requireAuth, requireRole } from "../middleware/auth";
import { ADMIN, FRONT } from "../rbac";

const router = Router();
router.use(requireAuth);

const hoursBetween = (a: Date, b: Date | null) => Math.max(((b ?? new Date()).getTime() - a.getTime()) / 3600000, 0);
const round2 = (n: number) => Math.round(n * 100) / 100;
const day = (v: unknown) => (/^\d{4}-\d{2}-\d{2}$/.test(String(v ?? "")) ? new Date(`${String(v)}T00:00:00+03:00`) : null);
const jobSelect = { select: { id: true, number: true, vehicle: { select: { plate: true } } } };

// My current state: open attendance, running job timer, my open jobs
router.get("/time/me", requireRole("MECHANIC"), async (req, res) => {
  const { garageId, userId } = req.user!;
  const open = await prisma.timeEntry.findMany({
    where: { userId, garageId, endedAt: null },
    include: { jobCard: jobSelect },
  });
  const jobs = await prisma.jobCard.findMany({
    where: { garageId, mechanicId: userId, status: { notIn: ["DELIVERED", "CANCELLED"] } },
    select: { id: true, number: true, status: true, complaint: true, vehicle: { select: { plate: true } } },
    orderBy: { openedAt: "desc" },
  });
  res.json({
    attendance: open.find((e) => e.jobCardId === null) ?? null,
    job: open.find((e) => e.jobCardId !== null) ?? null,
    jobs,
  });
});

router.post("/time/clock", requireRole("MECHANIC"), async (req, res) => {
  const parsed = z.object({ action: z.enum(["in", "out"]) }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Invalid action" });
  const { garageId, userId } = req.user!;

  const open = await prisma.timeEntry.findFirst({ where: { userId, garageId, jobCardId: null, endedAt: null } });
  if (parsed.data.action === "in") {
    if (open) return res.status(409).json({ error: "You are already clocked in" });
    return res.status(201).json(await prisma.timeEntry.create({ data: { garageId, userId } }));
  }
  if (!open) return res.status(409).json({ error: "You are not clocked in" });
  const now = new Date();
  await prisma.timeEntry.updateMany({ where: { userId, garageId, endedAt: null }, data: { endedAt: now } });
  res.json({ ok: true });
});

router.post("/jobs/:id/time/start", requireRole("MECHANIC"), async (req, res) => {
  const { garageId, userId } = req.user!;
  const job = await prisma.jobCard.findFirst({ where: { id: req.params.id as string, garageId, mechanicId: userId } });
  if (!job) return res.status(404).json({ error: "Job card not found" });
  if (job.status === "DELIVERED" || job.status === "CANCELLED") return res.status(409).json({ error: "Job card is closed" });

  const running = await prisma.timeEntry.findFirst({
    where: { userId, garageId, jobCardId: { not: null }, endedAt: null },
    include: { jobCard: { select: { number: true } } },
  });
  if (running) {
    return res.status(409).json({
      error: running.jobCardId === job.id ? "The timer is already running on this job" : `Stop your timer on job #${running.jobCard?.number} first`,
    });
  }
  // Starting work also clocks you in for the day if you have not
  const attendance = await prisma.timeEntry.findFirst({ where: { userId, garageId, jobCardId: null, endedAt: null } });
  if (!attendance) await prisma.timeEntry.create({ data: { garageId, userId } });

  res.status(201).json(await prisma.timeEntry.create({ data: { garageId, userId, jobCardId: job.id } }));
});

router.post("/jobs/:id/time/stop", requireRole("MECHANIC"), async (req, res) => {
  const { garageId, userId } = req.user!;
  const r = await prisma.timeEntry.updateMany({
    where: { userId, garageId, jobCardId: req.params.id as string, endedAt: null },
    data: { endedAt: new Date() },
  });
  if (r.count === 0) return res.status(409).json({ error: "No timer is running on this job" });
  res.json({ ok: true });
});

// Time logged on one job
router.get("/jobs/:id/time", requireRole(...FRONT, "MECHANIC"), async (req, res) => {
  const { garageId, role, userId } = req.user!;
  const job = await prisma.jobCard.findFirst({
    where: { id: req.params.id as string, garageId, ...(role === "MECHANIC" ? { mechanicId: userId } : {}) },
  });
  if (!job) return res.status(404).json({ error: "Job card not found" });
  const entries = await prisma.timeEntry.findMany({
    where: { jobCardId: job.id },
    include: { user: { select: { name: true } } },
    orderBy: { startedAt: "asc" },
  });
  const rows = entries.map((e) => ({ ...e, hours: round2(hoursBetween(e.startedAt, e.endedAt)) }));
  res.json({ entries: rows, totalHours: round2(rows.reduce((s, r) => s + r.hours, 0)) });
});

// Timesheet. Owner/manager: any technician (?userId=). Mechanic: own entries only.
router.get("/time/entries", requireRole(...ADMIN, "MECHANIC"), async (req, res) => {
  const { garageId, role, userId } = req.user!;
  const target = role === "MECHANIC" ? userId : typeof req.query.userId === "string" && req.query.userId ? req.query.userId : undefined;
  const from = day(req.query.from) ?? new Date(Date.now() - 7 * 86400000);
  const toStart = day(req.query.to);
  const to = toStart ? new Date(toStart.getTime() + 86400000) : new Date(Date.now() + 86400000);

  const entries = await prisma.timeEntry.findMany({
    where: { garageId, startedAt: { gte: from, lt: to }, ...(target ? { userId: target } : {}) },
    include: { user: { select: { name: true } }, jobCard: jobSelect },
    orderBy: { startedAt: "desc" },
    take: 500,
  });
  const rows = entries.map((e) => ({ ...e, hours: round2(hoursBetween(e.startedAt, e.endedAt)) }));
  res.json({
    entries: rows,
    attendanceHours: round2(rows.filter((r) => r.jobCardId === null).reduce((s, r) => s + r.hours, 0)),
    jobHours: round2(rows.filter((r) => r.jobCardId !== null).reduce((s, r) => s + r.hours, 0)),
  });
});

router.delete("/time/entries/:id", requireRole(...ADMIN), async (req, res) => {
  const r = await prisma.timeEntry.deleteMany({ where: { id: req.params.id as string, garageId: req.user!.garageId } });
  if (r.count === 0) return res.status(404).json({ error: "Entry not found" });
  res.json({ ok: true });
});

export default router;