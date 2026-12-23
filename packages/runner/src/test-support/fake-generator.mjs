// A fake generator (standing in for `errtraq infra generate`) for the job tests. It reads
// `.fake-generator.json` from its working directory (the stack's path in the fetched source):
//   files    { name: content } written into --out (the generated root)
//   env      write its environment to --out/env.json
//   random   write a file with random content (a non-deterministic generator)
//   print    text to print on stdout
//   hang     ignore SIGINT and never exit
//   exit     exit with this code after writing
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const args = process.argv.slice(2);
const at = (name) => args[args.indexOf(name) + 1];
if (
  args[0] !== "infra" ||
  args[1] !== "generate" ||
  at("--module-source") !== "vendor"
) {
  process.stderr.write(`unexpected arguments ${JSON.stringify(args)}\n`);
  process.exit(64);
}
readFileSync(at("--stack"));
const config = JSON.parse(readFileSync(".fake-generator.json", "utf8"));
const out = at("--out");
for (const [name, content] of Object.entries(config.files ?? {})) {
  mkdirSync(dirname(join(out, name)), { recursive: true });
  writeFileSync(join(out, name), content);
}
if (config.env)
  writeFileSync(join(out, "env.json"), JSON.stringify(process.env));
if (config.random) writeFileSync(join(out, "random.txt"), randomUUID());
if (config.print) process.stdout.write(config.print);
if (config.hang) {
  process.on("SIGINT", () => {});
  setInterval(() => {}, 1000);
} else process.exit(config.exit ?? 0);
