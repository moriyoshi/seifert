#!/usr/bin/env node
import { main } from "./main.js";

main(process.argv.slice(2), {
  out: (line) => process.stdout.write(`${line}\n`),
  err: (line) => process.stderr.write(`${line}\n`),
  environment: process.env,
}).then((code) => {
  process.exitCode = code;
});
