export function planAgentsPin(input: {
  marketplace: string; marketplaceName: string; config: string; mode: 'install' | 'upgrade';
  readProvenance: () => Promise<string | undefined>; installedGitDir?: string | undefined; windowsRevision?: string | undefined;
  git: (args: string[]) => Promise<string>;
}): Promise<{ ref: string; fresh: boolean; changing: boolean } | null>;
export function setAgentsRef(text: string, ref: string, same: (a: unknown, b: unknown) => boolean): string;
export function verifyAgentsPin(text: string, revision: string, ref: string): void;
