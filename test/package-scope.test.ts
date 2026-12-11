import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, it, expect } from "vitest";
import { getPackageScope, resolveModuleURL, createResolver, clearResolveCache } from "../src";

const fixture = new URL("fixture/imports-pkg/", import.meta.url);

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "exsolve-"));
  mkdirSync(join(dir, "src"));
  for (const name of ["a", "b"]) {
    writeFileSync(join(dir, "src", `${name}.mjs`), "");
  }
  return {
    dir,
    file: pathToFileURL(join(dir, "src", "a.mjs")),
    from: pathToFileURL(join(dir, "index.mjs")),
    setTarget: (name: string) =>
      writeFileSync(
        join(dir, "package.json"),
        JSON.stringify({ name, imports: { "#target": `./src/${name}.mjs` } }),
      ),
    [Symbol.dispose]: () => rmSync(dir, { recursive: true, force: true }),
  };
}

describe("getPackageScope", () => {
  it("finds the nearest package.json", () => {
    const dir = fileURLToPath(fixture).replace(/\\/g, "/").replace(/\/$/, "");
    const file = new URL("src/foo.js", fixture);
    for (const input of [file, file.href, fileURLToPath(file), new URL("src/", fixture)]) {
      const scope = getPackageScope(input, { cache: false });
      expect(scope).toMatchObject({
        dir: expect.stringMatching(new RegExp(`${dir}$`, "i")),
        packageJSONPath: expect.stringMatching(new RegExp(`${dir}/package\\.json$`, "i")),
        name: "imports-pkg",
        imports: { "#internal": "./internal.js" },
      });
      expect(Object.keys(scope!).sort()).toEqual(["dir", "imports", "name", "packageJSONPath"]);
    }
  });

  it("reads `type`, `main` and `exports`", () => {
    using pkg = setup();
    writeFileSync(
      join(pkg.dir, "package.json"),
      JSON.stringify({ type: "module", main: "./src/a.mjs", exports: ["./src/a.mjs"] }),
    );
    expect(getPackageScope(pkg.file, { cache: false })).toMatchObject({
      type: "module",
      main: "./src/a.mjs",
      exports: ["./src/a.mjs"],
    });
  });

  it("ignores search and hash", () => {
    const cache = new Map<string, unknown>();
    const file = new URL("src/foo.js", fixture);
    getPackageScope(file, { cache });
    getPackageScope(file.href + "?query#hash", { cache });
    expect(cache).toHaveLength(1);
  });

  it("stops at a `node_modules` directory", () => {
    using pkg = setup();
    pkg.setTarget("a");
    const dep = join(pkg.dir, "node_modules", "dep");
    mkdirSync(dep, { recursive: true });
    expect(getPackageScope(join(dep, "index.js"), { cache: false })).toBeUndefined();

    const cache = new Map<string, unknown>();
    expect(getPackageScope(join(dep, "index.js"), { cache })).toBeUndefined();
    expect(getPackageScope(join(dep, "index.js"), { cache })).toBeUndefined();
    expect(cache).toHaveLength(1);
  });

  it("omits unknown `type` values", () => {
    using pkg = setup();
    writeFileSync(join(pkg.dir, "package.json"), JSON.stringify({ type: "wasm" }));
    expect(getPackageScope(pkg.file, { cache: false })).not.toHaveProperty("type");
  });

  it("throws on inputs that are not file URLs or absolute paths", () => {
    for (const input of ["./src/foo.js", "pkg", "node:fs", "https://example.com/"]) {
      expect(() => getPackageScope(input)).toThrow(TypeError);
    }
    expect(() => getPackageScope(new URL("data:text/javascript,"))).toThrow(TypeError);
  });

  it("throws on an invalid package.json and keeps resolving", () => {
    using pkg = setup();
    writeFileSync(join(pkg.dir, "package.json"), "{");
    const cache = new Map<string, unknown>();
    expect(() => getPackageScope(pkg.file, { cache })).toThrow(
      expect.objectContaining({ code: "ERR_INVALID_PACKAGE_CONFIG" }),
    );
    expect(cache).toHaveLength(0);

    pkg.setTarget("a");
    expect(resolveModuleURL("#target", { from: pkg.from, cache })).toMatch(/a\.mjs$/);
  });

  it("returns a frozen scope shared between calls", () => {
    using pkg = setup();
    pkg.setTarget("a");
    const cache = new Map<string, unknown>();
    const scope = getPackageScope(pkg.file, { cache })!;
    expect(Object.isFrozen(scope)).toBe(true);
    expect(Object.isFrozen(scope.imports)).toBe(true);
    expect(() => {
      (scope.imports as Record<string, string>)["#target"] = "./src/b.mjs";
    }).toThrow(TypeError);
    expect(() => {
      (scope as { name?: string }).name = "b";
    }).toThrow(TypeError);

    expect(resolveModuleURL("#target", { from: pkg.from, cache })).toMatch(/a\.mjs$/);
    expect(getPackageScope(pkg.file, { cache })).toBe(scope);
    // Other directories of the same package
    expect(getPackageScope(pkg.from, { cache })).toBe(scope);
    expect(getPackageScope(pkg.from, { cache: false })).not.toBe(scope);
  });
});

