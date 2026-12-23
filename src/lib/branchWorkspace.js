/** Whether a directory name reads as a branch or feature workspace. The name alone decides. */
export function isBranchWorkspace(name) {
  if (typeof name !== 'string') return false;
  return name.toLowerCase().split(/[\\/]/).some((part) => /^(?:branch|feature)(?:-|$)/.test(part));
}
