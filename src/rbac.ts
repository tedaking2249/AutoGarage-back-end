import type { Role } from "./middleware/auth";

// Who may do what. Every route uses one of these groups.
export const ADMIN: Role[] = ["OWNER", "MANAGER"];
export const FRONT: Role[] = ["OWNER", "MANAGER", "RECEPTIONIST"]; // service advisors
export const STORE: Role[] = ["OWNER", "MANAGER", "STOREKEEPER"]; // stock and cost prices

export const MECHANIC_STATUSES: string[] = ["IN_PROGRESS", "WAITING_PARTS", "QUALITY_CHECK", "READY"];

export const can = (roles: Role[], role: Role) => roles.includes(role);