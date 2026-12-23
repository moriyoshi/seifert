import { describe, expect, it } from "vitest";
import {
  type ChangeWindowPolicy,
  changeWindowPolicySchema,
  evaluateChangeWindows,
  isTimeZone,
  mergeChangeWindows,
  wallClock,
} from "./change-windows.js";
import { mergePreconditions, preconditionsSchema } from "./preconditions.js";

const at = (iso: string) => Date.parse(iso);
const MIN = 60_000;

const policy = (input: unknown): ChangeWindowPolicy =>
  changeWindowPolicySchema.parse(input);

const officeHours = policy({
  timeZone: "Asia/Tokyo",
  allow: [
    { days: ["mon", "tue", "wed", "thu", "fri"], start: "09:00", end: "17:00" },
  ],
});

const check = (
  policies: ChangeWindowPolicy[],
  start: string,
  minutes?: number,
  phase: "plan" | "apply" = "apply",
) =>
  evaluateChangeWindows(policies, {
    phase,
    start: at(start),
    ...(minutes === undefined ? {} : { deadline: at(start) + minutes * MIN }),
  });

describe("change window schema", () => {
  it("defaults to apply jobs and whole-job cover", () => {
    expect(officeHours.phases).toEqual(["apply"]);
    expect(officeHours.cover).toBe("whole-job");
  });
  it("refuses unknown time zones, malformed times, empty windows and inverted blackouts", () => {
    const bad = (input: unknown) =>
      changeWindowPolicySchema.safeParse(input).success;
    expect(isTimeZone("Asia/Tokyo")).toBe(true);
    expect(isTimeZone("Mars/Olympus_Mons")).toBe(false);
    expect(isTimeZone("../etc")).toBe(false);
    expect(bad({ timeZone: "Mars/Olympus_Mons", blackouts: [] })).toBe(false);
    expect(bad({ timeZone: "UTC" })).toBe(false);
    expect(
      bad({
        timeZone: "UTC",
        allow: [{ days: ["mon"], start: "9:00", end: "17:00" }],
      }),
    ).toBe(false);
    expect(
      bad({
        timeZone: "UTC",
        allow: [{ days: ["mon"], start: "24:00", end: "01:00" }],
      }),
    ).toBe(false);
    expect(
      bad({
        timeZone: "UTC",
        allow: [{ days: ["mon"], start: "09:00", end: "09:00" }],
      }),
    ).toBe(false);
    expect(
      bad({
        timeZone: "UTC",
        allow: [{ days: ["mon"], start: "00:00", end: "00:00" }],
      }),
    ).toBe(false);
    expect(
      bad({
        timeZone: "UTC",
        allow: [{ days: ["mon"], start: "00:00", end: "24:00" }],
      }),
    ).toBe(true);
    expect(
      bad({
        timeZone: "UTC",
        allow: [{ days: ["xyz"], start: "00:00", end: "24:00" }],
      }),
    ).toBe(false);
    expect(
      bad({
        timeZone: "UTC",
        blackouts: [
          { start: "2026-12-28T00:00:00Z", end: "2026-12-27T00:00:00Z" },
        ],
      }),
    ).toBe(false);
    expect(
      bad({
        timeZone: "UTC",
        blackouts: [
          { start: "2026-12-28T00:00:00", end: "2026-12-29T00:00:00Z" },
        ],
      }),
    ).toBe(false);
    expect(
      bad({
        timeZone: "UTC",
        blackouts: [
          { start: "2026-12-28T00:00:00+09:00", end: "2026-12-29T00:00:00Z" },
        ],
      }),
    ).toBe(true);
    expect(bad({ timeZone: "UTC", blackouts: [], extra: 1 })).toBe(false);
  });
});

