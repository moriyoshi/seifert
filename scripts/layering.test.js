import ts from "typescript";
import { describe, expect, it } from "vitest";
import { findLayeringViolations } from "./layering.mjs";

function checkAt(name, code) {
  const options = { noLib: true };
  const host = ts.createCompilerHost(options);
  const original = host.getSourceFile;
  host.getSourceFile = (file, ...args) =>
    file === name
      ? ts.createSourceFile(name, code, ts.ScriptTarget.Latest, true)
      : original(file, ...args);
  const program = ts.createProgram([name], options, host);
  return findLayeringViolations(program, program.getSourceFile(name));
}
const check = (code) => checkAt("fixture.ts", code);

describe("layering checker", () => {
  it("permits property names and locally bound identifiers", () => {
    expect(
      check(
        "const foo = { process() {}, Buffer: 1 }; foo.process(); function f(process: string) { return process; }",
      ),
    ).toEqual([]);
  });
  it("rejects Node imports and global references in core", () => {
    expect(
      check(
        'import "node:fs"; process.exit(); Buffer.from("x"); globalThis.process; globalThis["Buffer"];',
      ),
    ).toHaveLength(5);
  });
  it("allows only the declared packages in core", () => {
    expect(
      check('import "zod"; import "hono/http-exception"; import "./x";'),
    ).toEqual([]);
    expect(check('import "@moriyoshi/seifert-core/x";')).toEqual([]);
    expect(check('import "@aws-sdk/client-sts";')).toHaveLength(1);
  });
  it("leaves the runner free to use Node", () => {
    expect(
      checkAt("packages/runner/src/x.ts", 'import "node:child_process";'),
    ).toEqual([]);
  });
  it("keeps adapters independent of each other", () => {
    expect(
      checkAt(
        "packages/adapters/store-dynamodb/src/x.ts",
        'import "../../blob-s3/src/index";',
      ),
    ).toHaveLength(1);
  });
  it("keeps the browser UI independent of the server packages", () => {
    const ui = "packages/ui/src/x.ts";
    expect(checkAt(ui, 'import "zod"; import "./y";')).toEqual([]);
    expect(checkAt(ui, 'import "@moriyoshi/seifert-core";')).toHaveLength(1);
    expect(checkAt(ui, 'import "../../core/src/index";')).toHaveLength(1);
  });
});
