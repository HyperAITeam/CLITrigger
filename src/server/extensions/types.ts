import type { Router } from 'express';

/** Extension API version this app implements. Manifests must declare exactly this. */
export const EXTENSION_API_VERSION = 1;

export const MANIFEST_FILE = 'clitrigger-extension.json';

export type SettingType = 'string' | 'number' | 'boolean' | 'enum' | 'string[]';
export type SettingValue = string | number | boolean | string[];

export interface SettingDecl {
  key: string;
  type: SettingType;
  default: SettingValue;
  title: string;
  titleKo?: string;
  description?: string;
  descriptionKo?: string;
  enum?: string[];
  min?: number;
  max?: number;
  /** "app": app-wide only, projects cannot override. Omitted: app default + per-project override. */
  scope?: 'app';
}

export interface ExtensionManifest {
  id: string;
  version: string;
  apiVersion: number;
  displayName: string;
  displayNameKo?: string;
  description?: string;
  /**
   * Server entry, relative to the extension folder. Must be ESM: use `.mjs`, or ship a
   * package.json with "type": "module" — otherwise Node loads `.js` as CommonJS.
   * Exports `activate(ctx)` (named or on the default export).
   */
  server?: string;
  /** Client entry, relative to the extension folder (ESM). */
  client?: string;
  contributes?: {
    sessionPanel?: { id: string; title: string; titleKo?: string; replacesBuiltin?: 'diff' };
    mcpTools?: boolean;
    settings?: SettingDecl[];
  };
  /** Where updates come from: the latest GitHub Release of this repo ("owner/repo"). */
  update?: { github: string };
}

/**
 * Where an installed extension came from, so "update" knows where to fetch again.
 * manual = dropped into the extensions folder by hand; folder = copied; link = loaded in place;
 * github = a GitHub Release zip.
 */
export type ExtensionSource =
  | { type: 'manual' }
  | { type: 'folder'; path: string }
  | { type: 'link'; path: string }
  | { type: 'github'; repo: string; version: string };

export interface SessionInfo {
  id: string;
  projectId: string;
  /** Directory the CLI runs in (worktree path when the session uses one). Forward slashes. */
  workDir: string;
  /** True when this start resumes an earlier CLI conversation. */
  resume: boolean;
}

export interface ProjectInfo {
  id: string;
  name: string;
  path: string;
  vcsType: string | null;
}

export type McpArgType = 'string' | 'number' | 'boolean';
export interface McpToolDef {
  description: string;
  /** Flat argument list; each entry becomes one tool input field. */
  args?: Record<string, { type: McpArgType; description?: string; optional?: boolean }>;
}
export type McpToolHandler = (args: Record<string, unknown>) => Promise<unknown> | unknown;

export interface ExtensionContext {
  id: string;
  /** Writable folder owned by this extension. */
  dataDir: string;
  log(level: 'info' | 'warn' | 'error', message: string): void;
  /** Mounted at /api/ext/<id>/, behind the app's auth. */
  router: Router;
  sessions: {
    get(id: string): SessionInfo | null;
    /**
     * Called before the CLI process spawns. The host waits for the returned
     * promise — up to 3 seconds, then starts the CLI anyway — so work that must
     * finish before the CLI can touch files (a baseline snapshot) belongs here.
     */
    onStart(fn: (s: SessionInfo) => void | Promise<void>): void;
    onDeleted(fn: (sessionId: string) => void | Promise<void>): void;
  };
  projects: { get(id: string): ProjectInfo | null };
  settings: {
    /** Effective value: project → app → manifest default. */
    get<T extends SettingValue = SettingValue>(key: string, projectId?: string): T | undefined;
    onChange(fn: (key: string, projectId: string | null) => void): void;
  };
  mcp: {
    /** Registered as `<extensionId>_<name>` (dashes become underscores). */
    registerTool(name: string, def: McpToolDef, handler: McpToolHandler): void;
  };
}

export interface ServerExtensionModule {
  activate(ctx: ExtensionContext): void | Promise<void>;
}
