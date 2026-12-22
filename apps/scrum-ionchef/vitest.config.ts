import { defineConfig } from "vitest/config";

// Separate from vite.config.ts: the unit tests need neither React nor Tailwind.
export default defineConfig({
  test: {
    environment: "node",
    include: ["src/**/*.test.ts", "api/**/*.test.ts"],
  },
});
