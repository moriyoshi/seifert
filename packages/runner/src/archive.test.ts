import { spawnSync } from "node:child_process";
import {
  mkdir,
  readdir,
  readFile,
  readlink,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { SourceError } from "@moriyoshi/seifert-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  ArchiveError,
  type ExtractOptions,
  extractArchive,
} from "./archive.js";
import { scratchDir } from "./test-support/harness.js";
import {
  githubTarball,
  paxRecord,
  streamOf,
  type TarEntry,
  tar,
  tarGz,
} from "./test-support/tar.js";

let dir: string;
let n = 0;
beforeAll(async () => {
  dir = await scratchDir("runner-archive");
});
afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

async function extract(
  archive: Uint8Array,
  options: Partial<Omit<ExtractOptions, "body" | "destination">> = {},
) {
  const destination = join(dir, `x${++n}`);
  await mkdir(destination);
  const result = await extractArchive({
    body: streamOf(archive),
    destination,
    stripTopLevel: false,
    scope: ".",
    ...options,
  });
  return { destination, result };
}

async function refused(
  archive: Uint8Array,
  pattern: RegExp,
  options: Partial<Omit<ExtractOptions, "body" | "destination">> = {},
) {
  const parent = join(dir, `r${++n}`);
  const destination = join(parent, "dest");
  await mkdir(destination, { recursive: true });
  const error = await extractArchive({
    body: streamOf(archive),
    destination,
    stripTopLevel: false,
    scope: ".",
    ...options,
  }).then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(ArchiveError);
  expect((error as Error).message).toMatch(pattern);
  // Nothing escaped next to the destination.
  expect(await readdir(parent)).toEqual(["dest"]);
  return destination;
}

