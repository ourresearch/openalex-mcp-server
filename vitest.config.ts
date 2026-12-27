import { defineConfig } from "vitest/config";

// The Worker bundles the docs as text (wrangler.jsonc `rules`: **/*.md as Text). Do the same in tests,
// so a test can import server.ts and drive the tools through an MCP client (oxjob #1509).
export default defineConfig({
  plugins: [
    {
      name: "markdown-as-text",
      transform(code, id) {
        if (id.endsWith(".md")) return { code: `export default ${JSON.stringify(code)};`, map: null };
      },
    },
  ],
  test: {
    // test/concurrentGrants.test.ts runs the real OAuth library (#4117): load it through Vite, so that test's mock of
    // cloudflare:workers reaches it. Other tests mock the whole library, as before.
    server: { deps: { inline: ["@cloudflare/workers-oauth-provider"] } },
  },
});
