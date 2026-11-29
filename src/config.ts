// Credentials from the environment and optional saved views from a config file.

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { JiraCredentials } from "./jira.ts";

export interface ViewConfig {
  boards?: Array<string | number>;
  filters?: Array<string | number>;
  projects?: string[];
  jql?: string | string[];
  where?: string;
  fields?: string[];
  exclude?: string[];
  since?: string;
  until?: string;
  ignoreBots?: boolean;
  mode?: "net" | "log";
  /** split, unified, compact, board or auto (see --display). */
  display?: string;
  /** Days without activity for the stalled rule (see --stalled-days); 0 turns it off. */
  stalledDays?: number;
  /** How far back the history read goes, e.g. "12w" (see --history); 0 turns it off. */
  history?: string | number;
  /** Working days for durations, e.g. "mon-fri" (see --working-days); "off" for calendar time. */
  workingDays?: string;
  /** Daily working hours, e.g. "09:00-17:00" (see --working-hours). */
  workingHours?: string;
  /** The team's zone for the working days and hours (see --working-tz). */
  workingTimezone?: string;
}

export interface FileConfig {
  /** IANA zone used to read and show times. Default: the Jira profile zone of the API user. */
  timezone?: string;
  /** Added to the built-in default exclusions for every run. */
  exclude?: string[];
  ignoreBots?: boolean;
  /** Default for --display: split, unified, compact, board or auto. */
  display?: string;
  /** dark or light terminal background. */
  theme?: string;
  /** Default for --stalled-days. */
  stalledDays?: number;
  /** Default for --history. */
  history?: string | number;
  /** Defaults for --working-days, --working-hours and --working-tz. */
  workingDays?: string;
  workingHours?: string;
  workingTimezone?: string;
  /** View used when no --board, --project, --jql or --view is given. */
  defaultView?: string;
  views?: Record<string, ViewConfig>;
}

export function configPaths(explicit?: string): string[] {
  if (explicit) return [resolve(explicit)];
  const xdg = process.env.XDG_CONFIG_HOME || join(homedir(), ".config");
  return [resolve("jiradiff.json"), join(xdg, "jiradiff", "config.json")];
}

export function loadConfig(explicit?: string): { config: FileConfig; path: string | null } {
  for (const p of configPaths(explicit)) {
    if (!existsSync(p)) continue;
    try {
      return { config: JSON.parse(readFileSync(p, "utf8")) as FileConfig, path: p };
    } catch (err) {
      throw new Error(`Cannot read config file ${p}: ${(err as Error).message}`);
    }
  }
  if (explicit) throw new Error(`Config file not found: ${explicit}`);
  return { config: {}, path: null };
}

/**
 * Read credentials. Supported names, first match wins:
 *   site:  ATLASSIAN_BASE_URL, JIRA_BASE_URL, TWG_SITE
 *   user:  ATLASSIAN_API_USERNAME, JIRA_EMAIL, TWG_USER
 *   token: ATLASSIAN_API_TOKEN, JIRA_API_TOKEN, TWG_TOKEN
 */
export function credentialsFromEnv(env: Record<string, string | undefined> = process.env): JiraCredentials {
  const pick = (...names: string[]): string | undefined => names.map((n) => env[n]?.trim()).find((v) => !!v);
  let baseUrl = pick("ATLASSIAN_BASE_URL", "JIRA_BASE_URL", "TWG_SITE");
  const email = pick("ATLASSIAN_API_USERNAME", "JIRA_EMAIL", "TWG_USER");
  const token = pick("ATLASSIAN_API_TOKEN", "JIRA_API_TOKEN", "TWG_TOKEN");
  const missing = [
    !baseUrl && "ATLASSIAN_BASE_URL",
    !email && "ATLASSIAN_API_USERNAME",
    !token && "ATLASSIAN_API_TOKEN",
  ].filter(Boolean);
  if (missing.length) {
    throw new Error(
      `Missing Jira credentials: ${missing.join(", ")}.\n` +
        `Run through Doppler, for example:\n  doppler run --project tools --config atlassian -- jiradiff --board 42`,
    );
  }
  if (!/^https?:\/\//i.test(baseUrl!)) baseUrl = `https://${baseUrl}`;
  return { baseUrl: baseUrl!.replace(/\/+$/, ""), email: email!, token: token! };
}
