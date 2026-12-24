// A fake `terraform` for the driver and job tests. It reads `.fake-terraform.json` from its
// working directory (the stack's root module), since its environment is the runner's scrubbed one:
//   version           what `version -json` reports (default 1.15.8)
//   selections        provider_selections after init
//   backend           the backend type init records (default "s3"; "none" records nothing)
//   modules           the modules.json entries init writes
//   plan, targeted    plan JSON files `show -json` prints for a full and a targeted plan
//   planOutput        extra text `plan` prints
//   fetchCredentials  `plan` fetches credentials from the endpoint, as the AWS SDK would
//   fetchSlots        [profile...]: `plan` reads each profile's IMDS endpoint from AWS_CONFIG_FILE
//                     and fetches its credentials with IMDSv2, as the AWS SDK for Go would
//   leakSlot          a profile whose secret key `plan` then prints (the scanner must stop it)
//   showReplace       [from, envName]: replace `from` in the shown JSON with that variable's value
//   apply             "ok" (default), "fail", or "hang" (ignores SIGINT, prints a lock error)
//   backendConfig     the backend configuration init records
//   forceUnlock       "ok" (default) or "fail"
// It records every invocation (arguments and environment) in `$TF_DATA_DIR/calls.jsonl`.
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

const args = process.argv.slice(2);
const config = JSON.parse(readFileSync(".fake-terraform.json", "utf8"));
const dataDir = process.env.TF_DATA_DIR;
mkdirSync(dataDir, { recursive: true });
appendFileSync(
  join(dataDir, "calls.jsonl"),
  `${JSON.stringify({ args, env: process.env })}\n`,
);
const fail = (message) => {
  process.stderr.write(`Error: ${message}\n`);
  process.exit(1);
};
const option = (name) =>
  args.find((a) => a.startsWith(`-${name}=`))?.slice(name.length + 2);
for (const required of ["-input=false", "-no-color"])
  if (["init", "plan", "apply"].includes(args[0]) && !args.includes(required))
    fail(`missing ${required}`);

switch (args[0]) {
  case "version": {
    const initialized = existsSync(join(dataDir, "initialized"));
    process.stdout.write(
      JSON.stringify({
        terraform_version: config.version ?? "1.15.8",
        platform: "linux_amd64",
        provider_selections: initialized ? (config.selections ?? {}) : {},
        terraform_outdated: false,
      }),
    );
    break;
  }
  case "init": {
    if (!args.includes("-lockfile=readonly"))
      fail("missing -lockfile=readonly");
    const cli = readFileSync(process.env.TF_CLI_CONFIG_FILE, "utf8");
    if (
      !/provider_installation \{\s+filesystem_mirror \{/.test(cli) ||
      /direct/.test(cli)
    )
      fail("the CLI configuration must name only a filesystem mirror");
    if (config.backend !== "none")
      writeFileSync(
        join(dataDir, "terraform.tfstate"),
        JSON.stringify({
          version: 3,
          backend: {
            type: config.backend ?? "s3",
            config: config.backendConfig ?? {},
          },
        }),
      );
    if (config.modules) {
      mkdirSync(join(dataDir, "modules"), { recursive: true });
      writeFileSync(
        join(dataDir, "modules", "modules.json"),
        JSON.stringify({ Modules: config.modules }),
      );
    }
    writeFileSync(join(dataDir, "initialized"), "");
    process.stdout.write("Terraform has been successfully initialized!\n");
    break;
  }
  case "plan": {
    const out = option("out");
    if (!out) fail("missing -out");
    const targets = args
      .filter((a) => a.startsWith("-target="))
      .map((a) => a.slice(8));
    writeFileSync(
      out,
      JSON.stringify({
        fake: targets.length ? config.targeted : config.plan,
        targets,
      }),
    );
    if (config.planOutput) process.stdout.write(config.planOutput);
    if (config.fetchCredentials) {
      const response = await fetch(
        process.env.AWS_CONTAINER_CREDENTIALS_FULL_URI,
        {
          headers: {
            authorization: process.env.AWS_CONTAINER_AUTHORIZATION_TOKEN,
          },
        },
      );
      const body = await response.json();
      process.stdout.write(
        `credentials ${response.status} ${Object.keys(body).sort().join(",")}\n`,
      );
    }
    if (config.fetchSlots) {
      const text = readFileSync(process.env.AWS_CONFIG_FILE, "utf8");
      for (const profile of config.fetchSlots) {
        const match = new RegExp(
          `\\[profile ${profile}\\]\\nec2_metadata_service_endpoint = (\\S+)`,
        ).exec(text);
        if (!match) {
          process.stdout.write(`slot ${profile} missing\n`);
          continue;
        }
        const base = match[1];
        const token = await (
          await fetch(`${base}latest/api/token`, {
            method: "PUT",
            headers: { "x-aws-ec2-metadata-token-ttl-seconds": "60" },
          })
        ).text();
        const headers = { "x-aws-ec2-metadata-token": token };
        const role = await (
          await fetch(`${base}latest/meta-data/iam/security-credentials/`, {
            headers,
          })
        ).text();
        const path = `${base}latest/meta-data/iam/security-credentials/${role}`;
        const response = await fetch(path, { headers });
        const body = await response.json();
        const v1 = await fetch(path);
        process.stdout.write(
          `slot ${profile} ${response.status} ${role} key-length ${body.AccessKeyId.length} key-char-9 ${body.AccessKeyId.slice(8, 9)} imdsv1 ${v1.status}\n`,
        );
        if (config.leakSlot === profile)
          process.stdout.write(`leak ${body.SecretAccessKey}\n`);
      }
      process.stdout.write(`default profile ${process.env.AWS_PROFILE}\n`);
    }
    process.stdout.write(
      `Plan: saved to ${out}${targets.length ? ` with ${targets.length} targets` : ""}\n`,
    );
    break;
  }
  case "show": {
    if (args[1] !== "-json") fail("expected show -json");
    const plan = JSON.parse(readFileSync(args.at(-1), "utf8"));
    let text = readFileSync(plan.fake, "utf8");
    if (config.showReplace)
      text = text.replaceAll(
        config.showReplace[0],
        process.env[config.showReplace[1]] ?? "",
      );
    process.stdout.write(text);
    break;
  }
  case "apply": {
    if (!existsSync(args.at(-1))) fail("no plan file");
    if (config.apply === "fail") fail("apply failed");
    if (config.apply === "hang") {
      process.on("SIGINT", () => {
        process.stdout.write(
          "Interrupt received.\nError releasing the state lock\n\nLock Info:\n  ID:        6f1c2b7e-0000-4000-8000-000000000001\n  Path:      bucket/key\n",
        );
      });
      process.stdout.write("terraform_data.x: Creating...\n");
      setInterval(() => {}, 1000);
      break;
    }
    process.stdout.write(
      "Apply complete! Resources: 1 added, 0 changed, 0 destroyed.\n",
    );
    break;
  }
  case "force-unlock": {
    if (args[1] !== "-force") fail("force-unlock without -force would prompt");
    if (config.forceUnlock === "fail") fail("failed to unlock state");
    process.stdout.write(
      `Terraform state has been successfully unlocked! (${args.at(-1)})\n`,
    );
    break;
  }
  default:
    fail(`unexpected command ${args[0]}`);
}