describe("change window evaluation", () => {
  it("reads the wall clock in the policy's zone", () => {
    expect(wallClock(at("2026-12-21T00:30:00Z"), "Asia/Tokyo")).toEqual({
      day: "mon",
      minute: 570,
    });
    expect(wallClock(at("2026-12-21T00:30:00Z"), "UTC")).toEqual({
      day: "mon",
      minute: 30,
    });
    expect(wallClock(at("2026-12-20T15:00:00Z"), "Asia/Tokyo")).toEqual({
      day: "mon",
      minute: 0,
    });
  });
  it("allows a job that starts and ends inside a window", () => {
    expect(check([officeHours], "2026-12-21T00:30:00Z", 45).passed).toBe(true);
  });
  it("refuses a job whose deadline passes the window's end, naming the first refused minute", () => {
    // Monday 16:30 in Tokyo with a 45-minute deadline: 17:00 (08:00Z) is outside.
    expect(check([officeHours], "2026-12-21T07:30:00Z", 45)).toEqual({
      passed: false,
      results: [
        {
          path: "preconditions.changeWindows[0]",
          passed: false,
          message:
            "2026-12-21T08:00:00.000Z is outside every allowed window in Asia/Tokyo",
        },
      ],
    });
    // The window end is exclusive: a deadline of exactly 17:00 fits.
    expect(check([officeHours], "2026-12-21T07:30:00Z", 30).passed).toBe(true);
  });
  it("with cover start, checks the start only", () => {
    const start = policy({ ...officeHours, cover: "start" });
    expect(check([start], "2026-12-21T07:30:00Z", 45).passed).toBe(true);
    expect(check([start], "2026-12-21T07:30:00Z").passed).toBe(true);
    expect(check([start], "2026-12-21T08:00:00Z").passed).toBe(false);
  });
  it("needs a deadline for whole-job cover", () => {
    expect(
      check([officeHours], "2026-12-21T00:30:00Z").results[0]?.message,
    ).toBe("the policy covers the whole job but the job has no deadline");
  });
  it("applies only to the policy's phases", () => {
    expect(check([officeHours], "2026-12-20T00:00:00Z", 10, "plan")).toEqual({
      passed: true,
      results: [],
    });
    const both = policy({ ...officeHours, phases: ["plan", "apply"] });
    expect(check([both], "2026-12-20T00:00:00Z", 10, "plan").passed).toBe(
      false,
    );
  });
  it("runs overnight windows into the next day", () => {
    const night = policy({
      timeZone: "Asia/Tokyo",
      allow: [{ days: ["fri"], start: "22:00", end: "02:00" }],
    });
    expect(check([night], "2026-12-25T13:30:00Z", 60).passed).toBe(true); // Fri 22:30
    expect(check([night], "2026-12-25T16:30:00Z", 29).passed).toBe(true); // Sat 01:30
    expect(check([night], "2026-12-25T16:30:00Z", 31).passed).toBe(false);
    expect(check([night], "2026-12-24T16:30:00Z", 10).passed).toBe(false); // Fri 01:30, Thursday not listed
  });
  it("refuses jobs that overlap a blackout", () => {
    const freeze = policy({
      timeZone: "UTC",
      blackouts: [
        {
          start: "2026-12-28T00:00:00+09:00",
          end: "2027-01-04T00:00:00+09:00",
          reason: "year end",
        },
      ],
    });
    expect(check([freeze], "2026-12-27T14:00:00Z", 30).passed).toBe(true);
    expect(
      check([freeze], "2026-12-27T14:30:00Z", 31).results[0]?.message,
    ).toBe(
      "2026-12-27T15:00:00.000Z is inside the blackout 2026-12-28T00:00:00+09:00 to 2027-01-04T00:00:00+09:00 (year end)",
    );
    expect(check([freeze], "2027-01-03T15:00:00Z", 30).passed).toBe(true);
  });
  it("follows DST: a wall-clock window that does not exist that day never occurs", () => {
    const nyc = policy({
      timeZone: "America/New_York",
      allow: [{ days: ["sun"], start: "02:00", end: "03:00" }],
    });
    // 01:59 EST is followed by 03:00 EDT on 2026-03-08.
    expect(check([nyc], "2026-03-08T06:59:00Z", 0).passed).toBe(false);
    expect(check([nyc], "2026-03-08T07:00:00Z", 0).passed).toBe(false);
    const span = policy({
      timeZone: "America/New_York",
      allow: [{ days: ["sun"], start: "01:00", end: "04:00" }],
    });
    expect(check([span], "2026-03-08T06:30:00Z", 60).passed).toBe(true);
  });
  it("checks every minute, not just the ends", () => {
    const two = policy({
      timeZone: "UTC",
      allow: [
        { days: ["mon"], start: "09:00", end: "10:00" },
        { days: ["mon"], start: "10:01", end: "11:00" },
      ],
    });
    expect(check([two], "2026-12-21T09:30:00Z", 60).results[0]?.message).toBe(
      "2026-12-21T10:00:00.000Z is outside every allowed window in UTC",
    );
  });
});

describe("change window merge", () => {
  it("is a union, so a request can only narrow", () => {
    const anyTime = policy({
      timeZone: "UTC",
      allow: [
        {
          days: ["sun", "mon", "tue", "wed", "thu", "fri", "sat"],
          start: "00:00",
          end: "24:00",
        },
      ],
    });
    const merged =
      mergeChangeWindows([officeHours], [anyTime, officeHours]) ?? [];
    expect(merged).toEqual([officeHours, anyTime]);
    expect(check(merged, "2026-12-20T00:00:00Z", 10).passed).toBe(false);
    expect(mergeChangeWindows(undefined, undefined)).toBeUndefined();
  });
  it("is part of the preconditions schema and merge", () => {
    const stack = preconditionsSchema.parse({ changeWindows: [officeHours] });
    const request = preconditionsSchema.parse({
      changeWindows: [
        {
          timeZone: "UTC",
          blackouts: [
            { start: "2026-12-24T00:00:00Z", end: "2026-12-26T00:00:00Z" },
          ],
        },
      ],
    });
    const { merged, issues } = mergePreconditions(stack, request);
    expect(issues).toEqual([]);
    expect(merged.changeWindows).toHaveLength(2);
    expect(mergePreconditions(stack, {}).merged.changeWindows).toEqual([
      officeHours,
    ]);
    expect(preconditionsSchema.safeParse({ changeWindows: [] }).success).toBe(
      false,
    );
  });
});
