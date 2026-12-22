import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
const read = (file) => fs.readFileSync(path.join(repoRoot, file), "utf8");

const launchers = {
  "gh wrapper": read("docker/github-wrappers/gh"),
  "git wrapper": read("docker/github-wrappers/git"),
  "github-mcp-server wrapper": read("docker/github-wrappers/github-mcp-server"),
  "image pre-push hook": read("docker/github-hooks/pre-push"),
  "chart-seeded pre-push hook": read("deploy/helm/paperclip/templates/statefulset.yaml")
    .match(/^\s*(exec \/usr\/local\/bin\/node .*--pre-push-hook .*)$/m)[1],
};

for (const [name, body] of Object.entries(launchers)) {
  test(`${name}: node leaves the caller's arguments to the runtime`, () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "launcher-node-argv-"));
    const probe = path.join(dir, "probe.cjs");
    const envFile = path.join(dir, "vars.env");
    fs.writeFileSync(
      probe,
      "console.log(JSON.stringify({ argv: process.argv.slice(2), title: process.title }));\n",
    );
    fs.writeFileSync(envFile, "NODE_OPTIONS=--title=from-env-file\n");

    // An inherited NODE_OPTIONS wins over the file's, which would pass this test vacuously.
    const { NODE_OPTIONS: _inherited, ...env } = process.env;
    const script = body
      .replace("/usr/local/libexec/paperclip/bin/paperclip-github-token-env ", "")
      .replace("/usr/local/bin/node", process.execPath)
      .replace(/\/opt\/paperclip-bundled-adapters\/\S+-egress-runtime\.js/, probe);
    for (const args of [[`--env-file=${envFile}`], ["--env-file", envFile], [`--env-file-if-exists=${envFile}`]]) {
      const result = spawnSync("sh", ["-c", script, "sh", ...args], { encoding: "utf8", env });
      assert.equal(result.status, 0, result.stderr);
      const seen = JSON.parse(result.stdout);
      assert.deepEqual(seen.argv.slice(-args.length), args);
      assert.notEqual(seen.title, "from-env-file", `node acted on ${args.join(" ")}`);
    }
  });
}
