import { Queue, QueueEvents } from "bullmq";
import IORedis from "ioredis";
import { env } from "./env";

export const connection = new IORedis(env.redisUrl, { maxRetriesPerRequest: null });

const queues = new Map<string, Queue>();

export function getQueue(name: string) {
  let q = queues.get(name);
  if (!q) {
    q = new Queue(name, {
      connection,
      defaultJobOptions: {
        attempts: 5,
        backoff: { type: "exponential", delay: 2000 },
        removeOnComplete: 1000,
        removeOnFail: 5000,
      },
    });
    queues.set(name, q);
  }
  return q;
}

export async function enqueue(name: string, data: unknown, opts?: { jobId?: string }) {
  try {
    return await getQueue(name).add(name, data as object, {
      jobId: opts?.jobId,
    });
  } catch (err) {
    console.warn("enqueue_failed", name, err);
    return null;
  }
}

export function queueEvents(name: string) {
  return new QueueEvents(name, { connection });
}
