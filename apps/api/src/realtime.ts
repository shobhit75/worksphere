import { Server } from "socket.io";
import http from "http";
import jwt from "jsonwebtoken";
import { env } from "./env";
import { connection } from "./queue";

export function attachRealtime(server: http.Server) {
  const io = new Server(server, {
    cors: { origin: env.webOrigin, credentials: true },
  });

  io.use((socket, next) => {
    const token = socket.handshake.auth?.token || socket.handshake.headers.authorization?.toString().replace("Bearer ", "");
    if (!token) return next(new Error("unauthenticated"));
    try {
      const payload = jwt.verify(token, env.accessSecret) as { org?: string; sub: string };
      socket.data.org = payload.org;
      socket.data.sub = payload.sub;
      next();
    } catch {
      next(new Error("unauthenticated"));
    }
  });

  io.on("connection", (socket) => {
    if (socket.data.org) socket.join(`org:${socket.data.org}`);
  });

  const sub = connection.duplicate();
  sub.subscribe("atlas.events").then(() => {
    sub.on("message", (_channel, message) => {
      try {
        const event = JSON.parse(message);
        if (event.organisationId) io.to(`org:${event.organisationId}`).emit(event.type, event.payload);
      } catch {
        // ignore malformed
      }
    });
  });

  return io;
}

export async function publishRealtime(organisationId: string, type: string, payload: unknown) {
  await connection.publish("atlas.events", JSON.stringify({ organisationId, type, payload }));
}
