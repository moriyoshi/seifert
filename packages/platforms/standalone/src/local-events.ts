import { appendFile, readFile } from "node:fs/promises";
import type { NotificationEvent, Notifier } from "@moriyoshi/seifert-core";

/**
 * The `notifier-local-events` notifier: each event appended once, by its id, as one JSON line.
 * Ids already in the file (from an earlier process) are skipped too, so a redelivery after a
 * restart adds nothing.
 */
export function localEventsFile(path: string): Notifier {
  let seen: Promise<Set<string>> | undefined;
  const load = async () => {
    const ids = new Set<string>();
    const text = await readFile(path, "utf8").catch(() => "");
    for (const line of text.split("\n"))
      if (line.trim())
        try {
          ids.add((JSON.parse(line) as { id: string }).id);
        } catch {
          /* A torn last line from a crash: ignored. */
        }
    return ids;
  };
  return {
    async deliver(event: NotificationEvent) {
      seen ??= load();
      const ids = await seen;
      if (ids.has(event.id)) return;
      await appendFile(path, `${JSON.stringify(event)}\n`, { mode: 0o600 });
      ids.add(event.id);
    },
  };
}
