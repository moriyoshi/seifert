import { mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadModuleSources } from "./module-sources.js";
import { cliConfiguration } from "./terraform.js";
import { scratchDir } from "./test-support/harness.js";

describe("CLI configuration", () => {
  it("installs providers from the filesystem mirror only, with no cache and no checkpoint", () => {
    expect(cliConfiguration("/opt/seifert/providers")).toBe(
      [
        "# Written by the Seifert runner. Providers come only from the image's mirror.",
        "disable_checkpoint = true",
        "provider_installation {",
        "  filesystem_mirror {",
        '    path = "/opt/seifert/providers"',
        "  }",
        "}",
        "",
      ].join("\n"),
    );
  });
  it("refuses paths that would need escaping", () => {
    expect(() => cliConfiguration('/opt/"x')).toThrow(/unusual path/);
    // biome-ignore lint/suspicious/noTemplateCurlyInString: an HCL template, not a JavaScript one.
    expect(() => cliConfiguration("/opt/${x}")).toThrow(/unusual path/);
    expect(() => cliConfiguration("relative")).toThrow(/unusual path/);
  });
});

describe("module sources", () => {
  let dir: string;
  beforeAll(async () => {
    dir = await scratchDir("runner-modules");
  });
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  async function layout(name: string, manifest: unknown) {
    const base = join(dir, name);
    const source = join(base, "source");
    const data = join(base, "data");
    await mkdir(join(source, "stack", "child"), { recursive: true });
    await mkdir(join(data, "modules", "remote"), { recursive: true });
    await mkdir(join(base, "outside"), { recursive: true });
    await writeFile(
      join(source, "stack", "main.tf"),
      'module "child" {\n  source = "./child"\n}\n',
    );
    await writeFile(join(source, "stack", "README.md"), "not configuration");
    await writeFile(
      join(source, "stack", "child", "main.tf"),
      'resource "a" "b" {}\n',
    );
    await writeFile(
      join(data, "modules", "remote", "main.tf"),
      'resource "c" "d" {}\n',
    );
    await writeFile(join(base, "outside", "main.tf"), 'resource "e" "f" {}\n');
    if (manifest !== undefined)
      await writeFile(
        join(data, "modules", "modules.json"),
        JSON.stringify(manifest),
      );
    return {
      rootDir: join(source, "stack"),
      sourceRoot: source,
      dataDir: data,
      base,
    };
  }

  it("reads every module the manifest lists, local and remote", async () => {
    const fixed = await layout("ok", {
      Modules: [
        { Key: "", Source: "", Dir: "." },
        { Key: "child", Source: "./child", Dir: "child" },
        {
          Key: "child.remote",
          Source: "registry.terraform.io/x/y/z",
          Dir: join(dir, "ok", "data", "modules", "remote"),
        },
      ],
    });
    const result = await loadModuleSources(fixed);
    expect(result).toEqual({
      ok: true,
      modules: [
        {
          path: "",
          files: [
            {
              name: "main.tf",
              text: 'module "child" {\n  source = "./child"\n}\n',
            },
          ],
        },
        {
          path: "module.child",
          files: [{ name: "main.tf", text: 'resource "a" "b" {}\n' }],
        },
        {
          path: "module.child.module.remote",
          files: [{ name: "main.tf", text: 'resource "c" "d" {}\n' }],
        },
      ],
    });
  });
  it("lists only the root module without a manifest", async () => {
    const result = await loadModuleSources(await layout("none", undefined));
    expect(result.ok && result.modules.map((m) => m.path)).toEqual([""]);
  });
  it("refuses module directories and files outside the source and data directories", async () => {
    const escaped = await layout("escape", {
      Modules: [
        { Key: "", Source: "", Dir: "." },
        { Key: "x", Source: "../../outside", Dir: "../../outside" },
      ],
    });
    expect(await loadModuleSources(escaped)).toEqual({
      ok: false,
      issues: [
        {
          file: "module.x",
          message:
            "module directory ../../outside is outside the source and the data directory",
        },
      ],
    });
    const linked = await layout("link", undefined);
    await symlink(
      join(linked.base, "outside", "main.tf"),
      join(linked.rootDir, "linked.tf"),
    );
    expect(await loadModuleSources(linked)).toEqual({
      ok: false,
      issues: [
        {
          file: "root/linked.tf",
          message: "not a regular file inside the source",
        },
      ],
    });
  });
  it("refuses a malformed manifest", async () => {
    expect(
      (await loadModuleSources(await layout("bad1", { Modules: "x" }))).ok,
    ).toBe(false);
    expect(
      (
        await loadModuleSources(
          await layout("bad2", { Modules: [{ Key: "a", Dir: "." }] }),
        )
      ).ok,
    ).toBe(false);
    expect(
      (
        await loadModuleSources(
          await layout("bad3", { Modules: [{ Key: 'a["k"]', Dir: "." }] }),
        )
      ).ok,
    ).toBe(false);
  });
});
