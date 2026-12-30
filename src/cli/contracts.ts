/** Migration inventory, not a replacement parser. public/gestalt owns dispatch until cutover. */
export const commandNames = [
  'install', 'agents', 'update', 'update-restart', 'cli', 'mobile', 'scratch', 'clean',
  'serena', 'playwright', 'path', 'skills', 'skills-export', 'skills-import',
  'doctor', 'version', 'codex', 'help', 'source-excludes',
] as const;
export const internalCommandNames = [
  '__updated-manager', '__update-restart-worker', '__codex-app-server', '__local-login',
  '__cli-owned', '__scratch-hook',
] as const;
export const commandAliases = { '--help': 'help', '-h': 'help', '--version': 'version', '-V': 'version' } as const;
export const retiredCommandNames = ['xerj'] as const;
export const updateComponents = ['all', 'gestalt', 'mobile', 'serena', 'playwright', 'codex'] as const;
export const scratchEnvironmentNames = ['GESTALT_SESSION_TMP_CONTEXT', 'TMPDIR', 'TMP', 'TEMP'] as const;

export type CommandName = typeof commandNames[number];
export type TargetPlatform = 'win32' | 'darwin' | 'linux';
export type TargetArchitecture = 'x64' | 'arm64';
export type Environment = Readonly<Record<string, string | undefined>>;
export type Bytes = Uint8Array;

export type CodexProtocolDirection = 'client-request' | 'server-request' | 'client-response' | 'notification' | 'result';
/** Trusted host verifies native output association, including newly created/forked IDs. */
export type CodexThreadOutput = Readonly<{
  kind: 'result' | 'notification'; method: string; threadId: string;
  requestedThreadId: string | null; turnId: string | null;
}>;
/** Caller passes tokens, never shell source. Diagnostics stay off protocol stdout. */
export interface CommandInvocation {
  readonly argv: readonly string[];
  readonly cwd: string;
  readonly environment: Environment;
  /** Trusted account host revocation source; never deserialized from argv/env. */
  readonly accountSignal?: AbortSignal;
  readonly accountSession?: {
    nativeExecutable: string;
    validateRequest(method: string, params: unknown): Promise<void>;
    validateResult(): Promise<void>;
    authorizeProtocol?(direction: CodexProtocolDirection, method: string, value: unknown, request?: unknown): Promise<void>;
    validateOutput(output: CodexThreadOutput): Promise<void>;
    retainUnknown?(): void;
  };
}
export interface CommandStreams {
  readonly stdin: AsyncIterable<Bytes>;
  stdout(bytes: Bytes): Promise<void>;
  stderr(bytes: Bytes): Promise<void>;
}
export type CommandHandler = (invocation: CommandInvocation, streams: CommandStreams) => Promise<number>;

/** Paths are target-native; implementations must reject escapes and redirected write targets. */
export interface PathPort {
  resolve(...parts: string[]): string;
  join(...parts: string[]): string;
  canonical(path: string): Promise<string>;
  assertContained(root: string, candidate: string): Promise<void>;
}
/** Resolution handles native binaries and npm shims without interpolating user arguments. */
export interface ExecutablePort {
  resolve(name: string, environment: Environment): Promise<string | null>;
}
export interface ProcessIdentity {
  readonly pid: number;
  /** OS creation identity; PID alone cannot authorize a signal or recovery. */
  readonly started: string;
  readonly executable: string;
}
export type ProcessResult =
  | { readonly kind: 'exit'; readonly code: number }
  | { readonly kind: 'signal'; readonly signal: string }
  | { readonly kind: 'spawn-error'; readonly message: string };
