import { defineConfig } from "vitest/config";

// DB-backed test files share one database (migrate + seed), so files must not run in parallel.
export default defineConfig({ test: { fileParallelism: false, testTimeout: 20000, hookTimeout: 30000 } });
