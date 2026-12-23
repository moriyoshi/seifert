import { describe, expect, it } from "vitest";
import { SecretScanner } from "./redaction.js";

const KEY_ID = "ASIAQWERTYUIOPASDFGH";
const SECRET = "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY";

function chunked(scanner: SecretScanner, text: string, sizes: number[]) {
  const stream = scanner.stream();
  let emitted = "";
  let i = 0;
  let k = 0;
  while (i < text.length) {
    const size = sizes[k++ % sizes.length] as number;
    emitted += stream.push(text.slice(i, i + size));
    i += size;
  }
  emitted += stream.end();
  return { emitted, finding: stream.finding };
}

describe("secret scanner", () => {
  it("passes clean output through unchanged, whatever the chunking", () => {
    const scanner = new SecretScanner();
    const text = "Plan: 1 to add, 0 to change, 0 to destroy.\n".repeat(20);
    for (const sizes of [[1], [3, 7], [100], [text.length]])
      expect(chunked(scanner, text, sizes)).toEqual({
        emitted: text,
        finding: undefined,
      });
  });
  it("finds access key IDs and secret keys in context, but not AWS unique IDs", () => {
    const scanner = new SecretScanner();
    expect(scanner.scan(`id = "${KEY_ID}"`)).toEqual({
      pattern: "aws-access-key-id",
      offset: 6,
    });
    expect(scanner.scan("AKIAIOSFODNN7EXAMPLE")?.pattern).toBe(
      "aws-access-key-id",
    );
    expect(
      scanner.scan("role unique_id = AROAQWERTYUIOPASDFGHJ"),
    ).toBeUndefined();
    expect(scanner.scan("XASIAQWERTYUIOPASDFGH")).toBeUndefined();
    expect(scanner.scan(`aws_secret_access_key = ${SECRET}`)?.pattern).toBe(
      "aws-secret-access-key",
    );
    expect(scanner.scan(`"SecretAccessKey": "${SECRET}"`)?.pattern).toBe(
      "aws-secret-access-key",
    );
    expect(scanner.scan(`just a long value ${SECRET}`)).toBeUndefined();
    expect(scanner.scan(`token ghs_${"a".repeat(36)}`)?.pattern).toBe(
      "github-token",
    );
  });
  it("finds known values, raw and JSON-escaped, and refuses short ones", () => {
    const scanner = new SecretScanner();
    scanner.addKnownValue("session", 'tok"en/with\\quote+=');
    expect(scanner.scan('{"x": "tok\\"en/with\\\\quote+="}')?.pattern).toBe(
      "known:session",
    );
    expect(scanner.scan('tok"en/with\\quote+=')?.pattern).toBe("known:session");
    expect(() => scanner.addKnownValue("short", "abc")).toThrow(
      /shorter than 8/,
    );
  });
  it("catches a secret split across chunks at every position, and emits none of it", () => {
    const scanner = new SecretScanner();
    const token = `t${"x".repeat(60)}SESSION`;
    scanner.addKnownValue("session", token);
    for (const secret of [KEY_ID, token]) {
      const text = `${"line of output\n".repeat(5)}value: ${secret} trailing\n`;
      const at = text.indexOf(secret);
      for (let split = at - 2; split <= at + secret.length + 1; split++) {
        const stream = scanner.stream();
        const first = stream.push(text.slice(0, split));
        const second = stream.push(text.slice(split));
        const emitted = first + second + stream.end();
        expect(stream.finding?.offset).toBe(at);
        expect(text.startsWith(emitted)).toBe(true);
        expect(emitted.length).toBeLessThanOrEqual(at);
      }
      for (const sizes of [[1], [2, 5], [secret.length - 1]]) {
        const { emitted, finding } = chunked(scanner, text, sizes);
        expect(finding?.offset).toBe(at);
        expect(emitted.length).toBeLessThanOrEqual(at);
      }
    }
  });
  it("keeps the lookbehind across chunks", () => {
    const scanner = new SecretScanner();
    const text = `X${KEY_ID}`;
    for (let split = 0; split <= text.length; split++) {
      const stream = scanner.stream();
      stream.push(text.slice(0, split));
      stream.push(text.slice(split));
      stream.end();
      expect(stream.finding).toBeUndefined();
    }
  });
  it("withholds everything after a finding", () => {
    const scanner = new SecretScanner();
    const stream = scanner.stream();
    expect(stream.push(`a${"b".repeat(200)}`)).toBe(`a${"b".repeat(200 - 92)}`);
    expect(stream.push(` ${KEY_ID} `)).toBe("");
    expect(stream.push("more output")).toBe("");
    expect(stream.end()).toBe("");
    expect(stream.finding).toEqual({
      pattern: "aws-access-key-id",
      offset: 202,
    });
  });
});
