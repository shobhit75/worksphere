import { Request } from "express";
import { Role } from "./rbac";

export type AuthUser = {
  id: string;
  email: string;
  name: string;
  is_platform_admin: boolean;
  organisationId: string | null;
  orgRole: Role | null;
  role: Role;
};

export type AuthedRequest = Request & { user?: AuthUser };
