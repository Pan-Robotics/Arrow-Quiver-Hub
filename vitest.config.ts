import { defineConfig } from "vitest/config";
import path from "path";

export default defineConfig({
  root: path.resolve(import.meta.dirname),
  // Mirror the path aliases from vite.config.ts so server tests that import
  // modules using "@shared/..." / "@/..." resolve correctly under Vitest.
  resolve: {
    alias: {
      "@": path.resolve(import.meta.dirname, "client", "src"),
      "@shared": path.resolve(import.meta.dirname, "shared"),
    },
  },
  test: {
    environment: "node",
    include: ["server/**/*.test.ts", "server/**/*.spec.ts"],
    // The companion-* suites exercise the Raspberry Pi side (bash installers,
    // systemd units, the Pi's Python services) and need a Linux userland; they
    // run on Linux (and in the Linux release job) whatever OS the Hub runs on.
    // On a Windows Hub machine, `pnpm test` covers the Hub itself.
    exclude:
      process.platform === "win32"
        ? ["**/node_modules/**", "server/companion-*.test.ts"]
        : ["**/node_modules/**"],
  },
});
