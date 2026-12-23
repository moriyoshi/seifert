// biome-ignore-all lint/suspicious/noTemplateCurlyInString: the inputs are HCL, whose templates use ${}.
import { describe, expect, it } from "vitest";
import removedBlockPlan from "./fixtures/plan-removed-block.json" with {
  type: "json",
};
import stage1Child from "./fixtures/terraform/stage1/child/main.tf?raw";
import stage1Root from "./fixtures/terraform/stage1/main.tf?raw";
import stage2Child from "./fixtures/terraform/stage2/child/main.tf?raw";
import stage2Root from "./fixtures/terraform/stage2/main.tf?raw";
import stage3Child from "./fixtures/terraform/stage3/child/main.tf?raw";
import stage3Root from "./fixtures/terraform/stage3/main.tf?raw";
import {
  analyzeProvisioners,
  exclusionOptionsFromScan,
  provisionerPolicySchema,
} from "./provisioner-exclusion.js";
import {
  configurationFileKind,
  type ModuleSources,
  type SourceScan,
  scanCoverageIssues,
  scanModuleSources,
} from "./source-scan.js";
import { parsedFixture, plan, resource } from "./test-support/plans.js";

const EXCLUDE = provisionerPolicySchema.parse({});

function scan(modules: ModuleSources[]): SourceScan {
  const result = scanModuleSources(modules);
  if (!result.ok) throw new Error(JSON.stringify(result.issues));
  return result.scan;
}

const one = (text: string, name = "main.tf") =>
  scan([{ path: "", files: [{ name, text }] }]);

function issues(text: string, name = "main.tf") {
  const result = scanModuleSources([{ path: "", files: [{ name, text }] }]);
  if (result.ok) throw new Error("expected the scan to fail");
  return result.issues;
}

const timing = (s: SourceScan) =>
  Object.fromEntries(
    [...s.resources].map(([address, r]) => [
      address,
      r.provisioners?.map((p) => `${p.type}:${p.when}`),
    ]),
  );

describe("source scan on the fixture configurations", () => {
  const stage = (root: string, child: string) =>
    scan([
      { path: "", files: [{ name: "main.tf", text: root }] },
      { path: "module.child", files: [{ name: "main.tf", text: child }] },
    ]);

  it("reads stage2: provisioners with when, and the removed block", () => {
    const s = stage(stage2Root, stage2Child);
    expect(s.modules).toEqual(["", "module.child"]);
    expect(timing(s)).toEqual({
      "terraform_data.web": ["local-exec:create"],
      "terraform_data.remote": ["remote-exec:create"],
      "terraform_data.copy": ["file:create"],
      "terraform_data.counted": ["local-exec:destroy"],
      "terraform_data.each": ["local-exec:create"],
      "terraform_data.plain": [],
      "terraform_data.dependent": [],
      "terraform_data.sensitive": [],
      "module.child.terraform_data.inner": [],
      "module.child.terraform_data.unrelated": [],
      "module.child.terraform_data.late": ["local-exec:create"],
    });
    expect(s.removed).toEqual([
      {
        address: "terraform_data.gone",
        module: "",
        file: "root/main.tf",
        line: 46,
        provisioners: [{ type: "local-exec", when: "destroy" }],
      },
    ]);
  });
  it("reads stage1 and stage3 without removed blocks", () => {
    expect(stage(stage1Root, stage1Child).removed).toEqual([]);
    const s3 = stage(stage3Root, stage3Child);
    expect(s3.removed).toEqual([]);
    expect(s3.resources.get("terraform_data.gone")?.provisioners).toEqual([]);
  });
  it("covers the plan's modules, and notices a module it did not read", () => {
    const p = parsedFixture(removedBlockPlan);
    expect(scanCoverageIssues(stage(stage2Root, stage2Child), p)).toEqual([]);
    expect(
      scanCoverageIssues(
        scan([{ path: "", files: [{ name: "main.tf", text: stage2Root }] }]),
        p,
      ),
    ).toEqual([
      {
        file: "module.child",
        message:
          "the plan's configuration has this module but the scan did not read it",
      },
    ]);
  });
  it("lets exclusion refuse exactly the delete a removed block runs a provisioner for", () => {
    const p = parsedFixture(removedBlockPlan);
    const without = analyzeProvisioners(p, EXCLUDE);
    expect(without.outcome).toBe("rejected");
    const withScan = analyzeProvisioners(
      p,
      EXCLUDE,
      exclusionOptionsFromScan(stage(stage2Root, stage2Child)),
    );
    expect(withScan).toEqual({
      outcome: "rejected",
      issues: [
        {
          address: "terraform_data.gone",
          message: "a removed block for this resource carries a provisioner",
        },
      ],
    });
    // The same delete with a scan that finds no removed block proceeds.
    const noRemoved = stage(
      stage2Root.replace(/removed \{[\s\S]*?\n\}\n/, ""),
      stage2Child,
    );
    expect(noRemoved.removed).toEqual([]);
    const outcome = analyzeProvisioners(
      p,
      EXCLUDE,
      exclusionOptionsFromScan(noRemoved),
    );
    expect(outcome.outcome).toBe("exclude");
  });
});

