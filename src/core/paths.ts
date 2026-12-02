import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** Resolved filesystem paths for a crealoop workspace or global configuration. */
export interface CrealoopPaths {
  rootDir: string;
  configPath: string;
  credentialsPath: string;
  stateDir: string;
  browserProfileDir: string;
  pauseFilePath: string;
  workspaceDir?: string;
}

const SECRET_GITIGNORE_ENTRIES = [
  'credentials.json',
  '.crealoop/credentials.json',
  'browser-profile/'
] as const;

/**
 * Resolve crealoop config, credentials, state, browser-profile, and pause paths
 * for either a local `--workspace` directory or the user's OS config directory.
 */
export function resolveCrealoopPaths(opts?: {
  workspace?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
}): CrealoopPaths {
  const platform = opts?.platform ?? process.platform;
  const env = opts?.env ?? process.env;

  if (opts?.workspace) {
    const workspaceDir = path.resolve(opts.workspace);
    const rootDir = path.join(workspaceDir, '.crealoop');
    return {
      rootDir,
      configPath: path.join(rootDir, 'config.json'),
      credentialsPath: path.join(rootDir, 'credentials.json'),
      stateDir: path.join(rootDir, 'state'),
      browserProfileDir: path.join(rootDir, 'browser-profile'),
      pauseFilePath: path.join(rootDir, 'paused'),
      workspaceDir
    };
  }

  if (platform === 'win32') {
    const home = env.USERPROFILE || env.HOME || os.homedir();
    const appData = env.APPDATA || path.win32.join(home, 'AppData', 'Roaming');
    const rootDir = path.win32.join(appData, 'crealoop');
    return {
      rootDir,
      configPath: path.win32.join(rootDir, 'config.json'),
      credentialsPath: path.win32.join(rootDir, 'credentials.json'),
      stateDir: path.win32.join(rootDir, 'state'),
      browserProfileDir: path.win32.join(rootDir, 'browser-profile'),
      pauseFilePath: path.win32.join(rootDir, 'paused')
    };
  }

  const home = env.HOME || os.homedir();
  const xdgConfigHome = env.XDG_CONFIG_HOME?.trim();
  const configBase = xdgConfigHome ? xdgConfigHome : path.posix.join(home, '.config');
  const rootDir = path.posix.join(configBase, 'crealoop');
  return {
    rootDir,
    configPath: path.posix.join(rootDir, 'config.json'),
    credentialsPath: path.posix.join(rootDir, 'credentials.json'),
    stateDir: path.posix.join(rootDir, 'state'),
    browserProfileDir: path.posix.join(rootDir, 'browser-profile'),
    pauseFilePath: path.posix.join(rootDir, 'paused')
  };
}

/**
 * Ensure secret and browser-profile exclusions exist in `.gitignore` when inside
 * a Git repository; safely no-ops outside Git repositories.
 */
export function ensureGitignoreEntries(workspaceDir: string): {
  updated: boolean;
  added: string[];
} {
  const gitMarker = path.join(workspaceDir, '.git');
  if (!fs.existsSync(gitMarker)) {
    return { updated: false, added: [] };
  }

  const gitignorePath = path.join(workspaceDir, '.gitignore');
  const existing = fs.existsSync(gitignorePath) ? fs.readFileSync(gitignorePath, 'utf8') : '';
  const existingEntries = new Set(existing.split(/\r?\n/).map((line) => line.trim()));

  const added: string[] = [];
  for (const entry of SECRET_GITIGNORE_ENTRIES) {
    if (!existingEntries.has(entry)) {
      added.push(entry);
    }
  }

  if (added.length === 0) {
    return { updated: false, added: [] };
  }

  const prefix = existing.length > 0 && !existing.endsWith('\n') ? `${existing}\n` : existing;
  fs.writeFileSync(gitignorePath, `${prefix}${added.join('\n')}\n`, 'utf8');
  return { updated: true, added };
}
