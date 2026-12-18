// Adapted from errtraq (https://github.com/moriyoshi/errtraq) scripts/layering.mjs
// at 49f7ff726f9be0533f1f8999ad5fd6e897b5d3a1, without the Workers bundle checks. See THIRD_PARTY_NOTICES.md.
import { builtinModules } from "node:module";
import { dirname, resolve, sep } from "node:path";
import ts from "typescript";

const builtins = new Set(builtinModules.map((s) => s.replace(/^node:/, "")));
const forbidden = new Set([
  "process",
  "Buffer",
  "global",
  "__dirname",
  "__filename",
  "setImmediate",
  "clearImmediate",
  "require",
  "createRequire",
]);
/** Third-party packages `core` and `http` may import; adding one means adding it here. */
const webStandardDependencies = ["zod", "hono"];
const isPackage = (specifier, name) =>
  specifier === name || specifier.startsWith(`${name}/`);

/**
 * The source files for the given root paths. TypeScript names a file by the path it was first
 * reached through, so a root that another root imports comes back absolute: compare resolved paths.
 */
export function rootSources(program, files) {
  const roots = new Set(files.map((file) => resolve(file)));
  return program
    .getSourceFiles()
    .filter((source) => roots.has(resolve(source.fileName)));
}

/** Enforce Web-standard `core` / `http` and the workspace import boundaries. */
export function findLayeringViolations(program, source, packageNames = {}) {
  const checker = program.getTypeChecker();
  const violations = [];
  const path = source.fileName.replaceAll("\\", "/");
  const restricted =
    /(?:^|\/)packages\/(?:core|http)\//.test(path) || path === "fixture.ts";
  const adapter = path.match(/(?:^|\/)packages\/adapters\/([^/]+)\//)?.[1];
  const platform = path.match(/(?:^|\/)packages\/platforms\/([^/]+)\//)?.[1];
  // The SPA's own code; its tooling (vite.config.ts, e2e/) is not restricted.
  const ui = /(?:^|\/)packages\/ui\/src\//.test(path);
  const cli = /(?:^|\/)packages\/cli\//.test(path);
  const aliases = new Set();
  function report(node) {
    const { line, character } = source.getLineAndCharacterOfPosition(
      node.getStart(source),
    );
    violations.push(
      `${source.fileName}:${line + 1}:${character + 1}: forbidden dependency or Node API ${node.getText(source)}`,
    );
  }
  function checkModule(node) {
    if (!ts.isStringLiteralLike(node)) {
      if (restricted) report(node);
      return;
    }
    const specifier = node.text;
    const bare = !specifier.startsWith(".") && !specifier.startsWith("/");
    if (
      restricted &&
      bare &&
      (builtins.has(specifier.replace(/^node:/, "")) ||
        !(
          isPackage(specifier, "@moriyoshi/seifert-core") ||
          webStandardDependencies.some((name) => isPackage(specifier, name)) ||
          (specifier === "vitest" && /\.test\.[cm]?[jt]sx?$/.test(path))
        ))
    )
      report(node);
    const target = bare
      ? Object.entries(packageNames).find(([name]) =>
          isPackage(specifier, name),
        )?.[1]
      : resolve(dirname(source.fileName), specifier).split(sep).join("/");
    const platformTarget = target?.match(
      /(?:^|\/)packages\/platforms\/([^/]+)(?:\/|$)/,
    )?.[1];
    // The CLI is the one consumer of platforms: it builds and generates them.
    if (platformTarget && platformTarget !== platform && !cli) report(node);
    // The browser SPA talks to the API over HTTP and shares no runtime code with the server
    // packages: no workspace package imports and no relative imports into another package's src.
    if (
      ui &&
      (specifier.startsWith("@moriyoshi/seifert-") ||
        (!bare &&
          /(?:^|\/)packages\/(?!ui\/)[^/]+\/(?:.+\/)?src\//.test(target ?? "")))
    )
      report(node);
    if (adapter && target) {
      const dest = target.match(/(?:^|\/)packages\/adapters\/([^/]+)/)?.[1];
      if (dest && dest !== adapter) report(node);
    }
  }
  function visit(node) {
    const parent = node.parent;
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer &&
      ts.isIdentifier(node.initializer) &&
      (node.initializer.text === "globalThis" ||
        aliases.has(node.initializer.text))
    )
      aliases.add(node.name.text);
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier
    )
      checkModule(node.moduleSpecifier);
    if (ts.isExternalModuleReference(node) && node.expression)
      checkModule(node.expression);
    if (ts.isCallExpression(node)) {
      if (
        node.expression.kind === ts.SyntaxKind.ImportKeyword &&
        node.arguments[0]
      )
        checkModule(node.arguments[0]);
      if (
        restricted &&
        ts.isIdentifier(node.expression) &&
        ["require", "createRequire"].includes(node.expression.text)
      )
        report(node.expression);
    }
    if (
      restricted &&
      ts.isIdentifier(node) &&
      forbidden.has(node.text) &&
      parent
    ) {
      const property =
        (ts.isPropertyAccessExpression(parent) && parent.name === node) ||
        ((ts.isPropertyAssignment(parent) ||
          ts.isMethodDeclaration(parent) ||
          ts.isPropertyDeclaration(parent) ||
          ts.isPropertySignature(parent) ||
          ts.isMethodSignature(parent)) &&
          parent.name === node);
      const globalProperty =
        ts.isPropertyAccessExpression(parent) &&
        parent.name === node &&
        ts.isIdentifier(parent.expression) &&
        (parent.expression.text === "globalThis" ||
          aliases.has(parent.expression.text));
      const local = checker
        .getSymbolAtLocation(node)
        ?.declarations?.some((d) => !d.getSourceFile().isDeclarationFile);
      const called =
        ts.isCallExpression(parent) &&
        parent.expression === node &&
        ["require", "createRequire"].includes(node.text);
      if (
        !called &&
        (globalProperty || (!property && !ts.isDeclarationName(node) && !local))
      )
        report(node);
    }
    if (
      restricted &&
      ts.isElementAccessExpression(node) &&
      ts.isIdentifier(node.expression) &&
      (node.expression.text === "globalThis" ||
        aliases.has(node.expression.text)) &&
      node.argumentExpression &&
      ts.isStringLiteralLike(node.argumentExpression) &&
      forbidden.has(node.argumentExpression.text)
    )
      report(node);
    ts.forEachChild(node, visit);
  }
  visit(source);
  return violations;
}
