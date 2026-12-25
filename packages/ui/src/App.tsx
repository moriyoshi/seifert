import { lazy, Suspense } from "react";
import type { Me } from "./api-types.ts";
import { useResource, useRoute } from "./hooks.tsx";
import { Failure, Link, Loading } from "./ui.tsx";

// One chunk per page (code splitting keeps every asset under the ALB's 1 MB response cap).
const Stacks = lazy(() => import("./pages/Stacks.tsx"));
const Stack = lazy(() => import("./pages/Stack.tsx"));
const Audit = lazy(() => import("./pages/Audit.tsx"));
const Job = lazy(() => import("./pages/Job.tsx"));
const Plan = lazy(() => import("./pages/Plan.tsx"));
const Queue = lazy(() => import("./pages/Queue.tsx"));

export function App() {
  const [route, navigate] = useRoute();
  const me = useResource<Me>("/me");
  return (
    <>
      <header>
        <nav>
          <strong>Seifert</strong>
          <Link to={{ page: "stacks" }} navigate={navigate}>
            Stacks
          </Link>
          <Link to={{ page: "queue" }} navigate={navigate}>
            My queue
          </Link>
        </nav>
        {me.data && (
          <span className="who">
            {me.data.principal.canonicalId} ({me.data.principal.actor})
            {me.data.recentAuth.required && !me.data.recentAuth.ok && (
              <span className="warn" title={me.data.recentAuth.message}>
                {" "}
                sign in again to approve or cancel
              </span>
            )}
          </span>
        )}
      </header>
      <main>
        <Failure error={me.error} />
        <Suspense fallback={<Loading />}>
          {route.page === "stacks" && <Stacks navigate={navigate} />}
          {route.page === "stack" && (
            <Stack name={route.stack} navigate={navigate} />
          )}
          {route.page === "audit" && (
            <Audit name={route.stack} navigate={navigate} />
          )}
          {route.page === "job" && <Job id={route.jobId} navigate={navigate} />}
          {route.page === "plan" && (
            <Plan
              id={route.planId}
              viewer={me.data?.principal.canonicalId}
              navigate={navigate}
            />
          )}
          {route.page === "queue" && <Queue navigate={navigate} />}
          {route.page === "not-found" && <p>No such page: {route.path}</p>}
        </Suspense>
      </main>
    </>
  );
}