describe("source scan lexing", () => {
  it("does not see blocks inside heredocs, strings or comments", () => {
    const s = one(`
locals {
  a = <<EOF
removed {
  from = terraform_data.x
  provisioner "local-exec" { when = destroy }
}
EOF
  b = <<-EOT
    removed {
      from = terraform_data.y
    }
    EOT
  c = "removed { from = terraform_data.z } \\" }"
  d = "\${ "}" } $\${ not { interpolation %%{ nor this"
  e = { x = { y = "}" }, z = [1, 2, { w = "]" }] }
}
# removed { from = terraform_data.hash }
// removed { from = terraform_data.slashes }
/* removed {
  from = terraform_data.block
  provisioner "local-exec" {}
} */
resource "terraform_data" "kept" {
  input = <<EOF
\${jsonencode({ a = "}" })}
  EOF
}
`);
    expect(s.removed).toEqual([]);
    expect(timing(s)).toEqual({ "terraform_data.kept": [] });
  });
  it("ends a heredoc only on a line that is the marker after trimming, as HCL does", () => {
    const s = one(
      [
        'resource "terraform_data" "a" {',
        "  input = <<EOF",
        "EOFX",
        "xEOF",
        "${",
        "EOF",
        "}",
        "  EOF  \t",
        "}",
        "removed {",
        "  from = terraform_data.gone",
        '  provisioner "local-exec" {',
        "    when = destroy",
        "  }",
        "}",
      ].join("\n"),
    );
    expect(s.removed.map((r) => r.address)).toEqual(["terraform_data.gone"]);
  });
  it("handles CRLF line endings and identifier labels", () => {
    const s = one(
      "resource terraform_data a {\r\n  provisioner local-exec {\r\n    when = destroy\r\n  }\r\n}\r\n",
    );
    expect(timing(s)).toEqual({ "terraform_data.a": ["local-exec:destroy"] });
  });
  it("reads when: absent, create, destroy (bare or quoted), and anything else as unknown", () => {
    const s = one(`
resource "terraform_data" "a" {
  provisioner "local-exec" { command = "x" }
  provisioner "local-exec" { when = create }
  provisioner "file" {
    when = destroy
  }
  provisioner "local-exec" { when = "destroy" }
  provisioner "remote-exec" { when = (destroy) }
  provisioner "remote-exec" { when = "destroy-ish" }
  provisioner "remote-exec" { when = "\${"destroy"}" }
  connection {
    type = "ssh"
  }
}
`);
    expect(timing(s)).toEqual({
      "terraform_data.a": [
        "local-exec:create",
        "local-exec:create",
        "file:destroy",
        "local-exec:destroy",
        "remote-exec:unknown",
        "remote-exec:unknown",
        "remote-exec:unknown",
      ],
    });
  });
  it("prefixes removed blocks and resources in modules", () => {
    const s = scan([
      { path: "", files: [] },
      {
        path: "module.a.module.b",
        files: [
          {
            name: "x.tf",
            text: 'removed {\n  from = module.c.terraform_data.r\n  provisioner "local-exec" {\n    when = destroy\n  }\n}\nremoved {\n  from = module.d\n}\nresource "aws_s3_bucket" "b" {}\n',
          },
        ],
      },
    ]);
    expect(s.removed.map((r) => [r.address, r.module])).toEqual([
      ["module.a.module.b.module.c.terraform_data.r", "module.a.module.b"],
    ]);
    expect([...s.resources.keys()]).toEqual([
      "module.a.module.b.aws_s3_bucket.b",
    ]);
  });
  it("skips files Terraform does not load and marks overridden resources unknown", () => {
    const s = scan([
      {
        path: "",
        files: [
          {
            name: "main.tf",
            text: 'resource "a" "b" {\n  provisioner "file" {}\n}\n',
          },
          {
            name: "z_override.tf",
            text: 'resource "a" "b" {\n  provisioner "file" { when = destroy }\n}\nremoved {\n  from = a.c\n  provisioner "file" {\n    when = destroy\n  }\n}\n',
          },
          { name: ".hidden.tf", text: "this is not hcl {" },
          { name: "backup.tf~", text: "this is not hcl {" },
          { name: "#autosave.tf#", text: "this is not hcl {" },
          { name: "notes.md", text: "this is not hcl {" },
          { name: "vars.tfvars", text: "this is not hcl {" },
        ],
      },
    ]);
    expect(timing(s)).toEqual({ "a.b": undefined });
    expect(s.removed.map((r) => r.address)).toEqual(["a.c"]);
    expect(configurationFileKind("override.tf.json")).toEqual({
      syntax: "json",
      override: true,
    });
    expect(configurationFileKind("main_override.tf")).toEqual({
      syntax: "native",
      override: true,
    });
    expect(configurationFileKind("overrides.tf")).toEqual({
      syntax: "native",
      override: false,
    });
  });
});

