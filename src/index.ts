import "dotenv/config";
import express from "express";
import cors from "cors";
import authRoutes from "./routes/auth";
import customerRoutes from "./routes/customers";
import jobRoutes from "./routes/jobs";
import partRoutes from "./routes/parts";
import billingRoutes from "./routes/billing";

const app = express();
app.use(cors({ origin: "http://localhost:5173" }));
app.use(express.json());

app.get("/api/health", (_req, res) => res.json({ ok: true }));
app.use("/api/auth", authRoutes);
app.use("/api", customerRoutes);
app.use("/api/jobs", jobRoutes);
app.use("/api/parts", partRoutes);
app.use("/api", billingRoutes);

const port = Number(process.env.PORT) || 4000;
app.listen(port, () => console.log(`API running on http://localhost:${port}`));
