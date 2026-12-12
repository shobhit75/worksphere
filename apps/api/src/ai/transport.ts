import { aiEnv } from "./env";
import { AiPrincipal, mintServiceToken } from "./serviceToken";

/** One function is the whole boundary to the Python service, so tests can swap it for a fake. */
export type AiTransport = (p: AiPrincipal, method: "GET" | "POST", path: string, body: unknown, signal?: AbortSignal) => Promise<Response>;

export const httpTransport: AiTransport = async (p, method, path, body, signal) => {
  const timeout = AbortSignal.timeout(aiEnv.timeoutMs);
  return fetch(`${aiEnv.serviceUrl}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${mintServiceToken(p)}`,
      "content-type": "application/json",
      "x-correlation-id": p.correlationId,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
};

let transport: AiTransport = httpTransport;
export const getTransport = () => transport;
export function setTransport(t: AiTransport | null) {
  transport = t || httpTransport;
}
