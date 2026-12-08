import { Request, Response, NextFunction } from "express";
import jwt from "jsonwebtoken";

export type Role = "OWNER" | "MANAGER" | "STOREKEEPER" | "MECHANIC" | "RECEPTIONIST";
export interface AuthUser { userId: string; garageId: string; role: Role }

declare global {
  namespace Express {
    interface Request { user?: AuthUser }
  }
}

export function signToken(u: AuthUser) {
  return jwt.sign(u, process.env.JWT_SECRET as string, { expiresIn: "12h" });
}

export function requireAuth(req: Request, res: Response, next: NextFunction) {
  const header = req.headers.authorization;
  if (!header?.startsWith("Bearer ")) return res.status(401).json({ error: "Missing token" });
  try {
    req.user = jwt.verify(header.slice(7), process.env.JWT_SECRET as string) as AuthUser;
    next();
  } catch {
    res.status(401).json({ error: "Invalid or expired token" });
  }
}

export function requireRole(...roles: Role[]) {
  return (req: Request, res: Response, next: NextFunction) => {
    if (!req.user || !roles.includes(req.user.role)) {
      return res.status(403).json({ error: "Not allowed" });
    }
    next();
  };
}
