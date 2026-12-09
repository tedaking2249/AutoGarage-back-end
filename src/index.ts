import "dotenv/config";
import express from "express";
import cors from "cors";
import authRoutes from "./routes/auth";
import jobRoutes from "./routes/jobs";
import partRoutes from "./routes/parts";
import billingRoutes from "./routes/billing";
import teamRoutes from "./routes/team";
import registryRoutes from "./routes/registry";
import stockRoutes from "./routes/stock";
import dealerRoutes from "./routes/dealer";
import reminderRoutes from "./routes/reminders";
import appointmentRoutes from "./routes/appointments";
import technicianRoutes from "./routes/technicians";
import timeRoutes from "./routes/time";
import { requireAuth, requireRole } from "./middleware/auth";
import { FRONT } from "./rbac";
import { startBot, startScheduler } from "./services/telegram";

const app = express();
app.use(cors({ origin: "http://localhost:5173" }));
app.use(express.json({ limit: "3mb" }));

app.get("/api/health", (_req, res) => res.json({ ok: true }));
app.use("/api/auth", authRoutes);
app.use(["/api/reminders", "/api/telegram"], requireAuth, requireRole(...FRONT));
app.use("/api/jobs", jobRoutes);
app.use("/api/parts", partRoutes);
app.use("/api", registryRoutes);
app.use("/api", billingRoutes);
app.use("/api", teamRoutes);
app.use("/api", stockRoutes);
app.use("/api", dealerRoutes);
app.use("/api", reminderRoutes);
app.use("/api", appointmentRoutes);
app.use("/api", technicianRoutes);
app.use("/api", timeRoutes);

const port = Number(process.env.PORT) || 4000;
app.listen(port, () => console.log(`API running on http://localhost:${port}`));

void startBot();
startScheduler();