describe("source scan fails closed", () => {
  const cases: [string, string, RegExp][] = [
    [
      "an unterminated heredoc",
      "a = <<EOF\nremoved {}\n",
      /unterminated heredoc/,
    ],
    ["an unterminated string", 'a = "x\n', /newline in a quoted string/],
    ["an unterminated template", 'a = "${x', /unterminated template/],
    ["an unterminated comment", "/* removed {", /unterminated comment/],
    [
      "a heredoc marker with trailing text",
      "a = <<EOF x\nEOF\n",
      /must end its line/,
    ],
    ["unbalanced brackets", "a = [1, 2\n", /unbalanced/],
    ["mismatched brackets", "a = [1, 2)\n", /unbalanced/],
    ["an unknown character", "a = 1 ; b = 2\n", /unexpected character/],
    ["a non-ASCII identifier", "résumé = 1\n", /unexpected character/],
    ["a stray identifier", "removed\n", /expected `=` or a block/],
    ["an unclosed block", "removed {\n  from = a.b\n", /unclosed block/],
    ["a template label", 'resource "${x}" "b" {}\n', /two literal labels/],
    ["an escaped label", 'resource "a\\u0062" "b" {}\n', /two literal labels/],
    ["a resource with one label", 'resource "a" {}\n', /two literal labels/],
    [
      "a provisioner with a template label",
      'resource "a" "b" {\n  provisioner "${x}" {}\n}\n',
      /one literal label/,
    ],
    [
      "a dynamic provisioner",
      'resource "a" "b" {\n  dynamic "provisioner" {\n    content {}\n  }\n}\n',
      /dynamic provisioner/,
    ],
    [
      "a dynamic block with a template label",
      'resource "a" "b" {\n  dynamic "${x}" {\n    content {}\n  }\n}\n',
      /dynamic provisioner/,
    ],
    [
      "a removed block without from",
      'removed {\n  provisioner "local-exec" {}\n}\n',
      /exactly one `from`/,
    ],
    [
      "a removed block with two froms",
      "removed {\n  from = a.b\n  from = a.c\n}\n",
      /exactly one `from`/,
    ],
    [
      "a removed from with instance keys",
      'removed {\n  from = a.b["k"]\n}\n',
      /plain address/,
    ],
    [
      "a removed from that is a string",
      'removed {\n  from = "a.b"\n}\n',
      /plain address/,
    ],
    [
      "a removed from naming a data source",
      "removed {\n  from = data.a.b\n}\n",
      /managed resource or a module/,
    ],
    [
      "a removed module with provisioners",
      'removed {\n  from = module.m\n  provisioner "local-exec" {\n    when = destroy\n  }\n}\n',
      /for a module cannot carry provisioners/,
    ],
    [
      "a removed block with labels",
      'removed "x" {\n  from = a.b\n}\n',
      /takes no labels/,
    ],
    [
      "a block followed by more on its line",
      "a {} b = 1\n",
      /must end its line/,
    ],
  ];
  for (const [what, text, message] of cases)
    it(`on ${what}`, () => {
      const found = issues(text);
      expect(found).toHaveLength(1);
      expect(found[0]?.file).toBe("root/main.tf");
      expect(found[0]?.message).toMatch(message);
    });
  it("on a duplicate resource across files, naming the line", () => {
    const result = scanModuleSources([
      {
        path: "",
        files: [
          { name: "a.tf", text: 'resource "x" "y" {}\n' },
          { name: "b.tf", text: '\n\nresource "x" "y" {}\n' },
        ],
      },
    ]);
    expect(result).toEqual({
      ok: false,
      issues: [
        {
          file: "root/b.tf",
          line: 3,
          message: "resource x.y is declared more than once",
        },
      ],
    });
  });
  it("on a malformed or repeated module path", () => {
    expect(scanModuleSources([{ path: 'module.a["k"]', files: [] }]).ok).toBe(
      false,
    );
    expect(
      scanModuleSources([
        { path: "", files: [] },
        { path: "", files: [] },
      ]).ok,
    ).toBe(false);
  });
  it("reports every failing file, not just the first", () => {
    const result = scanModuleSources([
      {
        path: "",
        files: [
          { name: "a.tf", text: "a = <<EOF\n" },
          { name: "b.tf.json", text: "{" },
        ],
      },
    ]);
    expect(result.ok ? [] : result.issues.map((i) => i.file)).toEqual([
      "root/a.tf",
      "root/b.tf.json",
    ]);
  });
});