async function tree(root: string, at = ""): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(join(root, at), { withFileTypes: true })) {
    const path = at ? `${at}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(`${path}/`, ...(await tree(root, path)));
    else if (entry.isSymbolicLink())
      out.push(`${path} -> ${await readlink(join(root, path))}`);
    else out.push(path);
  }
  return out.sort();
}

describe("archive extraction", () => {
  it("extracts a GitHub tarball, dropping its top directory and the global header", async () => {
    const { destination, result } = await extract(
      githubTarball({ "main.tf": "x", "modules/vpc/main.tf": "y" }),
      { stripTopLevel: true },
    );
    expect(await tree(destination)).toEqual([
      "main.tf",
      "modules/",
      "modules/vpc/",
      "modules/vpc/main.tf",
    ]);
    expect(result).toMatchObject({ files: 2, bytes: 2 });
    expect(result.digest).toMatch(/^sha256:[0-9a-f]{64}$/);
  });

  it("digests the tree, not the archive bytes", async () => {
    const files = { "a.tf": "a", "b/c.tf": "c" };
    const one = await extract(githubTarball(files, "org-infra-aaaaaaa"), {
      stripTopLevel: true,
    });
    // Another compression and another top directory name: the same tree.
    const raw = tar([
      { name: "top/", type: "5" },
      { name: "top/b/c.tf", body: "c" },
      { name: "top/a.tf", body: "a" },
    ]);
    const two = await extract(gzipSync(raw, { level: 1 }), {
      stripTopLevel: true,
    });
    expect(two.result.digest).toBe(one.result.digest);
    const three = await extract(githubTarball({ ...files, "a.tf": "A" }), {
      stripTopLevel: true,
    });
    expect(three.result.digest).not.toBe(one.result.digest);
    const exec = await extract(
      tarGz([
        { name: "a.tf", body: "a" },
        { name: "b/c.tf", body: "c", mode: 0o755 },
      ]),
    );
    expect(exec.result.digest).not.toBe(one.result.digest);
  });

  it("writes only the scope, keeping repository-relative paths", async () => {
    const { destination, result } = await extract(
      tarGz([
        { name: "envs/prod/main.tf", body: "p" },
        { name: "envs/dev/main.tf", body: "d" },
        { name: "modules/vpc/main.tf", body: "m" },
      ]),
      { scope: "envs/prod" },
    );
    expect(await tree(destination)).toEqual([
      "envs/",
      "envs/prod/",
      "envs/prod/main.tf",
    ]);
    expect(result.files).toBe(1);
  });

  it("accepts ./ prefixes, ustar prefixes, pax and GNU long names", async () => {
    const long = `${"d".repeat(120)}/file.tf`;
    const { destination } = await extract(
      tarGz([
        { name: "./a.tf", body: "a" },
        { name: "b.tf", prefix: "pre/fixed", body: "b" },
        { name: "ignored", type: "x", body: paxRecord("path", long) },
        { name: "short-name", body: "c" },
        {
          name: "././@LongLink",
          type: "L",
          body: "gnu/long/name.tf\0",
          magic: "gnu",
        },
        { name: "trunc", body: "g", magic: "gnu" },
      ]),
    );
    expect(await tree(destination)).toContain(long);
    expect(await tree(destination)).toEqual(
      expect.arrayContaining(["a.tf", "pre/fixed/b.tf", "gnu/long/name.tf"]),
    );
    expect(await readFile(join(destination, long), "utf8")).toBe("c");
  });

  it("keeps symlinks that stay inside, and the executable bit", async () => {
    const { destination } = await extract(
      tarGz([
        { name: "modules/vpc/main.tf", body: "m" },
        { name: "envs/prod/vpc", type: "2", linkname: "../../modules/vpc" },
        { name: "bin/tool", body: "#!", mode: 0o755 },
        { name: "same", type: "2", linkname: "." },
      ]),
    );
    expect(await readlink(join(destination, "envs/prod/vpc"))).toBe(
      "../../modules/vpc",
    );
    expect((await stat(join(destination, "bin/tool"))).mode & 0o111).not.toBe(
      0,
    );
  });

  it("turns hardlinks to extracted files into copies", async () => {
    const { destination } = await extract(
      tarGz([
        { name: "a.tf", body: "shared" },
        { name: "b.tf", type: "1", linkname: "a.tf" },
      ]),
    );
    expect(await readFile(join(destination, "b.tf"), "utf8")).toBe("shared");
    expect((await stat(join(destination, "a.tf"))).nlink).toBe(1);
  });

  it("matches a tarball made by the system tar", async () => {
    const source = join(dir, "system-src");
    await mkdir(join(source, "sub"), { recursive: true });
    await writeFile(join(source, "main.tf"), "x");
    await writeFile(join(source, "sub", "s.tf"), "y");
    const out = join(dir, "system.tgz");
    const made = spawnSync("tar", ["-czf", out, "-C", source, "."], {
      env: { ...process.env, COPYFILE_DISABLE: "1" },
    });
    if (made.status !== 0) return; // no tar on this host
    const { destination } = await extract(await readFile(out));
    expect(await tree(destination)).toEqual(["main.tf", "sub/", "sub/s.tf"]);
    await rm(out);
  });
});

describe("malicious archives", () => {
  const file = (name: string, extra: Partial<TarEntry> = {}): TarEntry => ({
    name,
    body: "x",
    ...extra,
  });

  it("refuses path traversal and absolute paths", async () => {
    await refused(tarGz([file("../escape.tf")]), /\.\./);
    await refused(tarGz([file("a/../../escape.tf")]), /\.\./);
    await refused(tarGz([file("/etc/passwd")]), /absolute/);
    await refused(tarGz([file("a//b")]), /empty segment/);
    await refused(tarGz([file("a\\..\\b")]), /backslash/);
    await refused(tarGz([file("a\nb")]), /control/);
    await refused(tarGz([file("..", { type: "5", body: "" })]), /\.\./);
  });

  it("refuses pax headers and GNU long names that override paths", async () => {
    await refused(
      tarGz([
        { name: "x", type: "x", body: paxRecord("path", "../../etc/cron.d/x") },
        file("innocent.tf"),
      ]),
      /\.\./,
    );
    await refused(
      tarGz([
        { name: "x", type: "x", body: paxRecord("path", "/etc/x") },
        file("innocent.tf"),
      ]),
      /absolute/,
    );
    await refused(
      tarGz([
        { name: "x", type: "x", body: paxRecord("linkpath", "/etc") },
        { name: "l", type: "2", linkname: "ok" },
      ]),
      /absolute/,
    );
    await refused(
      tarGz([
        { name: "@LongLink", type: "L", body: "../x\0", magic: "gnu" },
        file("y", { magic: "gnu" }),
      ]),
      /\.\./,
    );
    await refused(
      tarGz([
        { name: "g", type: "g", body: paxRecord("path", "x") },
        file("y"),
      ]),
      /global pax header sets path/,
    );
    await refused(
      tarGz([
        { name: "x", type: "x", body: paxRecord("path", "a") },
        { name: "x", type: "x", body: paxRecord("path", "b") },
        file("c"),
      ]),
      /two pax headers/,
    );
    await refused(
      tarGz([{ name: "x", type: "x", body: "5 a=b\n" }, file("c")]),
      /pax header record/,
    );
  });

  it("refuses symlinks that escape, directly or through other symlinks", async () => {
    await refused(
      tarGz([{ name: "l", type: "2", linkname: "/etc/passwd" }]),
      /absolute/,
    );
    await refused(
      tarGz([{ name: "l", type: "2", linkname: "../outside" }]),
      /resolves outside/,
    );
    await refused(
      tarGz([{ name: "a/l", type: "2", linkname: "../../x" }]),
      /resolves outside/,
    );
    // `s -> .` makes `s/..` the parent of the root, which a lexical check would miss.
    await refused(
      tarGz([
        { name: "s", type: "2", linkname: "." },
        { name: "t", type: "2", linkname: "s/../etc" },
      ]),
      /resolves outside/,
    );
    await refused(
      tarGz([
        { name: "d/deep", type: "5", body: "" },
        { name: "s", type: "2", linkname: "d" },
        { name: "t", type: "2", linkname: "s/../../x" },
      ]),
      /resolves outside/,
    );
    // A loop never resolves.
    await refused(
      tarGz([
        { name: "a", type: "2", linkname: "b" },
        { name: "b", type: "2", linkname: "a" },
      ]),
      /resolves outside/,
    );
    // A link out of the scope is outside, even if inside the repository.
    await refused(
      tarGz([
        file("envs/prod/main.tf"),
        { name: "envs/prod/m", type: "2", linkname: "../../modules" },
        file("modules/a.tf"),
      ]),
      /resolves outside/,
      { scope: "envs/prod" },
    );
  });

  it("refuses writing through a symlink, and duplicate paths", async () => {
    await refused(
      tarGz([{ name: "a", type: "2", linkname: "b" }, file("a/passwd")]),
      /lies under a symlink/,
    );
    await refused(
      tarGz([file("a/passwd"), { name: "a", type: "2", linkname: "/etc" }]),
      /absolute/,
    );
    await refused(
      tarGz([file("a/passwd"), { name: "a", type: "2", linkname: "b" }]),
      /appears twice/,
    );
    await refused(tarGz([file("a.tf"), file("a.tf")]), /appears twice/);
    await refused(tarGz([file("a"), file("a/b")]), /lies under a file/);
  });

  it("refuses hardlinks to anything but an extracted file", async () => {
    await refused(
      tarGz([{ name: "h", type: "1", linkname: "/etc/shadow" }]),
      /absolute/,
    );
    await refused(tarGz([{ name: "h", type: "1", linkname: "../x" }]), /\.\./);
    await refused(
      tarGz([{ name: "h", type: "1", linkname: "later.tf" }, file("later.tf")]),
      /hardlink/,
    );
    await refused(
      tarGz([
        { name: "d", type: "5", body: "" },
        { name: "h", type: "1", linkname: "d" },
      ]),
      /hardlink/,
    );
  });

  it("refuses devices, FIFOs and unknown entry types", async () => {
    for (const type of ["3", "4", "6"])
      await refused(
        tarGz([{ name: "dev", type, body: "" }]),
        /device files and FIFOs/,
      );
    await refused(tarGz([{ name: "s", type: "S", body: "" }]), /entry type/);
  });

  it("refuses too many entries, oversize files and oversize totals", async () => {
    const many = Array.from({ length: 11 }, (_, i) => file(`f${i}`));
    await refused(tarGz(many), /more than 10 entries/, {
      limits: { maxEntries: 10 },
    });
    await refused(
      tarGz([file("big", { body: "x".repeat(2000) })]),
      /larger than 1000/,
      {
        limits: { maxFileBytes: 1000 },
      },
    );
    await refused(
      tarGz([
        file("a", { body: "x".repeat(600) }),
        file("b", { body: "x".repeat(600) }),
      ]),
      /exceed 1000 bytes/,
      { limits: { maxTotalBytes: 1000 } },
    );
    // A header that claims a small size but is followed by a bomb of zeros never ends cleanly.
    const bomb = gzipSync(Buffer.alloc(8 * 1024 * 1024, 1));
    await refused(bomb, /exceeds|checksum|ustar/, {
      limits: { maxTotalBytes: 1000, maxEntries: 2 },
    });
  });

  it("refuses corrupt, truncated or padded-with-content archives", async () => {
    await refused(tarGz([file("a", { badChecksum: true })]), /checksum/);
    await refused(
      gzipSync(tar([file("a", { size: 100000 })], Buffer.alloc(0))),
      /truncated/,
    );
    await refused(tarGz([file("a")], Buffer.alloc(0)), /no end marker/);
    const hidden = Buffer.concat([Buffer.alloc(1024), Buffer.from("smuggled")]);
    await refused(tarGz([file("a")], hidden), /follows the end/);
    await refused(tarGz([file("a", { magic: "none" })]), /not ustar/);
  });

  it("refuses entries outside GitHub's single top directory", async () => {
    await refused(
      tarGz([file("top/a.tf"), file("other/b.tf")]),
      /outside the archive's top-level/,
      { stripTopLevel: true },
    );
    await refused(
      tarGz([file("toplevel-file")]),
      /only a directory may name the top/,
      {
        stripTopLevel: true,
      },
    );
  });

  it("fails with the body's own error when the download is cut off", async () => {
    const destination = join(dir, `x${++n}`);
    await mkdir(destination);
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(tarGz([file("a")]).subarray(0, 10)));
        controller.error(
          new SourceError("too-large", "the archive exceeds the limit"),
        );
      },
    });
    await expect(
      extractArchive({ body, destination, stripTopLevel: false, scope: "." }),
    ).rejects.toMatchObject({ code: "too-large" });
  });
});
