import { Router } from "express";
import bcrypt from "bcryptjs";
import { z } from "zod";
import { prisma } from "../db";
import { requireAuth, requireRole } from "../middleware/auth";
import { FRONT } from "../rbac";

const router = Router();
router.use(requireAuth);

const STAFF_ROLES = ["MANAGER", "STOREKEEPER", "MECHANIC", "RECEPTIONIST"] as const;

router.get("/garage", async (req, res) => {
  res.json(await prisma.garage.findUnique({ where: { id: req.user!.garageId } }));
});

router.patch("/garage", requireRole("OWNER"), async (req, res) => {
  const parsed = z.object({
    name: z.string().min(2).optional(),
    phone: z.string().optional(),
    address: z.string().optional(),
    tinNumber: z.string().optional(),
    businessType: z.enum(["GARAGE", "DEALERSHIP", "BOTH"]).optional(),
    vatRate: z.number().min(0).max(100).optional(),
  }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });
  res.json(await prisma.garage.update({ where: { id: req.user!.garageId }, data: parsed.data }));
});

router.get("/team", requireRole(...FRONT), async (req, res) => {
  const users = await prisma.user.findMany({
    where: { garageId: req.user!.garageId },
    select: { id: true, name: true, email: true, role: true, active: true, createdAt: true },
    orderBy: { createdAt: "asc" },
  });
  res.json(users);
});

router.post("/team", requireRole("OWNER"), async (req, res) => {
  const parsed = z.object({
    name: z.string().min(2),
    email: z.string().email(),
    password: z.string().min(8),
    role: z.enum(STAFF_ROLES),
  }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });

  const exists = await prisma.user.findUnique({ where: { email: parsed.data.email } });
  if (exists) return res.status(409).json({ error: "Email already registered" });

  const user = await prisma.user.create({
    data: {
      garageId: req.user!.garageId,
      name: parsed.data.name,
      email: parsed.data.email,
      role: parsed.data.role,
      passwordHash: await bcrypt.hash(parsed.data.password, 10),
    },
    select: { id: true, name: true, email: true, role: true, active: true },
  });
  res.status(201).json(user);
});

router.patch("/team/:id", requireRole("OWNER"), async (req, res) => {
  const parsed = z.object({
    active: z.boolean().optional(),
    role: z.enum(STAFF_ROLES).optional(),
    password: z.string().min(8).optional(),
  }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });

  const target = await prisma.user.findFirst({ where: { id: req.params.id as string, garageId: req.user!.garageId } });
  if (!target) return res.status(404).json({ error: "User not found" });
  if (target.id === req.user!.userId && (parsed.data.active === false || parsed.data.role)) {
    return res.status(409).json({ error: "You cannot deactivate or change the role of your own account" });
  }
  if (target.role === "OWNER" && (parsed.data.active === false || parsed.data.role)) {
    return res.status(409).json({ error: "The owner account cannot be changed" });
  }

  const data: { active?: boolean; role?: (typeof STAFF_ROLES)[number]; passwordHash?: string } = {};
  if (parsed.data.active !== undefined) data.active = parsed.data.active;
  if (parsed.data.role) data.role = parsed.data.role;
  if (parsed.data.password) data.passwordHash = await bcrypt.hash(parsed.data.password, 10);

  const user = await prisma.user.update({
    where: { id: target.id },
    data,
    select: { id: true, name: true, email: true, role: true, active: true },
  });
  res.json(user);
});

export default router;