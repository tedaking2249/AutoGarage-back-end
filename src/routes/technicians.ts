import { Router } from "express";
import { z } from "zod";
import { prisma } from "../db";
import { requireAuth, requireRole } from "../middleware/auth";
import { ADMIN, FRONT } from "../rbac";

const router = Router();
router.use(requireAuth);

const round2 = (n: number) => Math.round(n * 100) / 100;
const day = (v: unknown) => (/^\d{4}-\d{2}-\d{2}$/.test(String(v ?? "")) ? new Date(`${String(v)}T00:00:00+03:00`) : null);
const hoursBetween = (a: Date, b: Date | null) => Math.max(((b ?? new Date()).getTime() - a.getTime()) / 3600000, 0);

// Technicians with profile, workload and live status. Hourly rate is for owner/manager only.
router.get("/technicians", requireRole(...FRONT), async (req, res) => {
  const { garageId, role } = req.user!;
  const admin = role === "OWNER" || role === "MANAGER";

  const mechanics = await prisma.user.findMany({
    where: { garageId, role: "MECHANIC" },
    select: { id: true, name: true, email: true, active: true, technicianProfile: true },
    orderBy: { name: "asc" },
  });
  const ids = mechanics.map((m) => m.id);
  const open = await prisma.jobCard.groupBy({
    by: ["mechanicId"],
    where: { garageId, mechanicId: { in: ids }, status: { notIn: ["DELIVERED", "CANCELLED"] } },
    _count: { _all: true },
  });
  const timers = await prisma.timeEntry.findMany({
    where: { garageId, userId: { in: ids }, endedAt: null },
    include: { jobCard: { select: { number: true, vehicle: { select: { plate: true } } } } },
  });

  res.json(
    mechanics.map((m) => {
      const mine = timers.filter((t) => t.userId === m.id);
      const profile = m.technicianProfile;
      return {
        id: m.id,
        name: m.name,
        email: m.email,
        active: m.active,
        specialization: profile?.specialization ?? null,
        skills: profile?.skills ?? null,
        certifications: profile?.certifications ?? null,
        hourlyRate: admin && profile?.hourlyRate != null ? Number(profile.hourlyRate) : null,
        openJobs: open.find((o) => o.mechanicId === m.id)?._count._all ?? 0,
        clockedIn: mine.some((t) => t.jobCardId === null),
        activeJob: mine.find((t) => t.jobCardId !== null)?.jobCard ?? null,
      };
    })
  );
});

router.patch("/technicians/:userId", requireRole(...ADMIN), async (req, res) => {
  const parsed = z.object({
    specialization: z.string().nullable().optional(),
    skills: z.string().nullable().optional(),
    certifications: z.string().nullable().optional(),
    hourlyRate: z.number().nonnegative().nullable().optional(),
  }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });

  const userId = req.params.userId as string;
  const u = await prisma.user.findFirst({ where: { id: userId, garageId: req.user!.garageId, role: "MECHANIC" } });
  if (!u) return res.status(404).json({ error: "Technician not found" });

  await prisma.technicianProfile.upsert({
    where: { userId },
    update: parsed.data,
    create: { userId, ...parsed.data },
  });
  res.json({ ok: true });
});

// Productivity for a date range (default last 30 days)
router.get("/reports/technicians", requireRole(...ADMIN), async (req, res) => {
  const garageId = req.user!.garageId;
  const from = day(req.query.from) ?? new Date(Date.now() - 30 * 86400000);
  const toStart = day(req.query.to);
  const to = toStart ? new Date(toStart.getTime() + 86400000) : new Date(Date.now() + 86400000);

  const mechanics = await prisma.user.findMany({
    where: { garageId, role: "MECHANIC" },
    select: { id: true, name: true, technicianProfile: { select: { hourlyRate: true } } },
    orderBy: { name: "asc" },
  });

  const rows = [];
  for (const m of mechanics) {
    const jobs = await prisma.jobCard.findMany({
      where: { garageId, mechanicId: m.id, status: "DELIVERED", closedAt: { gte: from, lt: to } },
      include: { tasks: { select: { price: true } } },
    });
    const entries = await prisma.timeEntry.findMany({ where: { garageId, userId: m.id, startedAt: { gte: from, lt: to } } });
    const open = await prisma.jobCard.count({ where: { garageId, mechanicId: m.id, status: { notIn: ["DELIVERED", "CANCELLED"] } } });

    const jobHours = entries.filter((e) => e.jobCardId !== null).reduce((s, e) => s + hoursBetween(e.startedAt, e.endedAt), 0);
    const attendanceHours = entries.filter((e) => e.jobCardId === null).reduce((s, e) => s + hoursBetween(e.startedAt, e.endedAt), 0);
    const rate = m.technicianProfile?.hourlyRate != null ? Number(m.technicianProfile.hourlyRate) : null;
    const laborRevenue = jobs.reduce((s, j) => s + j.tasks.reduce((a, t) => a + Number(t.price), 0), 0);

    rows.push({
      id: m.id,
      name: m.name,
      jobsCompleted: jobs.length,
      laborRevenue: round2(laborRevenue),
      jobHours: round2(jobHours),
      attendanceHours: round2(attendanceHours),
      utilization: attendanceHours > 0 ? round2((jobHours / attendanceHours) * 100) : null,
      labourCost: rate != null ? round2(jobHours * rate) : null,
      openJobs: open,
    });
  }
  res.json({ from, to, technicians: rows });
});

export default router;