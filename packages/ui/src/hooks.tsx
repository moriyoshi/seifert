import { useCallback, useEffect, useRef, useState } from "react";
import { ApiError, get } from "./api.ts";
import { parseRoute, type Route, routePath } from "./model.ts";

/** The current route, from the History API (no router library). */
export function useRoute(): [Route, (route: Route) => void] {
  const [route, setRoute] = useState(() => parseRoute(location.pathname));
  useEffect(() => {
    const onPop = () => setRoute(parseRoute(location.pathname));
    addEventListener("popstate", onPop);
    return () => removeEventListener("popstate", onPop);
  }, []);
  const navigate = useCallback((next: Route) => {
    history.pushState(null, "", routePath(next));
    setRoute(next);
    scrollTo(0, 0);
  }, []);
  return [route, navigate];
}

export interface Resource<T> {
  data?: T;
  error?: ApiError;
  reload: () => void;
}
/** GET a BFF path, again every `pollMs` while `poll` holds (cursor polling, no streams). */
export function useResource<T>(
  path: string | undefined,
  options: { pollMs?: number; poll?: (data: T) => boolean } = {},
): Resource<T> {
  const [state, setState] = useState<{ data?: T; error?: ApiError }>({});
  const [tick, setTick] = useState(0);
  const reload = useCallback(() => setTick((t) => t + 1), []);
  const { pollMs } = options;
  // The predicate may be a new closure each render; it must not restart polling.
  const poll = useRef(options.poll);
  poll.current = options.poll;
  useEffect(() => {
    if (!path || tick < 0) return;
    let stop = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = async () => {
      try {
        const data = await get<T>(path);
        if (stop) return;
        setState({ data });
        if (pollMs && (!poll.current || poll.current(data)))
          timer = setTimeout(load, pollMs);
      } catch (error) {
        if (stop) return;
        setState((s) => ({
          ...s,
          error:
            error instanceof ApiError
              ? error
              : new ApiError(0, "unavailable", String(error)),
        }));
      }
    };
    void load();
    return () => {
      stop = true;
      if (timer) clearTimeout(timer);
    };
  }, [path, pollMs, tick]);
  return { ...state, reload };
}

/** The current time, ticking every second (for countdowns). */
export function useNow(): number {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  return now;
}
