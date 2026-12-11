import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, it, expect, vi } from "vitest";
import { moduleResolve } from "../src/internal/resolve.ts";

describe("finalizeResolution trailing slash", () => {
  const base = new URL("fixture/", import.meta.url);

  it("reports a directory import for an existing directory", () => {
    expect(() => moduleResolve("./foo/", base)).toThrow(
      expect.objectContaining({ code: "ERR_UNSUPPORTED_DIR_IMPORT" }),
    );
  });

  it("reports module not found for a missing path", () => {
    expect(() => moduleResolve("./missing/", base)).toThrow(
      expect.objectContaining({ code: "ERR_MODULE_NOT_FOUND" }),
    );
  });

  it("does not resolve a file with a trailing slash", () => {
    expect(() => moduleResolve("./hello.mjs/", base)).toThrow(
      expect.objectContaining({ code: "ERR_MODULE_NOT_FOUND" }),
    );
  });

  it.skipIf(process.platform === "win32")("reports a directory import for the root", () => {
    expect(() => moduleResolve("/", base)).toThrow(
      expect.objectContaining({ code: "ERR_UNSUPPORTED_DIR_IMPORT" }),
    );
  });
});

describe("unreadable package.json", () => {
  function setup() {
    const dir = mkdtempSync(join(tmpdir(), "exsolve-"));
    mkdirSync(join(dir, "nested"));
    writeFileSync(join(dir, "target.mjs"), "");
    writeFileSync(
      join(dir, "package.json"),
      JSON.stringify({ imports: { "#target": "./target.mjs" } }),
    );
    return {
      pjson: join(dir, "nested", "package.json"),
      base: pathToFileURL(join(dir, "nested", "index.mjs")),
      [Symbol.dispose]: () => rmSync(dir, { recursive: true, force: true }),
    };
  }

  it("ignores a directory named package.json", () => {
    using pkg = setup();
    mkdirSync(pkg.pjson);
    expect(moduleResolve("#target", pkg.base).href).toMatch(/\/target\.mjs$/);
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "reports a package.json that cannot be read",
    () => {
      using pkg = setup();
      writeFileSync(pkg.pjson, "{}");
      chmodSync(pkg.pjson, 0o000);
      try {
        expect(() => moduleResolve("#target", pkg.base)).toThrow(
          expect.objectContaining({
            code: "ERR_INVALID_PACKAGE_CONFIG",
            message: expect.stringContaining(
              `Invalid package config ${pkg.pjson} while importing ${fileURLToPath(pkg.base)}. Cannot read package config: EACCES`,
            ),
            cause: expect.objectContaining({ code: "EACCES" }),
          }),
        );
      } finally {
        chmodSync(pkg.pjson, 0o644);
      }
    },
  );
});

// Upstream moved DEP0155 and DEP0166 to End-of-Life (nodejs/node#67488, Node.js
// 27): these throw there. exsolve intentionally keeps the released Node.js
// behavior (warn and resolve) to avoid a breaking change.
describe("DEP0155 / DEP0166 (kept as warnings)", () => {
  const base = new URL("fixture/eol-pkg/index.js", import.meta.url);

  const expectWarnAndResolve = (specifier: string, code: string, expected: RegExp) => {
    const emitWarning = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
    try {
      expect(moduleResolve(specifier, base).href).toMatch(expected);
      expect(emitWarning).toHaveBeenCalledWith(expect.any(String), "DeprecationWarning", code);
    } finally {
      emitWarning.mockRestore();
    }
  };

  it("resolves an exports subpath ending in `/` with a warning (DEP0155)", () => {
    expectWarnAndResolve("eol-pkg/legacy/x/", "DEP0155", /eol-pkg\/legacy\/x\/index\.js$/);
  });

  it("resolves exports targets with empty segments with a warning (DEP0166)", () => {
    expectWarnAndResolve("eol-pkg/double", "DEP0166", /eol-pkg\/index\.js$/);
    expectWarnAndResolve("eol-pkg/leading", "DEP0166", /eol-pkg\/sub\/a\/b\.js$/);
  });

  it("resolves an exports pattern match with empty segments with a warning (DEP0166)", () => {
    expectWarnAndResolve("eol-pkg/sub/a//b", "DEP0166", /eol-pkg\/sub\/a\/b\.js$/);
  });

  it("resolves imports targets and pattern matches with empty segments with a warning (DEP0166)", () => {
    expectWarnAndResolve("#double", "DEP0166", /eol-pkg\/index\.js$/);
    expectWarnAndResolve("#sub/a//b", "DEP0166", /eol-pkg\/sub\/a\/b\.js$/);
  });

  it("does not warn for valid exports and imports", () => {
    const emitWarning = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
    try {
      expect(moduleResolve("eol-pkg", base).href).toMatch(/eol-pkg\/index\.js$/);
      expect(moduleResolve("eol-pkg/sub/a/b", base).href).toMatch(/eol-pkg\/sub\/a\/b\.js$/);
      expect(moduleResolve("#sub/a/b", base).href).toMatch(/eol-pkg\/sub\/a\/b\.js$/);
      expect(emitWarning).not.toHaveBeenCalled();
    } finally {
      emitWarning.mockRestore();
    }
  });
});
