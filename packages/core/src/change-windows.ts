import { z } from "zod";

/**
 * Change windows (ARCHITECTURE.md, "Preconditions and safety checks"). A policy names an IANA time
 * zone, weekly `allow` windows in that zone's wall-clock time, and absolute `blackouts`. A job may
 * run at an instant when, for every policy that applies to its phase, the instant is inside one of
 * the policy's allow windows (when it has any) and inside none of its blackouts.
 *
 * Several policies combine by conjunction, so merging a request's policies into the stack's is a
 * plain union: a request can only add constraints, never relax one (strictest wins).
 *
 * `cover: "whole-job"` (the default) requires every instant from the job's start to its hard
 * deadline to be allowed; `cover: "start"` checks the start only. Wall-clock times have minute
 * precision and every current IANA offset is a whole number of minutes, so whether an instant is
 * allowed can change only on a whole minute: checking the start and each whole minute before the
 * deadline is exact. Only `Intl.DateTimeFormat` is used, so DST gaps and overlaps follow the zone's
 * rules (a window's wall-clock time that does not exist on a given day simply never occurs).
 */

export const WEEKDAYS = [
  "sun",
  "mon",
  "tue",
  "wed",
  "thu",
  "fri",
  "sat",
] as const;
export type Weekday = (typeof WEEKDAYS)[number];

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(timeZone: string): Intl.DateTimeFormat {
  let format = formatters.get(timeZone);
  if (!format) {
    format = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      weekday: "short",
      hour: "2-digit",
      minute: "2-digit",
    });
    formatters.set(timeZone, format);
  }
  return format;
}

/** Whether `Intl` knows the IANA time zone name. */
export function isTimeZone(name: string): boolean {
  if (!/^[A-Za-z][A-Za-z0-9_+-]*(?:\/[A-Za-z0-9_+-]+)*$/.test(name))
    return false;
  try {
    formatter(name);
    return true;
  } catch {
    return false;
  }
}

const SHORT_DAYS: Record<string, Weekday> = {
  Sun: "sun",
  Mon: "mon",
  Tue: "tue",
  Wed: "wed",
  Thu: "thu",
  Fri: "fri",
  Sat: "sat",
};

/** The weekday and minute of the day of an instant in a time zone. */
export function wallClock(
  instant: number,
  timeZone: string,
): { day: Weekday; minute: number } {
  let day: Weekday | undefined;
  let hour = Number.NaN;
  let minute = Number.NaN;
  for (const part of formatter(timeZone).formatToParts(new Date(instant))) {
    if (part.type === "weekday") day = SHORT_DAYS[part.value];
    else if (part.type === "hour") hour = Number(part.value);
    else if (part.type === "minute") minute = Number(part.value);
  }
  if (!day || !(hour >= 0 && hour < 24) || !(minute >= 0 && minute < 60))
    throw new Error(`cannot read the wall-clock time in ${timeZone}`);
  return { day, minute: hour * 60 + minute };
}

const clockTime = (allow24: boolean) =>
  z
    .string()
    .regex(
      allow24
        ? /^(?:(?:[01]\d|2[0-3]):[0-5]\d|24:00)$/
        : /^(?:[01]\d|2[0-3]):[0-5]\d$/,
      {
        message: allow24
          ? "must be HH:MM, 00:00 to 24:00"
          : "must be HH:MM, 00:00 to 23:59",
      },
    );

const minutesOf = (time: string) =>
  Number(time.slice(0, 2)) * 60 + Number(time.slice(3, 5));

const weeklyWindowSchema = z
  .strictObject({
    /** The days a window starts on. */
    days: z.array(z.enum(WEEKDAYS)).min(1),
    /** Inclusive. */
    start: clockTime(false),
    /** Exclusive. An end at or before the start runs past midnight into the next day. */
    end: clockTime(true),
  })
  .refine(
    (w) => minutesOf(w.start) !== minutesOf(w.end) % 1440 || w.end === "24:00",
    {
      message: "a window must not be empty; use 00:00 to 24:00 for a whole day",
      path: ["end"],
    },
  );

const instant = z.iso.datetime({ offset: true });

const blackoutSchema = z
  .strictObject({
    /** Inclusive; ISO 8601 with `Z` or an offset. */
    start: instant,
    /** Exclusive. */
    end: instant,
    reason: z.string().min(1).max(200).optional(),
  })
  .refine((b) => Date.parse(b.end) > Date.parse(b.start), {
    message: "a blackout must end after it starts",
    path: ["end"],
  });

