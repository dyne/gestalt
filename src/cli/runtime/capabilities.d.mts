import type { CommandInvocation } from '../contracts.ts';
import type { RuntimeCommands } from './commands.ts';
import type { WindowsSandboxBackend } from './sandbox.ts';
export function launchCapabilities(commands: RuntimeCommands, invocation: CommandInvocation, manager: string,
  platform?: NodeJS.Platform, windowsSandbox?: WindowsSandboxBackend): Promise<number>;
