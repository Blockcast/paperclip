import { existsSync } from "node:fs";
import { expect, it } from "vitest";
import appConfig from "./vite.config";
import qaConfig from "./vite.qa.config.mjs";

// No CI job starts the QA dev server, so nothing else notices when its config falls behind vite.config.ts.
it("keeps the aliases and the prebundle target of vite.config.ts", () => {
  const app = appConfig({ command: "serve", mode: "development" });

  expect(existsSync(qaConfig.resolve.alias.lexical)).toBe(true);
  expect(qaConfig.resolve.alias).toEqual(app.resolve.alias);
  expect(qaConfig.optimizeDeps).toEqual(app.optimizeDeps);
});
