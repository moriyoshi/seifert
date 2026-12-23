import { afterEach, describe, expect, it } from "vitest";
import {
  type AwsCredentials,
  type CredentialsEndpoint,
  startCredentialsEndpoint,
} from "./credentials-endpoint.js";

const CREDS: AwsCredentials = {
  accessKeyId: "ASIAQWERTYUIOPASDFGH",
  secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
  sessionToken: "IQoJb3JpZ2luX2VjEXAMPLE",
  expiration: new Date("2099-01-01T00:00:00Z"),
};

let endpoint: CredentialsEndpoint | undefined;
afterEach(async () => {
  await endpoint?.close();
  endpoint = undefined;
});

describe("credentials endpoint", () => {
  it("serves the container-credentials protocol on loopback with a random token", async () => {
    const served: AwsCredentials[] = [];
    endpoint = await startCredentialsEndpoint({
      provider: { credentials: async () => CREDS },
      onServe: (c) => served.push(c),
    });
    expect(endpoint.fullUri).toMatch(
      /^http:\/\/127\.0\.0\.1:\d+\/credentials\/[0-9a-f]{32}$/,
    );
    expect(endpoint.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const response = await fetch(endpoint.fullUri, {
      headers: { authorization: endpoint.token },
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({
      AccessKeyId: CREDS.accessKeyId,
      SecretAccessKey: CREDS.secretAccessKey,
      Token: CREDS.sessionToken,
      Expiration: "2099-01-01T00:00:00.000Z",
    });
    expect(served).toEqual([CREDS]);
  });
  it("refuses a missing or wrong token, other methods and other paths", async () => {
    endpoint = await startCredentialsEndpoint({
      provider: { credentials: async () => CREDS },
    });
    const { fullUri, token } = endpoint;
    expect((await fetch(fullUri)).status).toBe(401);
    expect(
      (await fetch(fullUri, { headers: { authorization: `${token}x` } }))
        .status,
    ).toBe(401);
    expect(
      (await fetch(fullUri, { headers: { authorization: `Bearer ${token}` } }))
        .status,
    ).toBe(401);
    expect(
      (
        await fetch(fullUri, {
          method: "POST",
          headers: { authorization: token },
        })
      ).status,
    ).toBe(405);
    expect(
      (
        await fetch(new URL("/credentials", fullUri), {
          headers: { authorization: token },
        })
      ).status,
    ).toBe(404);
  });
  it("answers 500 without details when the provider fails or the credentials expired", async () => {
    endpoint = await startCredentialsEndpoint({
      provider: {
        credentials: async () => {
          throw new Error("AccessDenied: secret details");
        },
      },
    });
    const failed = await fetch(endpoint.fullUri, {
      headers: { authorization: endpoint.token },
    });
    expect(failed.status).toBe(500);
    expect(await failed.text()).not.toContain("secret details");
    await endpoint.close();
    endpoint = await startCredentialsEndpoint({
      provider: {
        credentials: async () => ({ ...CREDS, expiration: new Date(0) }),
      },
    });
    const expired = await fetch(endpoint.fullUri, {
      headers: { authorization: endpoint.token },
    });
    expect(await expired.json()).toMatchObject({ code: "CredentialsExpired" });
  });
});
