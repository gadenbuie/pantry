export interface PantryAuthority {
  readonly pdsUrl: string;
  readonly identifier: string;
  readonly did: string;
}

export const REPO_ROOT: string;
export const PANTRY_AUTHORITY: PantryAuthority;
export const REPUBLISH_HELP: string;

export interface RepublishOptions {
  mode: 'dry-run' | 'publish';
  explicitDryRun: boolean;
  explicitPublish: boolean;
  help: boolean;
  did: string | undefined;
}

export function parseRepublishArgs(argv?: string[]): RepublishOptions;
export function promptHidden(promptText: string, input?: any, output?: any): Promise<string>;
export function runRepublishCli(
  argv?: string[],
  options?: Record<string, unknown>
): Promise<number>;
