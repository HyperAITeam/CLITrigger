import crypto from 'crypto';

// Latest GitHub Release lookup + asset download for extension install/update.
// Only github.com is contacted; the repo comes from the user (install) or from
// the installed extension's own manifest/source (update).

export class GithubError extends Error {}

export const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

export interface ReleaseAsset { name: string; url: string; digest?: string }
export interface LatestRelease { tag: string; version: string; asset: ReleaseAsset }

const apiBase = () => (process.env.CLITRIGGER_GITHUB_API || 'https://api.github.com').replace(/\/+$/, '');
const headers = { 'User-Agent': 'CLITrigger', Accept: 'application/vnd.github+json' };

/** Parse "1.2.3" / "v1.2.3-beta.1" → comparable parts; null when not semver-like. */
function parse(v: string): { nums: number[]; pre: string } | null {
  const m = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/.exec(v.trim());
  return m ? { nums: [Number(m[1]), Number(m[2]), Number(m[3])], pre: m[4] ?? '' } : null;
}

/** True when `candidate` is a newer version than `current` (prereleases sort before the release). */
export function isNewer(candidate: string, current: string): boolean {
  const a = parse(candidate);
  const b = parse(current);
  if (!a || !b) return false;
  for (let i = 0; i < 3; i++) if (a.nums[i] !== b.nums[i]) return a.nums[i] > b.nums[i];
  if (a.pre === b.pre) return false;
  if (!a.pre) return true;
  if (!b.pre) return false;
  return a.pre > b.pre;
}

/** The extension zip among release assets: a .zip with "clitrigger" in its name, else the only .zip. */
export function pickAsset(assets: Array<{ name: string; browser_download_url: string; digest?: string | null }>): ReleaseAsset | null {
  const zips = assets.filter((a) => a.name.toLowerCase().endsWith('.zip'));
  const pick = zips.find((a) => /clitrigger/i.test(a.name)) ?? (zips.length === 1 ? zips[0] : undefined);
  return pick ? { name: pick.name, url: pick.browser_download_url, ...(pick.digest ? { digest: pick.digest } : {}) } : null;
}

export async function fetchLatestRelease(repo: string): Promise<LatestRelease> {
  if (!REPO_RE.test(repo)) throw new GithubError(`not a GitHub repository name (owner/repo): ${repo}`);
  const res = await fetch(`${apiBase()}/repos/${repo}/releases/latest`, { headers });
  if (res.status === 404) throw new GithubError(`${repo} has no published release (or the repository does not exist)`);
  if (!res.ok) throw new GithubError(`GitHub returned ${res.status} for ${repo}`);
  const rel = await res.json() as { tag_name?: string; assets?: Array<{ name: string; browser_download_url: string; digest?: string | null }> };
  if (!rel.tag_name) throw new GithubError(`latest release of ${repo} has no tag`);
  const asset = pickAsset(rel.assets ?? []);
  if (!asset) throw new GithubError(`latest release ${rel.tag_name} of ${repo} has no extension .zip asset`);
  return { tag: rel.tag_name, version: rel.tag_name.replace(/^v/, ''), asset };
}

export async function downloadAsset(asset: ReleaseAsset): Promise<Buffer> {
  let url: URL;
  try { url = new URL(asset.url); } catch { throw new GithubError(`bad asset URL: ${asset.url}`); }
  if (url.protocol !== 'https:' || url.hostname !== 'github.com') throw new GithubError(`refusing to download from ${url.host}`);
  const res = await fetch(url, { headers: { 'User-Agent': 'CLITrigger' } }); // follows GitHub's redirect to its CDN
  if (!res.ok) throw new GithubError(`download failed (${res.status}): ${asset.name}`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (asset.digest) {
    const m = /^sha256:([0-9a-f]{64})$/i.exec(asset.digest);
    const actual = crypto.createHash('sha256').update(buf).digest('hex');
    if (!m || m[1].toLowerCase() !== actual) throw new GithubError(`checksum mismatch for ${asset.name}`);
  }
  return buf;
}
