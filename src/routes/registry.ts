import { Router } from "express";
import { z } from "zod";
import { prisma } from "../db";
import { requireAuth, requireRole } from "../middleware/auth";
import { FRONT } from "../rbac";

const router = Router();
router.use(requireAuth);
const front = requireRole(...FRONT);
const plateOf = (p: string) => p.toUpperCase().replace(/\s/g, "");

const vehicleFields = {
  make: z.string().optional(),
  model: z.string().optional(),
  year: z.number().int().optional(),
  vin: z.string().optional(),
  color: z.string().optional(),
  fuelType: z.string().optional(),
  transmission: z.string().optional(),
  engineCapacity: z.string().optional(),
  engineNumber: z.string().optional(),
  mileage: z.number().int().nonnegative().optional(),
};

const customerFields = {
  phone2: z.string().optional(),
  email: z.string().email().optional(),
  address: z.string().optional(),
  customerType: z.enum(["INDIVIDUAL", "CORPORATE"]).optional(),
};

router.post("/customers", front, async (req, res) => {
  const parsed = z.object({
    name: z.string().min(2),
    phone: z.string().min(5),
    telegramChatId: z.string().optional(),
    ...customerFields,
    vehicle: z.object({ plate: z.string().min(2), ...vehicleFields }).optional(),
  }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });

  const garageId = req.user!.garageId;
  const { vehicle, ...c } = parsed.data;
  try {
    const customer = await prisma.customer.create({
      data: {
        ...c,
        garageId,
        vehicles: vehicle ? { create: { ...vehicle, plate: plateOf(vehicle.plate), garageId } } : undefined,
      },
      include: { vehicles: true },
    });
    res.status(201).json(customer);
  } catch {
    res.status(409).json({ error: "Phone or plate already exists in this garage" });
  }
});

router.get("/customers", front, async (req, res) => {
  const q = String(req.query.q ?? "").trim();
  const type = String(req.query.type ?? "");
  const customers = await prisma.customer.findMany({
    where: {
      garageId: req.user!.garageId,
      ...(type === "INDIVIDUAL" || type === "CORPORATE" ? { customerType: type } : {}),
      ...(q
        ? {
            OR: [
              { name: { contains: q, mode: "insensitive" as const } },
              { phone: { contains: q } },
              { phone2: { contains: q } },
              { vehicles: { some: { plate: { contains: plateOf(q) } } } },
            ],
          }
        : {}),
    },
    include: { vehicles: true, _count: { select: { jobCards: true } } },
    orderBy: { createdAt: "desc" },
    take: 200,
  });
  res.json(customers);
});

// Customer with vehicles, recent jobs and billing totals
router.get("/customers/:id", front, async (req, res) => {
  const garageId = req.user!.garageId;
  const c = await prisma.customer.findFirst({
    where: { id: req.params.id as string, garageId },
    include: {
      vehicles: true,
      _count: { select: { jobCards: true } },
      jobCards: { orderBy: { openedAt: "desc" }, take: 30, include: { vehicle: true } },
    },
  });
  if (!c) return res.status(404).json({ error: "Customer not found" });

  const invoices = await prisma.invoice.findMany({
    where: { jobCard: { customerId: c.id, garageId } },
    select: { total: true, payments: { select: { amount: true } } },
  });
  const billed = invoices.reduce((s, i) => s + Number(i.total), 0);
  const paid = invoices.reduce((s, i) => s + i.payments.reduce((a, p) => a + Number(p.amount), 0), 0);
  res.json({ ...c, finance: { billed, paid, outstanding: billed - paid, jobs: c._count.jobCards } });
});

router.patch("/customers/:id", front, async (req, res) => {
  const parsed = z.object({
    name: z.string().min(2).optional(),
    phone: z.string().min(5).optional(),
    phone2: z.string().nullable().optional(),
    email: z.string().email().nullable().optional(),
    address: z.string().nullable().optional(),
    customerType: z.enum(["INDIVIDUAL", "CORPORATE"]).optional(),
    telegramChatId: z.string().nullable().optional(),
  }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });

  const c = await prisma.customer.findFirst({ where: { id: req.params.id as string, garageId: req.user!.garageId } });
  if (!c) return res.status(404).json({ error: "Customer not found" });
  try {
    res.json(await prisma.customer.update({ where: { id: c.id }, data: parsed.data }));
  } catch {
    res.status(409).json({ error: "Another customer already has that phone number" });
  }
});

