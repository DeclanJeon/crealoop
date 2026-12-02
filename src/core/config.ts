import fs from 'node:fs';
import path from 'node:path';
import type { CrealoopConfig, ProfileConfig } from '../types.js';

/** Load and validate the crealoop configuration file from disk. */
export function loadConfig(configPath: string): CrealoopConfig {
  const raw = fs.readFileSync(configPath, 'utf8');
  const parsed = JSON.parse(raw) as Partial<CrealoopConfig>;
  if (
    !parsed ||
    typeof parsed !== 'object' ||
    (parsed.locale !== 'en' && parsed.locale !== 'ko') ||
    typeof parsed.active_profile !== 'string' ||
    !parsed.profiles ||
    typeof parsed.profiles !== 'object'
  ) {
    throw new Error(`Invalid crealoop config format at ${configPath}`);
  }
  return parsed as CrealoopConfig;
}

/** Persist the crealoop configuration file, creating parent directories as needed. */
export function saveConfig(configPath: string, cfg: CrealoopConfig): void {
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  fs.writeFileSync(configPath, `${JSON.stringify(cfg, null, 2)}\n`, 'utf8');
}

/** Resolve the active profile or an explicit `--profile` override from config. */
export function getActiveProfile(cfg: CrealoopConfig, profileName?: string): ProfileConfig {
  const name = profileName ?? cfg.active_profile;
  if (!Object.prototype.hasOwnProperty.call(cfg.profiles, name)) {
    throw new Error(`Profile "${name}" not found in config`);
  }
  return cfg.profiles[name];
}
