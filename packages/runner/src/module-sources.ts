import { readdir, readFile, realpath, stat } from "node:fs/promises";
import { join, relative, resolve, sep } from "node:path";
import {
  configurationFileKind,
  type ModuleSources,
  type SourceScanIssue,
} from "@moriyoshi/seifert-core";

/**
 * Collect the sources of every module the configuration instantiates, for the source scan in
 * `core`. After `init`, `<data dir>/modules/modules.json` maps each module key (`a.b` for
 * `module.a.module.b`) to its directory, for local and remote modules alike, so nested and remote
 * module calls are covered without resolving `source` strings. Without the manifest only the root
 * module is listed; the coverage check against the plan then fails if the plan has module calls.
 *
 * Fails closed: a malformed manifest, a module directory outside the source and the data directory
 * (after resolving symlinks), an unreadable or oversized file are issues, and an issue means the
 * scan must not be used.
 */

const MAX_FILE = 4 * 1024 * 1024;
const KEY = /^[A-Za-z_][A-Za-z0-9_-]*(?:\.[A-Za-z_][A-Za-z0-9_-]*)*$/;

function within(path: string, root: string): boolean {
  const rel = relative(root, path);
  return (
    rel === "" ||
    (!rel.startsWith(`..${sep}`) && rel !== ".." && !rel.startsWith(sep))
  );
}

export async function loadModuleSources(options: {
  /** The root module directory (Terraform's working directory). */
  rootDir: string;
  /** The fetched source tree; local modules must be inside it. */
  sourceRoot: string;
  /** `TF_DATA_DIR`; remote modules are installed below it. */
  dataDir: string;
}): Promise<
  | { ok: true; modules: ModuleSources[] }
  | { ok: false; issues: SourceScanIssue[] }
> {
  const issues: SourceScanIssue[] = [];
  const roots = [
    await realpath(options.sourceRoot),
    await realpath(options.dataDir),
  ];
  let entries: { key: string; dir: string }[] = [{ key: "", dir: "." }];
  const manifestPath = join(options.dataDir, "modules", "modules.json");
  let manifest: string | undefined;
  try {
    manifest = await readFile(manifestPath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  if (manifest !== undefined) {
    const parsed = (() => {
      try {
        return JSON.parse(manifest) as unknown;
      } catch {
        return undefined;
      }
    })();
    const list = (parsed as { Modules?: unknown } | undefined)?.Modules;
    if (!Array.isArray(list))
      return {
        ok: false,
        issues: [
          { file: "modules.json", message: "the module manifest is malformed" },
        ],
      };
    entries = [];
    for (const item of list) {
      const { Key: key, Dir: dir } = (item ?? {}) as {
        Key?: unknown;
        Dir?: unknown;
      };
      if (
        typeof key !== "string" ||
        typeof dir !== "string" ||
        (key !== "" && !KEY.test(key))
      )
        return {
          ok: false,
          issues: [
            {
              file: "modules.json",
              message: "the module manifest has a malformed entry",
            },
          ],
        };
      entries.push({ key, dir });
    }
    if (!entries.some((e) => e.key === ""))
      return {
        ok: false,
        issues: [
          {
            file: "modules.json",
            message: "the module manifest has no root module",
          },
        ],
      };
  }
  const modules: ModuleSources[] = [];
  for (const entry of entries) {
    const path = entry.key
      ? entry.key
          .split(".")
          .map((name) => `module.${name}`)
          .join(".")
      : "";
    const label = path || "root";
    let dir: string;
    try {
      dir = await realpath(resolve(options.rootDir, entry.dir));
    } catch {
      issues.push({
        file: label,
        message: `module directory ${entry.dir} cannot be read`,
      });
      continue;
    }
    if (!roots.some((root) => within(dir, root))) {
      issues.push({
        file: label,
        message: `module directory ${entry.dir} is outside the source and the data directory`,
      });
      continue;
    }
    const files: { name: string; text: string }[] = [];
    for (const item of await readdir(dir, { withFileTypes: true })) {
      if (!configurationFileKind(item.name)) continue;
      const full = join(dir, item.name);
      const real = await realpath(full).catch(() => undefined);
      const info = real ? await stat(real) : undefined;
      if (
        !real ||
        !info?.isFile() ||
        !roots.some((root) => within(real, root))
      ) {
        issues.push({
          file: `${label}/${item.name}`,
          message: "not a regular file inside the source",
        });
        continue;
      }
      if (info.size > MAX_FILE) {
        issues.push({
          file: `${label}/${item.name}`,
          message: "file too large to scan",
        });
        continue;
      }
      files.push({ name: item.name, text: await readFile(real, "utf8") });
    }
    files.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    modules.push({ path, files });
  }
  return issues.length ? { ok: false, issues } : { ok: true, modules };
}
