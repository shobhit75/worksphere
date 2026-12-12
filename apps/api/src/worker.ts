import { migrate } from "./migrate";
import { startWorkers, pollOutboxForever } from "./jobs";

async function main() {
  await migrate();
  const workers = startWorkers();
  workers.forEach((w) => {
    w.on("failed", (job, err) => {
      console.error("job_failed", w.name, job?.id, err.message);
    });
    w.on("completed", (job) => {
      console.log("job_completed", w.name, job.id);
    });
  });
  console.log("workers started");
  await pollOutboxForever();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
