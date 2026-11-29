process.env.DB_PATH = ':memory:';

import fs from 'fs';
import os from 'os';
import path from 'path';
import zlib from 'zlib';
import crypto from 'crypto';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getDatabase, closeDatabase } from '../../db/connection.js';
import { extractZip } from '../zip.js';
import { isNewer, pickAsset } from '../github.js';
import { installFromFolder, installFromGithub } from '../install.js';
import { applyUpdate, checkForUpdate, runUpdateCycle, updateRepoFor } from '../updates.js';
import { validateManifest } from '../manifest.js';
import { getExtensionRow, setAutoUpdate, setExtensionEnabled } from '../store.js';

let home: string;

/** Minimal zip writer for tests. `link: true` marks a unix symlink entry. */
function makeZip(entries: Array<{ name: string; content?: string; store?: boolean; link?: boolean }>): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const e of entries) {
    const name = Buffer.from(e.name);
    const raw = Buffer.from(e.content ?? '');
    const data = e.store || e.name.endsWith('/') ? raw : zlib.deflateRawSync(raw);
    const method = e.store || e.name.endsWith('/') ? 0 : 8;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(method, 8);
    local.writeUInt32LE(data.length, 18); local.writeUInt32LE(raw.length, 22); local.writeUInt16LE(name.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(0x031e, 4); central.writeUInt16LE(20, 6); central.writeUInt16LE(method, 10);
    central.writeUInt32LE(data.length, 20); central.writeUInt32LE(raw.length, 24); central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(((e.link ? 0o120777 : 0o100644) << 16) >>> 0, 38); central.writeUInt32LE(offset, 42);
    locals.push(local, name, data);
    centrals.push(central, name);
    offset += 30 + name.length + data.length;
  }
  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(entries.length, 8); eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cd.length, 12); eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, eocd]);
}

const manifest = (id: string, version: string, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ id, version, apiVersion: 1, displayName: id, server: 'server.mjs', ...extra });

const extZip = (id: string, version: string, extra: Record<string, unknown> = {}) => makeZip([
  { name: `${id}/` },
  { name: `${id}/clitrigger-extension.json`, content: manifest(id, version, extra) },
  { name: `${id}/server.mjs`, content: 'export function activate() {}' },
]);

/** Fake GitHub: `releases[repo]` = { version, zip } ; records which URLs were fetched. */
function fakeGithub(releases: Record<string, { version: string; zip: Buffer; digest?: string | null }>) {
  const fetched: string[] = [];
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
    const url = String(input);
    fetched.push(url);
    const api = /\/repos\/([^/]+\/[^/]+)\/releases\/latest$/.exec(url);
    if (api) {
      const r = releases[api[1]];
      if (!r) return new Response('{}', { status: 404 });
      const name = `${api[1].split('/')[1].toLowerCase()}-clitrigger-${r.version}.zip`;
      const digest = r.digest === undefined ? `sha256:${crypto.createHash('sha256').update(r.zip).digest('hex')}` : r.digest;
      return new Response(JSON.stringify({
        tag_name: `v${r.version}`,
        assets: [
          { name: 'source.tar.gz', browser_download_url: 'https://github.com/x/y/archive/src.tar.gz' },
          { name, browser_download_url: `https://github.com/${api[1]}/releases/download/v${r.version}/${name}`, digest },
        ],
      }));
    }
    const dl = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/releases\/download\//.exec(url);
    if (dl && releases[dl[1]]) return new Response(releases[dl[1]].zip);
    return new Response('not found', { status: 404 });
  }));
  return fetched;
}

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'clitrigger-gh-'));
  process.env.CLITRIGGER_EXTENSIONS_HOME = home;
  getDatabase().exec('DELETE FROM extensions; DELETE FROM extension_settings;');
});
afterEach(() => {
  vi.unstubAllGlobals();
  fs.rmSync(home, { recursive: true, force: true });
});
afterAll(() => closeDatabase());

describe('zip reader', () => {
  it('extracts deflated and stored entries', () => {
    const dest = path.join(home, 'out');
    extractZip(makeZip([{ name: 'a/b.txt', content: 'hello hello hello' }, { name: 'c.txt', content: 'stored', store: true }]), dest);
    expect(fs.readFileSync(path.join(dest, 'a', 'b.txt'), 'utf8')).toBe('hello hello hello');
    expect(fs.readFileSync(path.join(dest, 'c.txt'), 'utf8')).toBe('stored');
  });

  it('rejects path escapes, symlinks and oversized archives', () => {
    expect(() => extractZip(makeZip([{ name: '../evil.txt', content: 'x' }]), path.join(home, 'o1'))).toThrow(/unsafe path/);
    expect(() => extractZip(makeZip([{ name: 'link', content: '/etc/passwd', link: true }]), path.join(home, 'o2'))).toThrow(/symbolic link/);
    expect(() => extractZip(makeZip([{ name: 'big.txt', content: 'x'.repeat(5000) }]), path.join(home, 'o3'), { maxBytes: 100 })).toThrow(/larger than/);
    expect(fs.existsSync(path.join(home, 'evil.txt'))).toBe(false);
  });
});

