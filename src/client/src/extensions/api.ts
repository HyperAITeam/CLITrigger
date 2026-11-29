import { del, get, post, put } from '../api/client';

// Mirrors src/server/extensions (types.ts / routes.ts).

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
  scope?: 'app';
}

export type ExtensionSource =
  | { type: 'manual' }
  | { type: 'folder'; path: string }
  | { type: 'link'; path: string }
  | { type: 'github'; repo: string; version: string };

export interface ExtensionInfo {
  id: string;
  displayName: string;
  displayNameKo?: string;
  description?: string;
  version?: string | null;
  loadedVersion?: string | null;
  enabled: boolean;
  loaded: boolean;
  pendingRestart: boolean;
  removed?: boolean;
  error?: string | null;
  source?: ExtensionSource;
  hasClient?: boolean;
  /** Client entry path inside the extension folder, when hasClient. */
  client?: string;
  contributes?: {
    sessionPanel?: { id: string; title: string; titleKo?: string; replacesBuiltin?: 'diff' };
    mcpTools?: boolean;
    settings?: SettingDecl[];
  };
  /** GitHub repo updates come from; null when not updatable (e.g. a linked dev folder). */
  updateRepo?: string | null;
  latestVersion?: string | null;
  updateAvailable?: boolean;
  autoUpdate?: boolean;
  checkedAt?: string | null;
  checkError?: string | null;
}

export interface SettingsResponse {
  schema: SettingDecl[];
  app: Record<string, SettingValue>;
  project: Record<string, SettingValue> | null;
  effective: Record<string, SettingValue>;
}

interface InstallResponse { installed: string; previousVersion: string | null; extension: ExtensionInfo }

const base = '/api/extensions';

export const listExtensions = () => get<{ extensions: ExtensionInfo[] }>(base).then((r) => r.extensions);
export const installFromFolder = (path: string, link: boolean) => post<InstallResponse>(`${base}/install`, { path, link });
/** Latest GitHub Release zip of "owner/repo". */
export const installFromGithub = (repo: string) => post<InstallResponse>(`${base}/install`, { github: repo });
export const checkForUpdate = (id: string) =>
  post<{ current: string | null; latest: string; available: boolean; extension: ExtensionInfo }>(`${base}/${id}/check-update`);
export const updateFromGithub = (id: string) =>
  post<{ previousVersion: string | null; version: string; extension: ExtensionInfo }>(`${base}/${id}/github-update`);
export const setAutoUpdate = (id: string, enabled: boolean) => put<{ extension: ExtensionInfo }>(`${base}/${id}/auto-update`, { enabled });
export const updateExtension = (id: string) => post<{ previousVersion: string | null; extension: ExtensionInfo }>(`${base}/${id}/update`);
export const setExtensionEnabled = (id: string, enabled: boolean) => post<{ extension: ExtensionInfo }>(`${base}/${id}/${enabled ? 'enable' : 'disable'}`);
export const uninstallExtension = (id: string, purge: boolean) => del<{ extensions: ExtensionInfo[] }>(`${base}/${id}${purge ? '?purge=1' : ''}`);

const projectQuery = (projectId?: string | null) => (projectId ? `?projectId=${encodeURIComponent(projectId)}` : '');
export const getExtensionSettings = (id: string, projectId?: string | null) => get<SettingsResponse>(`${base}/${id}/settings${projectQuery(projectId)}`);
export const putExtensionSettings = (id: string, values: Record<string, SettingValue | null>, projectId?: string | null) =>
  put<Omit<SettingsResponse, 'schema'>>(`${base}/${id}/settings${projectQuery(projectId)}`, { values });

export const displayName = (ext: Pick<ExtensionInfo, 'displayName' | 'displayNameKo'>, lang: string) =>
  (lang === 'ko' && ext.displayNameKo) || ext.displayName;