describe("source scan of .tf.json", () => {
  it("reads resources, provisioners in both shapes, and removed blocks", () => {
    const s = one(
      JSON.stringify({
        "//": "a comment",
        resource: {
          terraform_data: {
            a: {
              "//": "ignored",
              provisioner: [
                { "local-exec": { command: "x" } },
                { file: { when: "destroy" } },
              ],
            },
            b: {
              provisioner: {
                "local-exec": [{ when: "create" }, { when: "${destroy}" }],
              },
            },
          },
          aws_s3_bucket: [{ c: {} }],
        },
        removed: [
          {
            from: "terraform_data.gone",
            provisioner: { "local-exec": { when: "destroy" } },
          },
          { from: "module.m" },
        ],
      }),
      "main.tf.json",
    );
    expect(timing(s)).toEqual({
      "terraform_data.a": ["local-exec:create", "file:destroy"],
      "terraform_data.b": ["local-exec:create", "local-exec:unknown"],
      "aws_s3_bucket.c": [],
    });
    expect(s.removed.map((r) => r.address)).toEqual(["terraform_data.gone"]);
  });
  const cases: [string, string, RegExp][] = [
    [
      "duplicate keys",
      '{"removed": {"from": "a.b"}, "removed": {"from": "a.c"}}',
      /duplicate object key/,
    ],
    [
      "a nested duplicate key",
      '{"resource": {"a": {"b": {"provisioner": {"file": {}, "file": {}}}}}}',
      /duplicate object key/,
    ],
    [
      "a resource declared twice",
      '{"resource": {"a": {"b": [{}, {}]}}}',
      /declared more than once/,
    ],
    [
      "a comment at a label level",
      '{"resource": {"//": "x"}}',
      /comment where a block label/,
    ],
    [
      "a removed from with a template",
      '{"removed": {"from": "${a.b}"}}',
      /plain address/,
    ],
    [
      "a removed block without from",
      '{"removed": {"provisioner": {"file": {}}}}',
      /string `from`/,
    ],
    ["a block that is a string", '{"resource": "x"}', /block object/],
    [
      "a dynamic provisioner",
      '{"resource": {"a": {"b": {"dynamic": {"provisioner": {}}}}}}',
      /dynamic provisioner/,
    ],
    ["trailing text", '{"resource": {}} x', /after JSON/],
    ["a non-object document", "[]", /must hold an object/],
    ["malformed JSON", '{"a": tru}', /unexpected JSON value/],
    ["a raw control character", '{"a": "\u0001"}', /control character/],
  ];
  for (const [what, text, message] of cases)
    it(`fails closed on ${what}`, () => {
      expect(issues(text, "main.tf.json")[0]?.message).toMatch(message);
    });
});

