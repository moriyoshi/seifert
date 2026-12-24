import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { sourceIdentityFor } from "@moriyoshi/seifert-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sourceIdentityOf } from "./aws-session.js";
import { startSlotEndpoints } from "./imds-endpoint.js";
import { scratchDir } from "./test-support/harness.js";

let dir: string;
beforeAll(async () => {
  dir = await scratchDir("imds");
});
afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

const creds = (id: string) => ({
  accessKeyId: `ASIA${id.toUpperCase()}0000000000000000`,
  secretAccessKey: `secret-${id}`,
  sessionToken: `token-${id}`,
  expiration: new Date("2099-01-01T00:00:00Z"),
});

describe("the per-slot IMDS endpoints", () => {
  it("serve each slot on its own loopback port with IMDSv2 only, and write the profiles", async () => {
    const served: string[] = [];
    const tokens: string[] = [];
    const endpoints = await startSlotEndpoints({
      slots: [
        { id: "a", provider: { credentials: async () => creds("a") } },
        { id: "b", provider: { credentials: async () => creds("b") } },
      ],
      configFile: join(dir, "aws-config"),
      onServe: (slot) => served.push(slot),
      onToken: (token) => tokens.push(token),
    });
    try {
      expect(endpoints.defaultProfile).toBe("seifert-slot-a");
      const text = await readFile(endpoints.configFile, "utf8");
      const [a, b] = endpoints.endpoints;
      expect(text).toBe(
        `[profile seifert-slot-a]\nec2_metadata_service_endpoint = ${a?.url}\n\n[profile seifert-slot-b]\nec2_metadata_service_endpoint = ${b?.url}\n`,
      );
      expect(a?.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/$/);
      expect(a?.url).not.toBe(b?.url);
      const base = b?.url as string;
      const put = (headers: Record<string, string>) =>
        fetch(`${base}latest/api/token`, { method: "PUT", headers });
      expect(
        (await put({ "x-aws-ec2-metadata-token-ttl-seconds": "0" })).status,
      ).toBe(400);
      expect(
        (
          await put({
            "x-aws-ec2-metadata-token-ttl-seconds": "60",
            "x-forwarded-for": "10.0.0.1",
          })
        ).status,
      ).toBe(403);
      const issued = await put({
        "x-aws-ec2-metadata-token-ttl-seconds": "60",
      });
      expect(issued.headers.get("x-aws-ec2-metadata-token-ttl-seconds")).toBe(
        "60",
      );
      const token = await issued.text();
      expect(tokens).toEqual([token]);
      const path = `${base}latest/meta-data/iam/security-credentials/`;
      expect((await fetch(path)).status).toBe(401);
      expect(
        (await fetch(path, { headers: { "x-aws-ec2-metadata-token": "no" } }))
          .status,
      ).toBe(401);
      const headers = { "x-aws-ec2-metadata-token": token };
      expect(await (await fetch(path, { headers })).text()).toBe(
        "seifert-slot-b",
      );
      expect((await fetch(`${path}seifert-slot-a`, { headers })).status).toBe(
        404,
      );
      const body = await (
        await fetch(`${path}seifert-slot-b`, { headers })
      ).json();
      expect(body).toMatchObject({
        Code: "Success",
        Type: "AWS-HMAC",
        AccessKeyId: creds("b").accessKeyId,
        SecretAccessKey: "secret-b",
        Token: "token-b",
        Expiration: "2099-01-01T00:00:00.000Z",
      });
      expect(served).toEqual(["b"]);
    } finally {
      await endpoints.close();
    }
  });

  it("expire session tokens and refuse expired credentials", async () => {
    let now = Date.parse("2026-12-25T00:00:00Z");
    const endpoints = await startSlotEndpoints({
      slots: [
        {
          id: "a",
          provider: {
            credentials: async () => ({
              ...creds("a"),
              expiration: new Date(now + 1000),
            }),
          },
        },
      ],
      configFile: join(dir, "aws-config-2"),
      now: () => now,
    });
    try {
      const base = endpoints.endpoints[0]?.url as string;
      const token = await (
        await fetch(`${base}latest/api/token`, {
          method: "PUT",
          headers: { "x-aws-ec2-metadata-token-ttl-seconds": "1" },
        })
      ).text();
      const headers = { "x-aws-ec2-metadata-token": token };
      const path = `${base}latest/meta-data/iam/security-credentials/seifert-slot-a`;
      expect((await fetch(path, { headers })).status).toBe(200);
      now += 2000;
      expect((await fetch(path, { headers })).status).toBe(401);
    } finally {
      await endpoints.close();
    }
  });
});

describe("SourceIdentity", () => {
  it("is the same in the runner and in core (the API's trial AssumeRole)", async () => {
    for (const id of [
      "email:alice@example.com",
      "gha:repo/123",
      "ok-already",
      `x:${"y".repeat(200)}`,
    ])
      expect(await sourceIdentityFor(id)).toBe(sourceIdentityOf(id));
  });
});
