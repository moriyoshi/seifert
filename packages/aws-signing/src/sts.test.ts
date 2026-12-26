import { describe, expect, it } from "vitest";
import { assumeRole, callerIdentity, StsError, xmlObject } from "./sts.js";

const credentials = async () => ({
  accessKeyId: "AKIDEXAMPLE",
  secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY",
});
const answering = (body: string, type: string) =>
  (async () =>
    new Response(body, {
      status: 200,
      headers: { "content-type": type },
    })) as typeof fetch;

/** STS's default XML answer, as an emulator (winterbaume) sends it whatever `accept` says. */
const ASSUMED = `<AssumeRoleResponse xmlns="https://sts.amazonaws.com/doc/2011-06-15/">
  <AssumeRoleResult><AssumedRoleUser><Arn>arn:aws:sts::123456789012:assumed-role/job/s</Arn></AssumedRoleUser><Credentials><AccessKeyId>ASIAEXAMPLE</AccessKeyId><Expiration>2026-12-26T14:40:32Z</Expiration><SecretAccessKey>secret&amp;key</SecretAccessKey><SessionToken>token</SessionToken></Credentials><PackedPolicySize>6</PackedPolicySize></AssumeRoleResult>
  <ResponseMetadata><RequestId>r</RequestId></ResponseMetadata>
</AssumeRoleResponse>`;

describe("STS answers", () => {
  it("reads the JSON answer and STS's default XML alike", async () => {
    const sts = (body: string, type: string) => ({
      region: "ap-northeast-1",
      fetch: answering(body, type),
    });
    const fromXml = await assumeRole(sts(ASSUMED, "text/xml"), credentials, {
      roleArn: "arn:aws:iam::123456789012:role/job",
      sessionName: "s",
      tags: {},
    });
    expect(fromXml).toEqual({
      accessKeyId: "ASIAEXAMPLE",
      secretAccessKey: "secret&key",
      sessionToken: "token",
      expiration: new Date("2026-12-26T14:40:32Z"),
    });
    const json = JSON.stringify({
      AssumeRoleResponse: {
        AssumeRoleResult: {
          Credentials: {
            AccessKeyId: "ASIAEXAMPLE",
            SecretAccessKey: "secret&key",
            SessionToken: "token",
            Expiration: Date.parse("2026-12-26T14:40:32Z") / 1000,
          },
        },
      },
    });
    expect(
      await assumeRole(sts(json, "application/json"), credentials, {
        roleArn: "arn:aws:iam::123456789012:role/job",
        sessionName: "s",
        tags: {},
      }),
    ).toEqual(fromXml);
    expect(
      await callerIdentity(
        sts(
          "<GetCallerIdentityResponse><GetCallerIdentityResult><Arn>arn:aws:sts::123456789012:assumed-role/job/s</Arn><UserId>AROA:s</UserId><Account>123456789012</Account></GetCallerIdentityResult></GetCallerIdentityResponse>",
          "text/xml",
        ),
        credentials,
      ),
    ).toEqual({
      account: "123456789012",
      arn: "arn:aws:sts::123456789012:assumed-role/job/s",
    });
  });

  it("refuses an answer that is neither", async () => {
    await expect(
      callerIdentity(
        { region: "ap-northeast-1", fetch: answering("nope", "text/plain") },
        credentials,
      ),
    ).rejects.toBeInstanceOf(StsError);
    expect(() => xmlObject("<a><b>x</a")).toThrow();
  });
});
