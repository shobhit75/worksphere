import { Router } from "express";

/**
 * Express 4 does not catch rejected promises from async handlers: a thrown ZodError or DB error would leave the request
 * hanging. This router wraps every handler so failures reach the app-level error middleware (safe, structured response).
 */
export function asyncRouter(): Router {
  const router = Router();
  const guarded = (fn: any) => (req: any, res: any, next: any) => Promise.resolve(fn(req, res, next)).catch(next);
  for (const method of ["get", "post", "delete", "patch", "put"] as const) {
    const original = (router as any)[method].bind(router);
    (router as any)[method] = (path: string, ...handlers: any[]) => original(path, ...handlers.map(guarded));
  }
  return router;
}