describe('versions and assets', () => {
  it('isNewer follows semver, prereleases sort first', () => {
    expect(isNewer('0.2.0', '0.1.9')).toBe(true);
    expect(isNewer('v1.0.0', '1.0.0')).toBe(false);
    expect(isNewer('1.0.0', '1.0.0-beta.1')).toBe(true);
    expect(isNewer('1.0.0-beta.1', '1.0.0')).toBe(false);
    expect(isNewer('garbage', '1.0.0')).toBe(false);
  });

  it('picks the clitrigger zip, else the only zip', () => {
    const a = (name: string) => ({ name, browser_download_url: `https://github.com/o/r/releases/download/v1/${name}` });
    expect(pickAsset([a('x.tar.gz'), a('other.zip'), a('snap-clitrigger-1.zip')])?.name).toBe('snap-clitrigger-1.zip');
    expect(pickAsset([a('only.zip')])?.name).toBe('only.zip');
    expect(pickAsset([a('a.zip'), a('b.zip')])).toBeNull();
  });

  it('manifest update.github must be owner/repo', () => {
    expect(validateManifest(JSON.parse(manifest('m', '1.0.0', { update: { github: 'not a repo' } }))).errors.join()).toMatch(/update.github/);
    expect(validateManifest(JSON.parse(manifest('m', '1.0.0', { update: { github: 'OSgoodYZ/SnapDiff' } }))).errors).toEqual([]);
  });
});

describe('install from GitHub', () => {
  it('installs the latest release zip (top-level folder stripped), starts disabled, records the source', async () => {
    const fetched = fakeGithub({ 'acme/Demo': { version: '1.2.0', zip: extZip('demo', '1.2.0') } });
    const r = await installFromGithub('acme/Demo');
    expect(r).toMatchObject({ version: '1.2.0', previousVersion: null });
    expect(fs.existsSync(path.join(home, 'extensions', 'demo', 'server.mjs'))).toBe(true);
    expect(getExtensionRow('demo')).toMatchObject({ enabled: false, version: '1.2.0', source: { type: 'github', repo: 'acme/Demo', version: '1.2.0' } });
    expect(fetched.every((u) => u.startsWith('https://api.github.com/') || u.startsWith('https://github.com/'))).toBe(true);
  });

  it('rejects a checksum mismatch and bad repo names, leaving nothing installed', async () => {
    fakeGithub({ 'acme/Demo': { version: '1.0.0', zip: extZip('demo', '1.0.0'), digest: `sha256:${'0'.repeat(64)}` } });
    await expect(installFromGithub('acme/Demo')).rejects.toThrow(/checksum mismatch/);
    await expect(installFromGithub('not/a/repo')).rejects.toThrow(/owner\/repo/);
    await expect(installFromGithub('acme/Missing')).rejects.toThrow(/no published release/);
    expect(getExtensionRow('demo')).toBeNull();
    const extDir = path.join(home, 'extensions');
    expect(fs.existsSync(extDir) ? fs.readdirSync(extDir) : []).toEqual([]); // no leftovers (staging cleaned up)
  });
});

describe('updates', () => {
  it('check finds a newer release; update installs it and keeps the extension enabled', async () => {
    const releases = { 'acme/Demo': { version: '1.0.0', zip: extZip('demo', '1.0.0') } };
    fakeGithub(releases);
    await installFromGithub('acme/Demo');
    setExtensionEnabled('demo', true);
    expect(await checkForUpdate('demo')).toEqual({ current: '1.0.0', latest: '1.0.0', available: false });

    releases['acme/Demo'] = { version: '1.1.0', zip: extZip('demo', '1.1.0') };
    expect(await checkForUpdate('demo')).toMatchObject({ latest: '1.1.0', available: true });
    expect(getExtensionRow('demo')).toMatchObject({ latestVersion: '1.1.0', checkError: null });

    expect(await applyUpdate('demo')).toEqual({ previousVersion: '1.0.0', version: '1.1.0' });
    expect(getExtensionRow('demo')).toMatchObject({ version: '1.1.0', enabled: true });
  });

  it('auto-update installs only where it is turned on; others just record the new version', async () => {
    const releases = {
      'acme/Auto': { version: '1.0.0', zip: extZip('auto', '1.0.0') },
      'acme/Manual': { version: '1.0.0', zip: extZip('manual', '1.0.0') },
    };
    fakeGithub(releases);
    await installFromGithub('acme/Auto');
    await installFromGithub('acme/Manual');
    setAutoUpdate('auto', true);
    releases['acme/Auto'] = { version: '2.0.0', zip: extZip('auto', '2.0.0') };
    releases['acme/Manual'] = { version: '2.0.0', zip: extZip('manual', '2.0.0') };

    await runUpdateCycle();
    expect(getExtensionRow('auto')).toMatchObject({ version: '2.0.0', autoUpdate: true });
    expect(getExtensionRow('manual')).toMatchObject({ version: '1.0.0', latestVersion: '2.0.0' });
  });

  it('a copied folder updates from its manifest repo; a linked dev folder never updates', () => {
    const src = path.join(home, 'dev', 'declared');
    fs.mkdirSync(src, { recursive: true });
    fs.writeFileSync(path.join(src, 'clitrigger-extension.json'), manifest('declared', '1.0.0', { update: { github: 'acme/Declared' } }));
    installFromFolder(src);
    expect(updateRepoFor(getExtensionRow('declared')!)).toBe('acme/Declared');

    getDatabase().exec('DELETE FROM extensions;');
    installFromFolder(src, { link: true });
    expect(updateRepoFor(getExtensionRow('declared')!)).toBeNull();
  });

  it('a failed check is recorded, not thrown out of the cycle', async () => {
    fakeGithub({ 'acme/Demo': { version: '1.0.0', zip: extZip('demo', '1.0.0') } });
    await installFromGithub('acme/Demo');
    fakeGithub({});
    await runUpdateCycle();
    expect(getExtensionRow('demo')?.checkError).toMatch(/no published release/);
  });
});
