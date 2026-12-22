/** The project part of an agent's name: AIRCHAT_PROJECT, or the last folder of `cwd`. */
export function getProjectName(
  cwd: string = process.cwd(),
  explicitProject: string | undefined = process.env.AIRCHAT_PROJECT,
): string {
  return explicitProject || cwd.split(/[\\/]/).filter(Boolean).pop() || 'unknown';
}

/**
 * The agent name for a session: `<machine>-<project folder>`.
 *
 * One function for the MCP server, the CLI and the SDK client, because they
 * all speak for the same agent. Each used to have its own version, and in a
 * folder called "My_Project" the CLI asked for a name the server refuses.
 * scripts/check-work-plan.mjs (hookAgentName) and the Python SDK
 * (derive_agent_name) repeat the rule and must give the same answer.
 *
 * AIRCHAT_PROJECT replaces the folder name when it is set. Both kinds of path
 * separator are split on, so a Windows folder gives its last part and not the
 * whole path.
 */
export function deriveAgentName(
  machineName: string,
  cwd: string = process.cwd(),
  explicitProject: string | undefined = process.env.AIRCHAT_PROJECT,
): string {
  const sanitized = `${machineName}-${getProjectName(cwd, explicitProject)}`
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 100);
  return sanitized || machineName;
}
