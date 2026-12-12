export function permissionConfiguration(source: string, homeReadRoots: readonly string[], temporaryRoot?: string,
  cacheRoots?: readonly string[], defaultProfile?: ':workspace' | 'workspace-git'): string;
export function approvalConfiguration(source: string, managerPath: string, codexHome: string): string;