export interface ProcessPort {
  run(executable: string, invocation: CommandInvocation, streams: CommandStreams): Promise<ProcessResult>;
  identity(pid: number): Promise<ProcessIdentity | null>;
  signal(expected: ProcessIdentity, signal: 'interrupt' | 'terminate'): Promise<boolean>;
}
/** A lease belongs to one live kernel ownership object, never to a PID lookup. */
export type OwnershipClaim =
  | { readonly kind: 'unknown'; readonly lease: string; readonly reason: string }
  | { readonly kind: 'active'; readonly lease: string; readonly backend: string }
  | { readonly kind: 'released'; readonly lease: string; readonly backend: string; readonly result: ProcessResult };
export type OwnedProcessResult = ProcessResult | { readonly kind: 'unknown'; readonly message: string };
export interface OwnedProcessLease {
  readonly id: string;
  claim(): OwnershipClaim;
  /** Observed command outcome, independent of whether descendant cleanup is certified. */
  readonly result: Promise<OwnedProcessResult>;
  readonly completed: Promise<OwnershipClaim>;
  /** Concurrent stops share one operation. A deadline produces unknown, never release. */
  stop(): Promise<OwnershipClaim>;
}
export interface OwnedProcessPort {
  launch(executable: string, invocation: CommandInvocation, streams: CommandStreams,
    limits?: { readonly graceMs?: number; readonly deadlineMs?: number }): Promise<OwnedProcessLease>;
}
export interface OwnedConsolePort {
  launchConsole(executable: string, invocation: CommandInvocation, streams: CommandStreams,
    limits?: { readonly graceMs?: number; readonly deadlineMs?: number }): Promise<OwnedProcessLease>;
}
export interface TerminalSize {
  readonly columns: number;
  readonly rows: number;
}
/** Fresh owned terminal, with stdout/stderr merged by the terminal itself.
 * Bytes include terminal echo and VT/control sequences. A finite input stream
 * requests bounded stop after its queued bytes drain; it cannot half-close a
 * terminal. Send control bytes explicitly for application-level EOF/interrupt.
 */
export interface OwnedTerminalStreams {
  readonly input: AsyncIterable<Bytes>;
  output(bytes: Bytes): Promise<void>;
}
export interface OwnedTerminalLease extends OwnedProcessLease {
  resize(size: TerminalSize): Promise<void>;
}
export interface OwnedTerminalPort {
  launchTerminal(executable: string, invocation: CommandInvocation, streams: OwnedTerminalStreams,
    size: TerminalSize, limits?: { readonly graceMs?: number; readonly deadlineMs?: number }): Promise<OwnedTerminalLease>;
}
/** Fail closed if ownership/privacy cannot be proved, including Windows ACLs. */
export interface PrivateStoragePort {
  assertPrivate(path: string, kind: 'file' | 'directory'): Promise<void>;
  createDirectory(path: string): Promise<void>;
  /** Exclusive staged write + durable atomic replacement; no symlink/hardlink targets. */
  replaceFile(path: string, bytes: Bytes): Promise<void>;
  acquireLock(path: string): Promise<{ release(): Promise<void> }>;
}
export interface ArchiveMember {
  readonly path: string;
  readonly kind: 'file' | 'directory' | 'symlink' | 'hardlink';
}
export interface ArchivePort {
  list(archive: string): Promise<readonly ArchiveMember[]>;
  /** Validate all members before extraction; reject escapes, links and unexpected roots. */
  extract(archive: string, stagingDirectory: string, expectedRoot: string): Promise<void>;
  create(sourceDirectory: string, destination: string): Promise<void>;
}
export interface IpcPort {
  /** Private local endpoint: Unix socket or Windows named pipe; never implicit TCP. */
  connect(endpoint: string, expectedOwner: ProcessIdentity): Promise<CommandStreams>;
}
export interface PlatformPorts {
  readonly platform: TargetPlatform;
  readonly architecture: TargetArchitecture;
  readonly paths: PathPort;
  readonly executables: ExecutablePort;
  readonly processes: ProcessPort;
  readonly storage: PrivateStoragePort;
  readonly archives: ArchivePort;
  readonly ipc: IpcPort;
}
