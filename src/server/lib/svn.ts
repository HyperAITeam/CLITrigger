import { execFile, spawn } from 'child_process';
import fs from 'fs';
import nodePath from 'path';
import { promisify } from 'util';

const execFileAsync = promisify(execFile);

const SVN_ENV: NodeJS.ProcessEnv = {
  ...process.env,
  // Force UTF-8 output so Korean / CJK / emoji file names survive
  // status/log/diff parsing on Windows. SVN respects LC_ALL/LANG.
  LC_ALL: 'en_US.UTF-8',
  LANG: 'en_US.UTF-8',
};

/**
 * Detect whether `dirPath` is the root of an SVN working copy.
 * Cheap path: a `.svn` directory means it's a working copy (1.7+ layout
 * keeps a single `.svn/` at the working-copy root). Falls back to
 * `svn info` exit code for unusual setups; tolerates `svn` not being on PATH.
 */
export async function isSvnRepository(dirPath: string): Promise<boolean> {
  try {
    const dotSvn = nodePath.join(dirPath, '.svn');
    const stat = await fs.promises.stat(dotSvn).catch(() => null);
    if (stat?.isDirectory()) return true;
  } catch {
    // ignore
  }

  try {
    await execFileAsync('svn', ['info', '--non-interactive', dirPath], {
      env: SVN_ENV,
      timeout: 5000,
      windowsHide: true,
    });
    return true;
  } catch {
    return false;
  }
}

export interface SvnRunResult {
  stdout: string;
  stderr: string;
}

// svn writes XML as UTF-8 but everything else — diff headers, update lines,
// errors — in its console code page: on Windows the OEM code page (CP949 on
// Korean systems), never UTF-8 (`chcp 65001` only turns those paths into '?').
// Decoding it all as UTF-8 mangled every non-ASCII path. Each line is decoded
// as UTF-8 when valid, else in that code page, so file content inside a diff
// keeps its own UTF-8.
const utf8 = new TextDecoder('utf-8', { fatal: true });
const CODE_PAGE_LABELS: Record<number, string> = { 866: 'ibm866', 932: 'shift_jis', 936: 'gbk', 949: 'euc-kr', 950: 'big5' };
let legacyDecoder: Promise<TextDecoder | null> | null = null;

function getLegacyDecoder(): Promise<TextDecoder | null> {
  if (process.platform !== 'win32') return Promise.resolve(null);
  // ponytail: OEM Latin code pages (437/850) have no TextDecoder; such lines stay UTF-8-decoded as before.
  legacyDecoder ??= execFileAsync('reg', ['query', 'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Nls\\CodePage', '/v', 'OEMCP'], { windowsHide: true })
    .then(({ stdout }) => {
      const codePage = Number(/OEMCP\s+REG_SZ\s+(\d+)/.exec(stdout)?.[1]);
      return new TextDecoder(CODE_PAGE_LABELS[codePage] ?? `windows-${codePage}`);
    })
    .catch(() => null);
  return legacyDecoder;
}

function decodeSvnLine(bytes: Uint8Array, legacy: TextDecoder | null): string {
  try { return utf8.decode(bytes); } catch { return legacy ? legacy.decode(bytes) : Buffer.from(bytes).toString('utf8'); }
}

export function decodeSvnOutput(bytes: Buffer, legacy: TextDecoder | null): string {
  try { return utf8.decode(bytes); } catch { /* some line is in the console code page */ }
  // 0x0A never occurs inside a multi-byte character, in UTF-8 or the CJK code pages.
  const lines: string[] = [];
  for (let start = 0; start <= bytes.length;) {
    const newline = bytes.indexOf(10, start);
    const end = newline === -1 ? bytes.length : newline;
    lines.push(decodeSvnLine(bytes.subarray(start, end), legacy));
    start = end + 1;
  }
  return lines.join('\n');
}

/**
 * Run an `svn` subcommand with UTF-8 env and the standard non-interactive
 * flags so credential prompts can't hang the server. Throws on non-zero exit.
 *
 * Caller passes the subcommand args (e.g. ['status', '--xml', dirPath]).
 * `--non-interactive` and `--trust-server-cert-failures=unknown-ca` are
 * appended only when the subcommand is one that contacts a server, to avoid
 * polluting commands like `svn info` against pure local working copies.
 *
 * With `onLine`, the command is spawned instead of buffered so each stdout
 * line surfaces while it runs (long `svn update` progress); the full stdout
 * is still returned so callers parse it exactly as before. `signal` kills
 * the svn process when aborted.
 */
export async function runSvn(
  args: string[],
  cwd?: string,
  onLine?: (line: string) => void,
  signal?: AbortSignal,
): Promise<SvnRunResult> {
  const finalArgs = ['--non-interactive', ...args];
  const legacy = await getLegacyDecoder();
  if (onLine) return streamSvn(finalArgs, cwd, onLine, legacy, signal);
  try {
    const { stdout, stderr } = await execFileAsync('svn', finalArgs, {
      cwd,
      env: SVN_ENV,
      encoding: 'buffer',
      maxBuffer: 32 * 1024 * 1024,
      windowsHide: true,
      signal,
    });
    return { stdout: decodeSvnOutput(stdout, legacy), stderr: decodeSvnOutput(stderr, legacy) };
  } catch (err) {
    // execFile's message is "Command failed: <whole command line>" plus stderr
    // decoded as UTF-8; keep just svn's own (decoded) error text.
    const { stderr, code } = err as { stderr?: Buffer; code?: unknown };
    if (signal?.aborted || !Buffer.isBuffer(stderr)) throw err;
    throw new Error(decodeSvnOutput(stderr, legacy).trim() || `svn ${args[0]} failed (exit ${code})`);
  }
}

function streamSvn(finalArgs: string[], cwd: string | undefined, onLine: (line: string) => void, legacy: TextDecoder | null, signal?: AbortSignal): Promise<SvnRunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn('svn', finalArgs, { cwd, env: SVN_ENV, windowsHide: true, signal });
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let partial = Buffer.alloc(0);
    const emit = (bytes: Buffer) => {
      const line = decodeSvnLine(bytes, legacy).replace(/\r$/, '');
      if (line) onLine(line);
    };
    child.stdout.on('data', (chunk: Buffer) => {
      stdoutChunks.push(chunk);
      let rest = Buffer.concat([partial, chunk]);
      for (let newline = rest.indexOf(10); newline !== -1; newline = rest.indexOf(10)) {
        emit(rest.subarray(0, newline));
        rest = rest.subarray(newline + 1);
      }
      partial = rest;
    });
    child.stderr.on('data', (chunk: Buffer) => { stderrChunks.push(chunk); });
    child.on('error', reject);
    child.on('close', (code) => {
      if (partial.length) emit(partial);
      const stdout = decodeSvnOutput(Buffer.concat(stdoutChunks), legacy);
      const stderr = decodeSvnOutput(Buffer.concat(stderrChunks), legacy);
      if (code === 0) resolve({ stdout, stderr });
      else reject(new Error(stderr.trim() || `svn ${finalArgs[1]} failed (exit ${code})`));
    });
  });
}
