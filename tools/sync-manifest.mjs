// Writes package.json's npm-facing fields from manifest.json, which is the
// single source of truth. `gety` is the complete manifest (Gety does not read
// manifest.json from an npm package), so the two can never drift.
//
// Usage: node tools/sync-manifest.mjs [--check]
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const manifest = JSON.parse(readFileSync(join(root, "manifest.json"), "utf8"));

const target = join(root, "package.json");
const existing = existsSync(target)
  ? JSON.parse(readFileSync(target, "utf8"))
  : {};

const packageJson = {
  ...existing,
  name: "gety-dsh-sessions-connector",
  version: manifest.version,
  description: manifest.description,
  license: "MIT",
  homepage:
    "https://github.com/windsky2347890/gety-dsh-sessions-connector#readme",
  type: "module",
  dependencies: {
    fzstd: "^0.1.1",
    ...(existing.dependencies ?? {}),
  },
  devDependencies: {
    esbuild: "^0.28.2",
    ...(existing.devDependencies ?? {}),
  },
  scripts: {
    ...(existing.scripts ?? {}),
    build: "node tools/package.mjs",
    test: "deno test -A tests/",
    verify:
      "node tools/sync-manifest.mjs --check && deno fmt --check && deno lint && deno check src/main.ts tests/parse_test.ts && deno test -A tests/ && node tools/package.mjs",
  },
  files: [
    "manifest.json",
    "dist/main.js",
    "assets/icon.svg",
    "CHANGELOG.md",
    "LICENSE",
    "README.md",
  ],
  gety: manifest,
};

const next = JSON.stringify(packageJson, null, 2) + "\n";

if (process.argv.includes("--check")) {
  const current = existsSync(target) ? readFileSync(target, "utf8") : "";
  if (current !== next) {
    console.error(
      "package.json is out of sync with manifest.json; run: node tools/sync-manifest.mjs",
    );
    process.exit(1);
  }
  console.log("package.json in sync");
} else {
  writeFileSync(target, next);
  console.log(
    `package.json written (version=${manifest.version}, gety.version=${
      manifest.gety?.version ?? manifest.version
    })`,
  );
}
