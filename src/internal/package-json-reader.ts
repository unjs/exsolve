// Source:  https://github.com/nodejs/node/blob/main/lib/internal/modules/package_json_reader.js
// Changes: https://github.com/nodejs/node/commits/main/lib/internal/modules/package_json_reader.js?since=2025-02-24
//
// Notes:
// - Removed the native dependency.
// - Reads are cached in a map that `resolveModuleURL` swaps per resolve cache (see `setPackageJSONCache`).
// - `getPackageScopeConfig` walks up directory paths instead of URLs (see `findPackageScopeConfig`).

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ERR_INVALID_PACKAGE_CONFIG } from "./errors.ts";

export type PackageConfig = {
  pjsonPath: string;
  exists: boolean;
  main?: string;
  name?: string;
  type: "commonjs" | "module" | "none";
  exports?: Record<string, unknown>;
  imports?: Record<string, unknown>;
};

import type { ErrnoException } from "./errors.ts";

const hasOwnProperty = {}.hasOwnProperty;

let cache: Map<string, PackageConfig> = new Map();

/**
 * Sets the cache used by `read` and returns the previous one.
 */
export function setPackageJSONCache(
  newCache: Map<string, PackageConfig>,
): Map<string, PackageConfig> {
  const previous = cache;
  cache = newCache;
  return previous;
}

export function read(
  jsonPath: string,
  { base, specifier }: { specifier: URL | string; base?: URL },
): PackageConfig {
  const existing = cache.get(jsonPath);

  if (existing) {
    return existing;
  }

  let string: string | undefined;

  try {
    const namespacedPath = path.toNamespacedPath(jsonPath);
    // Avoid the cost of a thrown ENOENT for the common missing-file case.
    const stat = fs.statSync(namespacedPath, { throwIfNoEntry: false });
    if (stat && !stat.isDirectory()) {
      string = fs.readFileSync(namespacedPath, "utf8");
    }
  } catch (error) {
    const exception = error as ErrnoException;

    // Missing (or not a file) means no package config, other read errors are reported
    if (
      exception.code !== "ENOENT" &&
      exception.code !== "ENOTDIR" &&
      exception.code !== "EISDIR"
    ) {
      const error = new ERR_INVALID_PACKAGE_CONFIG(
        jsonPath,
        (base ? `"${specifier}" from ` : "") + _toPath(base || specifier),
        `Cannot read package config: ${exception.message}`,
      );
      error.cause = exception;
      throw error;
    }
  }

  const result: PackageConfig = {
    exists: false,
    pjsonPath: jsonPath,
    main: undefined,
    name: undefined,
    type: "none", // Ignore unknown types for forwards compatibility
    exports: undefined,
    imports: undefined,
  };

  if (string !== undefined) {
    let parsed: Record<string, unknown>;

    try {
      parsed = JSON.parse(string);
    } catch (error_: unknown) {
      const error = new ERR_INVALID_PACKAGE_CONFIG(
        jsonPath,
        (base ? `"${specifier}" from ` : "") + _toPath(base || specifier),
        (error_ as ErrnoException).message,
      );
      error.cause = error_;
      throw error;
    }

    result.exists = true;

    if (hasOwnProperty.call(parsed, "name") && typeof parsed.name === "string") {
      result.name = parsed.name;
    }

    if (hasOwnProperty.call(parsed, "main") && typeof parsed.main === "string") {
      result.main = parsed.main;
    }

    if (hasOwnProperty.call(parsed, "exports")) {
      result.exports = parsed.exports as any;
    }

    if (hasOwnProperty.call(parsed, "imports")) {
      result.imports = parsed.imports as any;
    }

    // Ignore unknown types for forwards compatibility
    if (
      hasOwnProperty.call(parsed, "type") &&
      (parsed.type === "commonjs" || parsed.type === "module")
    ) {
      result.type = parsed.type;
    }
  }

  cache.set(jsonPath, result);

  return result;
}

// `specifier` can also be an absolute path (see `getPackageScope`)
function _toPath(input: URL | string): string {
  return typeof input === "string" && !input.startsWith("file:") ? input : fileURLToPath(input);
}

export function getPackageScopeConfig(resolved: URL | string): PackageConfig {
  // Note: in Node, this is now a native module.
  const resolvedPath = fileURLToPath(resolved);
  return findPackageScopeConfig(
    resolvedPath.endsWith(path.sep) ? resolvedPath : path.dirname(resolvedPath),
    resolved,
  );
}

/**
 * Finds the nearest package config from `dir` (an absolute directory path) up, like
 * `getPackageScopeConfig` but without URL conversions for each directory.
 */
export function findPackageScopeConfig(dir: string, specifier: URL | string): PackageConfig {
  const stop = `node_modules${path.sep}package.json`;
  while (true) {
    const packageJSONPath = path.join(dir, "package.json");
    if (packageJSONPath.endsWith(stop)) {
      return { pjsonPath: packageJSONPath, exists: false, type: "none" };
    }

    const packageConfig = read(packageJSONPath, { specifier });

    if (packageConfig.exists) {
      return packageConfig;
    }

    // Terminates at root (`dirname` returns it unchanged)
    const parent = path.dirname(dir);
    if (parent === dir) {
      return { pjsonPath: packageJSONPath, exists: false, type: "none" };
    }
    dir = parent;
  }
}