describe("exclusion narrowed by provisioner timing", () => {
  const config = {
    resources: [
      resource("terraform_data.destroyOnly", { provisioners: ["local-exec"] }),
      resource("terraform_data.createOnly", { provisioners: ["local-exec"] }),
      resource("terraform_data.both", {
        provisioners: ["local-exec", "local-exec"],
      }),
      resource("terraform_data.mismatch", { provisioners: ["file"] }),
    ],
  };
  const sources = `
resource "terraform_data" "destroyOnly" {
  provisioner "local-exec" { when = destroy }
}
resource "terraform_data" "createOnly" {
  provisioner "local-exec" {}
}
resource "terraform_data" "both" {
  provisioner "local-exec" {}
  provisioner "local-exec" { when = destroy }
}
resource "terraform_data" "mismatch" {
  provisioner "local-exec" { when = destroy }
}
`;
  const options = exclusionOptionsFromScan(one(sources));
  const offending = (changes: [string, string[]][]) => {
    const outcome = analyzeProvisioners(
      plan(
        changes.map(([address, actions]) => ({ address, actions })),
        config,
      ),
      { ...EXCLUDE, mode: "reject" },
      options,
    );
    return outcome.outcome === "rejected"
      ? outcome.issues.map((i) => i.address)
      : [];
  };
  it("lets a create of a destroy-time-only resource and a delete of a creation-time-only one through", () => {
    expect(
      offending([
        ["terraform_data.destroyOnly", ["create"]],
        ["terraform_data.createOnly", ["delete"]],
      ]),
    ).toEqual([]);
  });
  it("still refuses the triggering direction, replaces, and mismatched lists", () => {
    expect(
      offending([
        ["terraform_data.destroyOnly", ["delete"]],
        ["terraform_data.createOnly", ["create"]],
        ["terraform_data.both", ["delete"]],
        ["terraform_data.mismatch", ["create"]],
      ]),
    ).toEqual([
      "terraform_data.destroyOnly",
      "terraform_data.createOnly",
      "terraform_data.both",
      "terraform_data.mismatch",
    ]);
    expect(
      offending([["terraform_data.destroyOnly", ["delete", "create"]]]),
    ).toEqual(["terraform_data.destroyOnly"]);
  });
  it("without timing, treats every provisioner as both", () => {
    const outcome = analyzeProvisioners(
      plan(
        [{ address: "terraform_data.destroyOnly", actions: ["create"] }],
        config,
      ),
      { ...EXCLUDE, mode: "reject" },
    );
    expect(outcome.outcome).toBe("rejected");
  });
});
