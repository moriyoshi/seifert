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
 *
 * Credential slots (S8): a slot's `planRoleArn` is assumed by the job role too, so it must be such a
 * role in the slot's account; an assume mode slot's `roleArn` is assumed by approvers only and may
 * not lie on that path (the job role could reach it); `target-roles` creates slot roles at
 * `/seifert-slots/<deployment>/`.
 */
export function registryIssues(
  deployment: Pick<DeploymentConfig, "name">,
  registry: StackRegistry,
): DeploymentValidationIssue[] {
  const issues: DeploymentValidationIssue[] = [];
  const path = `/seifert/${deployment.name}/`;
  const parts = (arn: string) => {
    const match = /^arn:aws(?:-cn|-us-gov)?:iam::([0-9]{12}):role(\/.*)$/.exec(
      arn,
    );
    return match
      ? { account: match[1] as string, rest: match[2] as string }
      : undefined;
  };
  for (const [name, stack] of registry) {
    const jobRoles: [string, string, string][] = [
      [
        `stacks.${name}.target.roleArn`,
        stack.target.roleArn,
        stack.target.accountId,
      ],
      [
        `stacks.${name}.planAccess.roleArn`,
        stack.planAccess.roleArn,
        stack.target.accountId,
      ],
    ];
    for (const [i, slot] of stack.credentials.slots.entries()) {
      const at = `stacks.${name}.credentials.slots.${i}`;
      if (slot.planRoleArn)
        jobRoles.push([`${at}.planRoleArn`, slot.planRoleArn, slot.accountId]);
      const role = slot.roleArn ? parts(slot.roleArn) : undefined;
      if (role?.rest.startsWith(path))
        issues.push({
          path: `${at}.roleArn`,
          message: `a slot role trusts approvers only and may not sit at ${path}, where the runner's job role may assume roles (target-roles creates slot roles at /seifert-slots/${deployment.name}/)`,
        });
    }
    for (const [at, arn, expected] of jobRoles) {
      const role = parts(arn);
      if (!role) continue;
      if (role.account !== expected)
        issues.push({
          path: at,
          message: `the role is in account ${role.account}, not ${expected}`,
        });
      if (
        !role.rest.startsWith(path) ||
        role.rest.slice(path.length).includes("/")
      )
        issues.push({
          path: at,
          message: `must be a role at the path ${path} (the target-roles module's); the runner's job role may assume no other`,
        });
    }
  }
  return issues;
}