router.post("/customers/:id/vehicles", front, async (req, res) => {
  const parsed = z.object({ plate: z.string().min(2), ...vehicleFields }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });

  const garageId = req.user!.garageId;
  const c = await prisma.customer.findFirst({ where: { id: req.params.id as string, garageId } });
  if (!c) return res.status(404).json({ error: "Customer not found" });
  try {
    const v = await prisma.vehicle.create({
      data: { ...parsed.data, plate: plateOf(parsed.data.plate), garageId, customerId: c.id },
    });
    res.status(201).json(v);
  } catch {
    res.status(409).json({ error: "That plate already exists in this garage" });
  }
});

// Vehicle lifecycle profile: details, owner, full service history, pending reminders
router.get("/vehicles/:id", front, async (req, res) => {
  const v = await prisma.vehicle.findFirst({
    where: { id: req.params.id as string, garageId: req.user!.garageId },
    include: {
      customer: true,
      jobCards: {
        orderBy: { openedAt: "desc" },
        include: {
          mechanic: { select: { name: true } },
          tasks: true,
          parts: {
            where: { status: "ISSUED" },
            select: { id: true, qty: true, unitPrice: true, part: { select: { name: true } } },
          },
          invoice: { select: { id: true, total: true, payments: { select: { amount: true } } } },
        },
      },
      reminders: { where: { status: "PENDING" }, orderBy: { dueDate: "asc" } },
    },
  });
  if (!v) return res.status(404).json({ error: "Vehicle not found" });

  const jobCards = v.jobCards.map(({ invoice, ...j }) => {
    const paid = invoice ? invoice.payments.reduce((s, p) => s + Number(p.amount), 0) : 0;
    return {
      ...j,
      invoiceId: invoice?.id ?? null,
      total: invoice ? Number(invoice.total) : null,
      balance: invoice ? Number(invoice.total) - paid : null,
    };
  });
  res.json({ ...v, jobCards });
});

router.patch("/vehicles/:id", front, async (req, res) => {
  const parsed = z.object(vehicleFields).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });

  const v = await prisma.vehicle.findFirst({ where: { id: req.params.id as string, garageId: req.user!.garageId } });
  if (!v) return res.status(404).json({ error: "Vehicle not found" });
  res.json(await prisma.vehicle.update({ where: { id: v.id }, data: parsed.data }));
});

// Full search with service history (used by the New job panel)
router.get("/search", front, async (req, res) => {
  const q = String(req.query.q ?? "").trim();
  if (q.length < 3) return res.status(400).json({ error: "Type at least 3 characters" });

  const vehicles = await prisma.vehicle.findMany({
    where: {
      garageId: req.user!.garageId,
      OR: [
        { plate: { contains: plateOf(q) } },
        { vin: { contains: q, mode: "insensitive" as const } },
        { customer: { phone: { contains: q } } },
        { customer: { phone2: { contains: q } } },
      ],
    },
    include: {
      customer: true,
      jobCards: {
        orderBy: { openedAt: "desc" },
        take: 10,
        include: {
          tasks: true,
          parts: {
            where: { status: "ISSUED" },
            select: { id: true, qty: true, unitPrice: true, status: true, part: { select: { name: true } } },
          },
        },
      },
    },
    take: 20,
  });
  res.json(vehicles);
});

// Lightweight search for the navbar: plate, VIN, phone numbers and names
router.get("/search/quick", front, async (req, res) => {
  const q = String(req.query.q ?? "").trim();
  if (q.length < 2) return res.json({ vehicles: [], customers: [] });
  const garageId = req.user!.garageId;

  const [vehicles, customers] = await Promise.all([
    prisma.vehicle.findMany({
      where: {
        garageId,
        OR: [
          { plate: { contains: plateOf(q) } },
          { vin: { contains: q, mode: "insensitive" as const } },
          { customer: { phone: { contains: q } } },
          { customer: { phone2: { contains: q } } },
          { customer: { name: { contains: q, mode: "insensitive" as const } } },
        ],
      },
      select: {
        id: true, plate: true, make: true, model: true, vin: true,
        customer: { select: { id: true, name: true, phone: true } },
      },
      take: 8,
    }),
    prisma.customer.findMany({
      where: {
        garageId,
        OR: [
          { name: { contains: q, mode: "insensitive" as const } },
          { phone: { contains: q } },
          { phone2: { contains: q } },
        ],
      },
      select: { id: true, name: true, phone: true, customerType: true, _count: { select: { vehicles: true } } },
      take: 5,
    }),
  ]);
  res.json({ vehicles, customers });
});

export default router;