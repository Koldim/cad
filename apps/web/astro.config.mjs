import { defineConfig } from "astro/config";
import react from "@astrojs/react";

function publicHost(): string {
  const raw = process.env.PUBLIC_APP_URL?.trim() || "https://example.com";
  try {
    return new URL(raw).hostname;
  } catch {
    return "example.com";
  }
}

const appHost = publicHost();

export default defineConfig({
  integrations: [react()],
  // Never show Astro Dev Toolbar / badge in operator UI (dev or prod).
  devToolbar: { enabled: false },
  server: {
    host: true,
    port: 4321,
  },
  vite: {
    server: {
      watch: {
        usePolling: true,
      },
    },
    // astro preview (prod Docker) rejects unknown Host unless listed
    preview: {
      allowedHosts: [appHost, `www.${appHost}`, "localhost", "127.0.0.1"],
    },
    optimizeDeps: {
      include: ["@cad/shared"],
    },
    ssr: {
      noExternal: ["@cad/shared"],
    },
  },
});

