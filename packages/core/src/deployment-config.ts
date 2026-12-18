// Forked from errtraq (https://github.com/moriyoshi/errtraq) packages/core/src/stack-config.ts (configReference only)
// at 49f7ff726f9be0533f1f8999ad5fd6e897b5d3a1. See THIRD_PARTY_NOTICES.md.
import { z } from "zod";
import {
  type EnvRef,
  isEnvRef,
  isVariableRef,
  type VariableRef,
} from "./deployment-model.js";

/** Config references resolve from the runtime environment, or from TF_VAR values at runtime. */
export function configReference<T extends z.ZodType>(schema: T) {
  return z.union([
    z.custom<EnvRef | VariableRef>(
      (value) =>
        isVariableRef(value) || (isEnvRef(value) && value.phase === "runtime"),
    ),
    schema,
  ]);
}