export const changeWindowPolicySchema = z
  .strictObject({
    timeZone: z
      .string()
      .refine(isTimeZone, { message: "unknown IANA time zone" }),
    /** The job phases the policy applies to. */
    phases: z
      .array(z.enum(["plan", "apply"]))
      .min(1)
      .default(() => ["apply" as const]),
    cover: z.enum(["start", "whole-job"]).default("whole-job"),
    allow: z.array(weeklyWindowSchema).min(1).optional(),
    blackouts: z.array(blackoutSchema).min(1).optional(),
  })
  .refine((p) => p.allow !== undefined || p.blackouts !== undefined, {
    message: "a change window policy needs allow windows or blackouts",
  });

export type ChangeWindowPolicy = z.output<typeof changeWindowPolicySchema>;
export type WeeklyWindow = z.output<typeof weeklyWindowSchema>;

export const changeWindowsSchema = z.array(changeWindowPolicySchema).min(1);

/** Union of the two lists without exact duplicates: every policy must hold. */
export function mergeChangeWindows(
  stack: readonly ChangeWindowPolicy[] | undefined,
  request: readonly ChangeWindowPolicy[] | undefined,
): ChangeWindowPolicy[] | undefined {
  const out: ChangeWindowPolicy[] = [];
  const seen = new Set<string>();
  for (const policy of [...(stack ?? []), ...(request ?? [])]) {
    const key = JSON.stringify(policy);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(structuredClone(policy));
  }
  return out.length ? out : undefined;
}

const previousDay = (day: Weekday): Weekday =>
  WEEKDAYS[(WEEKDAYS.indexOf(day) + 6) % 7] as Weekday;

function insideWindow(
  window: WeeklyWindow,
  at: { day: Weekday; minute: number },
): boolean {
  const start = minutesOf(window.start);
  const end = minutesOf(window.end);
  if (start < end)
    return (
      window.days.includes(at.day) && at.minute >= start && at.minute < end
    );
  return (
    (window.days.includes(at.day) && at.minute >= start) ||
    (window.days.includes(previousDay(at.day)) && at.minute < end)
  );
}

/** Why an instant is not allowed by a policy, or `undefined` when it is. */
function refusal(policy: ChangeWindowPolicy, at: number): string | undefined {
  for (const blackout of policy.blackouts ?? [])
    if (at >= Date.parse(blackout.start) && at < Date.parse(blackout.end))
      return `inside the blackout ${blackout.start} to ${blackout.end}${blackout.reason ? ` (${blackout.reason})` : ""}`;
  if (policy.allow) {
    const clock = wallClock(at, policy.timeZone);
    if (!policy.allow.some((window) => insideWindow(window, clock)))
      return `outside every allowed window in ${policy.timeZone}`;
  }
  return undefined;
}

export interface ChangeWindowResult {
  path: string;
  passed: boolean;
  message: string;
}

const MINUTE = 60_000;

/**
 * Check a job against the change window policies that apply to its phase. `start` is now (from the
 * injected clock); `deadline` is the job's hard deadline, required when a policy covers the whole
 * job.
 */
export function evaluateChangeWindows(
  policies: readonly ChangeWindowPolicy[] | undefined,
  job: { phase: "plan" | "apply"; start: number; deadline?: number },
  path = "preconditions.changeWindows",
): { passed: boolean; results: ChangeWindowResult[] } {
  const results: ChangeWindowResult[] = [];
  for (const [i, policy] of (policies ?? []).entries()) {
    if (!policy.phases.includes(job.phase)) continue;
    const where = `${path}[${i}]`;
    if (policy.cover === "whole-job" && job.deadline === undefined) {
      results.push({
        path: where,
        passed: false,
        message: "the policy covers the whole job but the job has no deadline",
      });
      continue;
    }
    const end =
      policy.cover === "start"
        ? job.start
        : Math.max(job.start, job.deadline as number);
    let failure: { at: number; why: string } | undefined;
    const first = refusal(policy, job.start);
    if (first) failure = { at: job.start, why: first };
    for (
      let at = Math.floor(job.start / MINUTE) * MINUTE + MINUTE;
      !failure && at < end;
      at += MINUTE
    ) {
      const why = refusal(policy, at);
      if (why) failure = { at, why };
    }
    results.push(
      failure
        ? {
            path: where,
            passed: false,
            message: `${new Date(failure.at).toISOString()} is ${failure.why}`,
          }
        : {
            path: where,
            passed: true,
            message:
              policy.cover === "start"
                ? "the job starts inside the allowed times"
                : "the job runs inside the allowed times until its deadline",
          },
    );
  }
  return { passed: results.every((r) => r.passed), results };
}
