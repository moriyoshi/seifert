import { statSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { main } from "./main.js";

const ROOT = join(import.meta.dirname, "../../..");
const EXAMPLE = join(ROOT, "deployments/standalone-example");
const directories: string[] = [];
afterAll(async () => {
  for (const d of directories) await rm(d, { recursive: true, force: true });
});

describe("seifert standalone serve", () => {
  it("serves the example deployment's API and dashboard until stopped", async () => {
    const state = await mkdtemp(join(tmpdir(), "seifert-standalone-cli-"));
    directories.push(state);
    // The example reads its paths and ports when it is loaded; no terraform runs here.
    const saved = { ...process.env };
    Object.assign(process.env, {
      SEIFERT_STATE_DIR: state,
      SEIFERT_TERRAFORM: "/nonexistent/terraform",
      SEIFERT_RUNNER: "/nonexistent/runner.mjs",
      SEIFERT_API_PORT: "0",
      SEIFERT_SERVICES_PORT: "0",
      SEIFERT_DASHBOARD_PORT: "0",
    });
    const out: string[] = [];
    const err: string[] = [];
    let stop = () => {};
    const stopped = new Promise<void>((resolve) => {
      stop = resolve;
    });
    try {
      const running = main(
        [
          "standalone",
          "serve",
          "--deployment",
          join(EXAMPLE, "deployment.ts"),
          "--registry",
          join(EXAMPLE, "stacks.json"),
          "--terraform-version",
          "1.15.8",
        ],
        {
          out: (line) => out.push(line),
          err: (line) => err.push(line),
          environment: {
            SEIFERT_VAULT_KEY: Buffer.from(
              crypto.getRandomValues(new Uint8Array(32)),
            ).toString("base64"),
          },
          stop: stopped,
        },
      );
      const started = Date.now();
      while (!out.some((l) => l.startsWith("dashboard: "))) {
        if (err.length || Date.now() - started > 20_000)
          throw new Error(err.join("\n") || "the command did not start");
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      const urlOf = (prefix: string) =>
        out.find((l) => l.startsWith(prefix))?.slice(prefix.length) as string;
      expect(out[0]).toBe(
        "deployment seifert-local: 1 stacks, terraform 1.15.8",
      );
      const api = urlOf("api: ");
      const dashboard = urlOf("dashboard: ");
      expect(out).toContain(
        `  sign in as alice: ${dashboard}/_dev/login?user=alice`,
      );
      // The API wants a token: one from the local issuer (its key in the state directory).
      expect((await fetch(`${api}/v1/stacks`)).status).toBe(401);
      const minted: string[] = [];
      expect(
        await main(
          [
            "standalone",
            "token",
            "--deployment",
            join(EXAMPLE, "deployment.ts"),
            "--sub",
            "ci",
            "--human",
            "--ttl",
            "10m",
          ],
          {
            out: (line) => minted.push(line),
            err: (line) => err.push(line),
            environment: {},
          },
        ),
      ).toBe(0);
      expect(statSync(join(state, "local-issuer.jwk")).mode & 0o777).toBe(
        0o600,
      );
      const me = await fetch(`${api}/v1/me`, {
        headers: { authorization: `Bearer ${minted[0]}` },
      });
      expect(me.status).toBe(200);
      expect(await me.json()).toMatchObject({
        principal: { canonicalId: "local:ci", actor: "human" },
      });
      const claims = JSON.parse(
        Buffer.from(minted[0]?.split(".")[1] as string, "base64url").toString(),
      );
      expect(claims.exp - claims.iat).toBe(600);
      // The dashboard signs alice in and shows her the demo stack.
      const login = await fetch(`${dashboard}/_dev/login?user=alice`, {
        redirect: "manual",
      });
      const cookie = login.headers.get("set-cookie")?.split(";")[0] as string;
      expect(cookie).toBeTruthy();
      const stacks = await fetch(`${dashboard}/api/v1/stacks`, {
        headers: { cookie },
      });
      expect(stacks.status).toBe(200);
      expect(JSON.stringify(await stacks.json())).toContain('"demo"');
      stop();
      expect(await running).toBe(0);
      expect(out.at(-1)).toBe("stopped");
    } finally {
      stop();
      process.env = saved;
    }
  });

  it("mints no token without a local issuer, past its lifetime, or with a reserved claim", async () => {
    const state = await mkdtemp(join(tmpdir(), "seifert-standalone-cli-"));
    directories.push(state);
    const saved = { ...process.env };
    Object.assign(process.env, {
      SEIFERT_STATE_DIR: state,
      SEIFERT_TERRAFORM: "/nonexistent/terraform",
    });
    const run = async (args: string[], deployment = EXAMPLE) => {
      const err: string[] = [];
      const code = await main(
        [
          "standalone",
          "token",
          "--deployment",
          join(deployment, "deployment.ts"),
          ...args,
        ],
        { out: () => {}, err: (line) => err.push(line), environment: {} },
      );
      return { code, err: err.join("\n") };
    };
    try {
      expect(await run(["--ttl", "2d"])).toMatchObject({
        code: 1,
        err: expect.stringMatching(/--ttl .* at most 86400 s/),
      });
      expect(await run(["--claim", "iss=x"])).toMatchObject({
        code: 1,
        err: expect.stringMatching(/--claim iss: set by the command/),
      });
      expect(
        await run([], join(ROOT, "deployments/aws-example")),
      ).toMatchObject({
        code: 1,
        err: expect.stringMatching(/uses the aws platform/),
      });
    } finally {
      process.env = saved;
    }
  });

  it("refuses a deployment of another platform", async () => {
    const err: string[] = [];
    const code = await main(
      [
        "standalone",
        "serve",
        "--deployment",
        join(ROOT, "deployments/aws-example/deployment.ts"),
        "--registry",
        join(ROOT, "deployments/aws-example/stacks.json"),
      ],
      { out: () => {}, err: (line) => err.push(line), environment: {} },
    );
    expect(code).toBe(1);
    expect(err.join("\n")).toMatch(
      /platform: .* uses the aws platform; seifert standalone runs the standalone platform only/,
    );
  });
});
