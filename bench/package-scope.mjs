// Benchmark for `getPackageScope`: cold (first call per file) and warm (cached) lookups,
// compared with a plain `readFileSync` + `JSON.parse` lookup of the nearest package.json.
//
// Usage:
//   pnpm build
//   node bench/package-scope.mjs [node_modules dir] [--runs 5] [--limit 300]
//
// The default node_modules dir is this repo's. Entry files of every installed package are
// collected first, then each variant runs in a fresh process `--runs` times (median shown).

import { execFileSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const self = fileURLToPath(import.meta.url);
const args = process.argv.slice(2);

if (args[0] === "--child") {
  child(args[1], args[2]);
} else {
  main();
}

function main() {
  const flag = (name, fallback) => {
    const i = args.indexOf(name);
    return i === -1 ? fallback : Number(args.splice(i, 2)[1]);
  };
  const runs = flag("--runs", 5);
  const limit = flag("--limit", 300);
  const root = resolve(args[0] || join(dirname(self), "../node_modules"));

  const paths = collectEntries(root).slice(0, limit);
  if (paths.length === 0) {
    throw new Error(`No package entry files found in ${root}`);
  }
  const list = join(tmpdir(), `exsolve-bench-${process.pid}.txt`);
  writeFileSync(list, paths.join("\n"));
  console.log(`${paths.length} entry files from ${root}, ${runs} runs per variant (median)\n`);

  const rows = [];
  for (const variant of ["exsolve", "baseline"]) {
    const results = [];
    for (let i = 0; i < runs; i++) {
      results.push(JSON.parse(execFileSync(process.execPath, [self, "--child", variant, list])));
    }
    const median = (key) => results.map((r) => r[key]).sort((a, b) => a - b)[runs >> 1];
    rows.push({
      variant,
      "cold (ms)": median("cold").toFixed(2),
      "warm (ms)": median("warm").toFixed(2),
      "import (ms)": median("import").toFixed(2),
    });
  }
  rmSync(list);
  console.table(rows);
}

async function child(variant, list) {
  const paths = readFileSync(list, "utf8").split("\n");
  let t = performance.now();
  const getScope =
    variant === "exsolve"
      ? (await import("../dist/index.mjs")).getPackageScope
      : baselineScope(new Map());
  const importTime = performance.now() - t;

  let types = 0;
  t = performance.now();
  for (const p of paths) types += getScope(p)?.type === "module" ? 1 : 0;
  const cold = performance.now() - t;

  t = performance.now();
  for (const p of paths) types += getScope(p)?.type === "module" ? 1 : 0;
  const warm = performance.now() - t;

  process.stdout.write(JSON.stringify({ cold, warm, import: importTime, types }));
}

// Nearest package.json, stopping at `node_modules`, with a per-directory cache (misses included)
function baselineScope(cache) {
  return (file) => {
    const visited = [];
    let dir = dirname(file);
    let result;
    while (true) {
      if (cache.has(dir)) {
        result = cache.get(dir);
        break;
      }
      visited.push(dir);
      if (dir.endsWith(`${sep}node_modules`)) {
        result = undefined;
        break;
      }
      let json;
      try {
        json = readFileSync(join(dir, "package.json"), "utf8");
      } catch {}
      if (json !== undefined) {
        result = { dir, ...JSON.parse(json) };
        break;
      }
      const parent = dirname(dir);
      if (parent === dir) {
        result = undefined;
        break;
      }
      dir = parent;
    }
    for (const d of visited) cache.set(d, result);
    return result;
  };
}

// One existing `.js`/`.mjs`/`.cjs` entry file per installed package
function collectEntries(root) {
  const pnpm = join(root, ".pnpm");
  const packageDirs = existsSync(pnpm)
    ? readdirSync(pnpm).flatMap((id) => listPackages(join(pnpm, id, "node_modules")))
    : listPackages(root);
  const entries = new Set();
  for (const dir of packageDirs) {
    const entry = findEntry(dir);
    if (entry) entries.add(entry);
  }
  return [...entries].sort();
}

function listPackages(nodeModules) {
  if (!existsSync(nodeModules)) return [];
  // In a pnpm store dir, dependencies are symlinks next to the package itself
  return readdirSync(nodeModules)
    .filter((name) => !name.startsWith("."))
    .flatMap((name) =>
      name.startsWith("@")
        ? readdirSync(join(nodeModules, name)).map((sub) => join(nodeModules, name, sub))
        : [join(nodeModules, name)],
    )
    .filter((dir) => !lstatSync(dir).isSymbolicLink() && existsSync(join(dir, "package.json")));
}

function findEntry(dir) {
  let pkg;
  try {
    pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
  } catch {
    return;
  }
  const exp = pkg.exports;
  const dot =
    typeof exp === "string"
      ? exp
      : (exp?.["."] ?? (exp && !Object.keys(exp)[0]?.startsWith(".") ? exp : undefined));
  const candidates = [...strings(dot), pkg.module, pkg.main, "index.js"];
  for (const candidate of candidates) {
    if (typeof candidate !== "string") continue;
    const file = resolve(dir, candidate);
    if (/\.[cm]?js$/.test(file) && existsSync(file) && statSync(file).isFile()) return file;
  }
}

// All string targets of an exports value, in order (`types` targets are skipped by extension)
function strings(value) {
  if (typeof value === "string") return [value];
  if (value && typeof value === "object") return Object.values(value).flatMap(strings);
  return [];
}
