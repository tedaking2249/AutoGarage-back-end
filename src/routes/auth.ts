import { Router } from "express";
import bcrypt from "bcryptjs";
import { z } from "zod";
import { prisma } from "../db";
import { signToken } from "../middleware/auth";

const router = Router();

const registerSchema = z.object({
  garageName: z.string().min(2),
  businessType: z.enum(["GARAGE", "DEALERSHIP", "BOTH"]).default("GARAGE"),
  name: z.string().min(2),
  email: z.string().email(),
  password: z.string().min(8),
});

// Creates a new garage, its owner account and its main warehouse
router.post("/register", async (req, res) => {
  const parsed = registerSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });
  const d = parsed.data;

  const exists = await prisma.user.findUnique({ where: { email: d.email } });
  if (exists) return res.status(409).json({ error: "Email already registered" });

  const passwordHash = await bcrypt.hash(d.password, 10);
  const garage = await prisma.garage.create({
    data: {
      name: d.garageName,
      businessType: d.businessType,
      users: { create: { name: d.name, email: d.email, passwordHash, role: "OWNER" } },
      warehouses: { create: { name: "Main warehouse", isDefault: true } },
    },
    include: { users: true },
  });
  const user = garage.users[0];
  const token = signToken({ userId: user.id, garageId: garage.id, role: "OWNER" });
  res.status(201).json({ token, garage: { id: garage.id, name: garage.name } });
});

router.post("/login", async (req, res) => {
  const parsed = z.object({ email: z.string().email(), password: z.string() }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Invalid input" });

  const user = await prisma.user.findUnique({ where: { email: parsed.data.email } });
  if (!user || !user.active || !(await bcrypt.compare(parsed.data.password, user.passwordHash))) {
    return res.status(401).json({ error: "Wrong email or password" });
  }
  const token = signToken({ userId: user.id, garageId: user.garageId, role: user.role });
  res.json({ token, user: { id: user.id, name: user.name, role: user.role } });
});

export default router;