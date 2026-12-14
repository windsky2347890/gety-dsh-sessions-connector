// Packages the connector as the two assets a GitHub Release needs:
//   release/manifest.json          — byte-for-byte copy of ./manifest.json
//   release/<id>-<version>.zip     — connector root at the zip root (deflate)
//
// Usage: node tools/package.mjs [--tag v0.1.0]
// Requires esbuild to build dist/main.js first (npm i).
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { deflateRawSync } from "node:zlib";
import { dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const releaseDir = join(root, "release");
/** Half-open DOS epoch used for every zip entry, so builds are reproducible. */
const DOS_EPOCH = new Date(1980, 0, 1, 0, 0, 0);

const manifestPath = join(root, "manifest.json");
const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
const { id, version } = manifest;

// Guard against a package-lock that drifts from package.json: `npm ci` still
// installs, but the lock would ship a stale name/version to anyone cloning the
// repo. Regenerate with: npm install --package-lock-only
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const lockPath = join(root, "package-lock.json");
if (existsSync(lockPath)) {
  const lock = JSON.parse(readFileSync(lockPath, "utf8"));
  if (!lock || typeof lock !== "object" || Array.isArray(lock)) {
    console.error(
      "✗ package-lock.json is not an object — run: npm install --package-lock-only",
    );
    process.exit(1);
  }
  const self = lock.packages?.[""] ?? {};
  const pairs = [
    [lock.name, pkg.name, "package-lock.json name"],
    [lock.version, pkg.version, "package-lock.json version"],
    [self.name, pkg.name, 'package-lock.json packages[""].name'],
    [self.version, pkg.version, 'package-lock.json packages[""].version'],
  ];
  for (const [got, want, label] of pairs) {
    if (got !== want) {
      console.error(
        `✗ ${label} is ${got}, package.json has ${want} — ` +
          `run: npm install --package-lock-only`,
      );
      process.exit(1);
    }
  }
}

// Optional --tag check: the release tag is the version, optionally v-prefixed.
const tagIndex = process.argv.indexOf("--tag");
if (tagIndex !== -1) {
  const tag = process.argv[tagIndex + 1];
  const stripped = String(tag).replace(/^v/, "");
  if (stripped !== version) {
    console.error(`tag ${tag} does not match manifest version ${version}`);
    process.exit(1);
  }
}

// 1. Build the entry.
const esbuildCandidates = [
  join(root, "node_modules", "@esbuild", "win32-x64", "esbuild.exe"),
  join(root, "node_modules", "@esbuild", "linux-x64", "bin", "esbuild"),
  join(root, "node_modules", "@esbuild", "darwin-arm64", "bin", "esbuild"),
  join(root, "node_modules", "@esbuild", "darwin-x64", "bin", "esbuild"),
];
let esbuild = esbuildCandidates.find((p) => existsSync(p));
if (!esbuild) {
  // Fall back to the JS launcher, which resolves the right platform binary.
  const launcher = join(root, "node_modules", "esbuild", "bin", "esbuild");
  if (existsSync(launcher)) esbuild = launcher;
}
if (!esbuild) {
  console.error("esbuild not installed; run: npm i");
  process.exit(1);
}
const isWindowsBinary = esbuild.endsWith(".exe");
const build = spawnSync(isWindowsBinary ? esbuild : process.execPath, [
  ...(isWindowsBinary ? [] : [esbuild]),
  join(root, "src", "main.ts"),
  "--bundle",
  "--format=esm",
  "--platform=neutral",
  `--outfile=${join(root, "dist", "main.js")}`,
  "--external:@gety-ai/connector-sdk",
  "--log-level=warning",
], { stdio: "inherit" });
if (build.status !== 0) process.exit(build.status ?? 1);

// 2. Collect runtime files: entry, icon, manifest and docs.
const files = [
  "manifest.json",
  "dist/main.js",
  "assets/icon.svg",
  "CHANGELOG.md",
  "LICENSE",
  "README.md",
];
const entries = files.map((rel) => {
  const abs = join(root, rel);
  if (!existsSync(abs)) {
    console.error(`missing runtime file: ${rel}`);
    process.exit(1);
  }
  const data = readFileSync(abs);
  // Fixed timestamp: the same sources must produce a byte-identical zip, or a
  // release cannot be reproduced or compared by hash. 1980-01-01 is the DOS
  // epoch and the earliest value the format can store.
  return { name: rel.replaceAll("\\", "/"), data, mtime: DOS_EPOCH };
});

// 3. ZIP writer (deflate, no extra fields).
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function dosTime(date) {
  const time = (date.getHours() << 11) | (date.getMinutes() << 5) |
    (date.getSeconds() >> 1);
  const day = ((date.getFullYear() - 1980) << 9) |
    ((date.getMonth() + 1) << 5) | date.getDate();
  return { time, day };
}

const chunks = [];
const central = [];
let offset = 0;
for (const entry of entries) {
  const name = Buffer.from(entry.name, "utf8");
  const compressed = deflateRawSync(entry.data, { level: 9 });
  const crc = crc32(entry.data);
  const { time, day } = dosTime(entry.mtime);

  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(0x0800, 6); // UTF-8 names
  local.writeUInt16LE(8, 8);
  local.writeUInt16LE(time, 10);
  local.writeUInt16LE(day, 12);
  local.writeUInt32LE(crc, 14);
  local.writeUInt32LE(compressed.length, 18);
  local.writeUInt32LE(entry.data.length, 22);
  local.writeUInt16LE(name.length, 26);
  local.writeUInt16LE(0, 28);
  chunks.push(local, name, compressed);

  const cd = Buffer.alloc(46);
  cd.writeUInt32LE(0x02014b50, 0);
  cd.writeUInt16LE(20, 4);
  cd.writeUInt16LE(20, 6);
  cd.writeUInt16LE(0x0800, 8);
  cd.writeUInt16LE(8, 10);
  cd.writeUInt16LE(time, 12);
  cd.writeUInt16LE(day, 14);
  cd.writeUInt32LE(crc, 16);
  cd.writeUInt32LE(compressed.length, 20);
  cd.writeUInt32LE(entry.data.length, 24);
  cd.writeUInt16LE(name.length, 28);
  cd.writeUInt16LE(0, 30);
  cd.writeUInt16LE(0, 32);
  cd.writeUInt16LE(0, 34);
  cd.writeUInt16LE(0, 36);
  cd.writeUInt32LE(0, 38);
  cd.writeUInt32LE(offset, 42);
  central.push(cd, name);

  offset += local.length + name.length + compressed.length;
}

const centralBuf = Buffer.concat(central);
const eocd = Buffer.alloc(22);
eocd.writeUInt32LE(0x06054b50, 0);
eocd.writeUInt16LE(0, 4);
eocd.writeUInt16LE(0, 6);
eocd.writeUInt16LE(entries.length, 8);
eocd.writeUInt16LE(entries.length, 10);
eocd.writeUInt32LE(centralBuf.length, 12);
eocd.writeUInt32LE(offset, 16);
eocd.writeUInt16LE(0, 20);

mkdirSync(releaseDir, { recursive: true });
writeFileSync(
  join(releaseDir, `${id}-${version}.zip`),
  Buffer.concat([...chunks, centralBuf, eocd]),
);
// The manifest asset must be byte-identical to the manifest inside the zip.
writeFileSync(join(releaseDir, "manifest.json"), readFileSync(manifestPath));

// 4. Report what a release would contain.
const zipBytes = readFileSync(join(releaseDir, `${id}-${version}.zip`)).length;
console.log(
  `release/manifest.json          ${readFileSync(manifestPath).length} bytes`,
);
console.log(`release/${id}-${version}.zip   ${zipBytes} bytes`);
for (const entry of entries) {
  console.log(`  ${entry.name.padEnd(20)} ${entry.data.length} bytes`);
}
console.log(`id=${id} version=${version} files=${entries.length}`);
