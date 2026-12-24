import type {
  DeploymentConfig,
  DeploymentValidationIssue,
  StackRegistry,
} from "@moriyoshi/seifert-core";

/**
 * The aws platform's checks of a compiled stack registry (the CLI runs them with
 * `parseStackRegistry`): every stack's plan and target roles are `target-roles` roles of this
 * deployment, at the path `/seifert/<deployment>/` in the stack's own account. The runner's job
 * role may assume exactly those (`ecs-runner`), so a role elsewhere would fail at run time; it is
 * refused here instead, naming the setting.
 */
export function registryIssues(
  deployment: Pick<DeploymentConfig, "name">,
  registry: StackRegistry,
): DeploymentValidationIssue[] {
  const issues: DeploymentValidationIssue[] = [];
  const path = `/seifert/${deployment.name}/`;
  for (const [name, stack] of registry) {
    for (const [at, arn] of [
      [`stacks.${name}.target.roleArn`, stack.target.roleArn],
      [`stacks.${name}.planAccess.roleArn`, stack.planAccess.roleArn],
    ] as const) {
      const match =
        /^arn:aws(?:-cn|-us-gov)?:iam::([0-9]{12}):role(\/.*)$/.exec(arn);
      if (!match) continue;
      const [, account, rest] = match as unknown as [string, string, string];
      if (account !== stack.target.accountId)
        issues.push({
          path: at,
          message: `the role is in account ${account}, not the stack's ${stack.target.accountId}`,
        });
      if (!rest.startsWith(path) || rest.slice(path.length).includes("/"))
        issues.push({
          path: at,
          message: `must be a role at the path ${path} (the target-roles module's); the runner's job role may assume no other`,
        });
    }
  }
  return issues;
}
