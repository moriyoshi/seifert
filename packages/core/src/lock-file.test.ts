import { describe, expect, it } from "vitest";
import { parseLockFile } from "./lock-file.js";

const SAMPLE = `# This file is maintained automatically by "terraform init".
# Manual edits may be lost in future updates.

provider "registry.terraform.io/hashicorp/aws" {
  version     = "6.10.0"
  constraints = ">= 6.0.0, < 7.0.0"
  hashes = [
    "h1:abcDEF0123+/xyz=",
    "zh:${"0".repeat(64)}",
  ]
}

provider "registry.terraform.io/hashicorp/random" {
  version = "3.7.2"
  hashes  = ["h1:AAAA"]
}
`;

describe("lock file parser", () => {
  it("reads providers as terraform init writes them", () => {
    expect(parseLockFile(SAMPLE)).toEqual({
      ok: true,
      providers: [
        {
          source: "registry.terraform.io/hashicorp/aws",
          version: "6.10.0",
          constraints: ">= 6.0.0, < 7.0.0",
          hashes: ["h1:abcDEF0123+/xyz=", `zh:${"0".repeat(64)}`],
        },
        {
          source: "registry.terraform.io/hashicorp/random",
          version: "3.7.2",
          hashes: ["h1:AAAA"],
        },
      ],
    });
    expect(parseLockFile("")).toEqual({ ok: true, providers: [] });
    expect(
      parseLockFile(
        '/* c */ provider "example.com/a/b" { // x\n version = "1.0.0" }\n',
      ),
    ).toMatchObject({ ok: true });
  });
  it("refuses anything it does not understand, naming the line", () => {
    const cases: [string, string][] = [
      ["terraform {\n}\n", "line 1: expected a provider block"],
      [
        'provider "Registry.terraform.io/a/b" {\n}\n',
        "invalid provider source",
      ],
      [
        'provider "registry.terraform.io/a/b" {\n  version = "1"\n  source = "x"\n}\n',
        "line 3: unsupported attribute source",
      ],
      [
        `provider "registry.terraform.io/a/b" {\n  version = "$${"{"}x}"\n}\n`,
        "templates are not supported",
      ],
      [
        'provider "registry.terraform.io/a/b" {\n  version = "a\\"b"\n}\n',
        "escapes are not supported",
      ],
      [
        'provider "registry.terraform.io/a/b" {\n  hashes = ["md5:x"]\n  version = "1"\n}\n',
        "unsupported hash",
      ],
      [
        'provider "registry.terraform.io/a/b" {\n  hashes = []\n}\n',
        "has no version",
      ],
      [
        'provider "registry.terraform.io/a/b" {\n  version = "1"\n  version = "2"\n}\n',
        "duplicate attribute",
      ],
      [
        'provider "registry.terraform.io/a/b" {\n version = "1"\n}\nprovider "registry.terraform.io/a/b" {\n version = "1"\n}\n',
        "duplicate provider",
      ],
      [
        'provider "registry.terraform.io/a/b" {\n  version = "1" hashes = []\n}\n',
        "expected the end of the line",
      ],
      [
        'provider "registry.terraform.io/a/b" {\n  version = <<EOT\n',
        "unexpected character",
      ],
      [
        'provider "registry.terraform.io/a/b" {\n  version = "1"\n',
        "expected an attribute",
      ],
      ["/* open", "unterminated comment"],
    ];
    for (const [text, message] of cases) {
      const result = parseLockFile(text);
      expect(result.ok, text).toBe(false);
      if (!result.ok) expect(result.error, text).toContain(message);
    }
  });
});
