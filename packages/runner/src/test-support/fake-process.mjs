// A stand-in for `terraform` in the deadline supervisor's contract test. The first argument picks
// how it reacts to SIGINT:
//   ignore    ignores every SIGINT (only SIGKILL stops it)
//   graceful  exits 1 shortly after the first SIGINT, like Terraform finishing in-flight work
//   twice     ignores the first SIGINT and exits 130 on the second, like Terraform
//   spawner   starts a child (in its process group), prints its pid, then ignores SIGINT
//   orphan    starts a child (in its process group), prints its pid, then exits 0 at once
//   exit      prints its arguments and exits with the code given as the second argument
import { spawn } from "node:child_process";

const [mode, code] = process.argv.slice(2);
let interrupts = 0;
const keepAlive = () => setInterval(() => {}, 1000);

function child() {
  const sleeper = spawn(
    process.execPath,
    ["-e", "process.on('SIGINT', () => {}); setInterval(() => {}, 1000)"],
    {
      stdio: "ignore",
    },
  );
  process.stdout.write(`child ${sleeper.pid}\n`);
}

switch (mode) {
  case "ignore":
    process.on("SIGINT", () => process.stdout.write("interrupt ignored\n"));
    keepAlive();
    break;
  case "graceful":
    process.on("SIGINT", () => {
      process.stdout.write(
        "Interrupt received.\nGracefully shutting down...\n",
      );
      setTimeout(() => process.exit(1), 50);
    });
    keepAlive();
    break;
  case "twice":
    process.on("SIGINT", () => {
      interrupts++;
      if (interrupts === 1) process.stdout.write("Interrupt received.\n");
      else {
        process.stdout.write("Two interrupts received. Exiting immediately.\n");
        process.exit(130);
      }
    });
    keepAlive();
    break;
  case "spawner":
    process.on("SIGINT", () => {});
    child();
    keepAlive();
    break;
  case "orphan":
    child();
    process.exit(0);
    break;
  case "exit":
    process.stdout.write(`${JSON.stringify(process.argv.slice(4))}\n`);
    process.exit(Number(code ?? 0));
    break;
  default:
    process.stderr.write(`unknown mode ${mode}\n`);
    process.exit(2);
}
process.stdout.write("started\n");