describe("getPackageScope cache", () => {
  it("reuses reads between calls", () => {
    using pkg = setup();
    const cache = new Map<string, unknown>();
    pkg.setTarget("a");
    expect(getPackageScope(pkg.file, { cache })?.name).toBe("a");

    pkg.setTarget("b");
    expect(getPackageScope(pkg.file, { cache })?.name).toBe("a");
    // Another file of the same package
    expect(getPackageScope(join(pkg.dir, "src", "b.mjs"), { cache })?.name).toBe("a");
  });

  it("is keyed by directory", () => {
    using pkg = setup();
    const cache = new Map<string, unknown>();
    pkg.setTarget("a");
    const scope = getPackageScope(pkg.file, { cache });
    for (const input of [
      join(pkg.dir, "src", "b.mjs"),
      `${pkg.dir}/src/../src/b.mjs`,
      `${pkg.dir}/src/`,
      new URL("./", pkg.file),
    ]) {
      expect(getPackageScope(input, { cache })).toBe(scope);
    }
    expect(cache).toHaveLength(1);
  });

  it("shares reads with module resolution", () => {
    using pkg = setup();
    const cache = new Map<string, unknown>();
    pkg.setTarget("a");
    expect(resolveModuleURL("#target", { from: pkg.from, cache })).toMatch(/a\.mjs$/);

    pkg.setTarget("b");
    expect(getPackageScope(pkg.file, { cache })?.name).toBe("a");
  });

  it("keeps its reads for module resolution", () => {
    using pkg = setup();
    const cache = new Map<string, unknown>();
    pkg.setTarget("a");
    expect(getPackageScope(pkg.file, { cache })?.name).toBe("a");

    pkg.setTarget("b");
    expect(resolveModuleURL("#target", { from: pkg.from, cache })).toMatch(/a\.mjs$/);
  });

  it("is cleared by `clearResolveCache`", () => {
    using pkg = setup();
    pkg.setTarget("a");
    expect(getPackageScope(pkg.file)?.name).toBe("a");

    pkg.setTarget("b");
    clearResolveCache();
    expect(getPackageScope(pkg.file)?.name).toBe("b");
  });

  it("is cleared by a resolver's `clearResolveCache`", () => {
    using pkg = setup();
    const cache = new Map<string, unknown>();
    const resolver = createResolver({ cache, from: pkg.from });
    pkg.setTarget("a");
    expect(resolver.getPackageScope(pkg.file)?.name).toBe("a");
    expect(cache).toHaveLength(1);

    pkg.setTarget("b");
    resolver.clearResolveCache();
    expect(resolver.getPackageScope(pkg.file)?.name).toBe("b");
  });

  it("is cleared with a directly cleared resolve cache", () => {
    using pkg = setup();
    const cache = new Map<string, unknown>();
    pkg.setTarget("a");
    expect(getPackageScope(pkg.file, { cache })?.name).toBe("a");

    pkg.setTarget("b");
    cache.clear();
    // Resolves without package.json first, so `cache` is not empty
    resolveModuleURL(new URL("fixture/hello.mjs", import.meta.url), { cache });
    expect(getPackageScope(pkg.file, { cache })?.name).toBe("b");
  });

  it("is not shared between resolve caches", () => {
    using pkg = setup();
    pkg.setTarget("a");
    expect(getPackageScope(pkg.file, { cache: new Map() })?.name).toBe("a");

    pkg.setTarget("b");
    expect(getPackageScope(pkg.file, { cache: new Map() })?.name).toBe("b");
  });

  it("is not used with `cache: false`", () => {
    using pkg = setup();
    pkg.setTarget("a");
    expect(getPackageScope(pkg.file, { cache: false })?.name).toBe("a");

    pkg.setTarget("b");
    expect(getPackageScope(pkg.file, { cache: false })?.name).toBe("b");
  });

  it("uses the resolver's cache and allows overriding it", () => {
    using pkg = setup();
    const resolver = createResolver({ cache: false });
    pkg.setTarget("a");
    const cache = new Map<string, unknown>();
    expect(resolver.getPackageScope(pkg.file, { cache })?.name).toBe("a");
    expect(cache).toHaveLength(1);

    pkg.setTarget("b");
    expect(resolver.getPackageScope(pkg.file)?.name).toBe("b");
  });
});
