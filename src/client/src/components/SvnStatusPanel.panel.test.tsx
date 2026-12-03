import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import type { Project } from '../types';
import type { SvnStatusResult } from '../api/svn';

vi.mock('../api/svn', () => ({
  getSvnStatus: vi.fn(),
  getSvnDiff: vi.fn(),
  findSvnJobToAttach: vi.fn(),
  startSvnJob: vi.fn(),
  waitSvnJob: vi.fn(),
  getSvnLog: vi.fn(),
  getSvnCommitFiles: vi.fn(),
}));
vi.mock('../api/cli-status', () => ({ getCliStatus: vi.fn(async () => []) }));

const svnApi = await import('../api/svn');
const { I18nProvider } = await import('../i18n');
const { default: SvnStatusPanel } = await import('./SvnStatusPanel');

const status = (paths: string[]): SvnStatusResult => ({
  branch: '^/trunk', tracking: null, ahead: 0, behind: 0, revision: '10',
  files: paths.map((path) => ({ path, index: ' ', working_dir: 'M' })),
});
const project = (id: string) => ({ id, name: id, path: 'C:/wc', svn_enabled: 1 }) as unknown as Project;
const renderPanel = (id: string) => render(<I18nProvider><SvnStatusPanel project={project(id)} /></I18nProvider>);
const rowCheckbox = (name: string) => within(screen.getByTitle(name).parentElement!).getByRole('checkbox');

beforeEach(() => {
  localStorage.setItem('clitrigger-lang', 'en');
  vi.mocked(svnApi.findSvnJobToAttach).mockResolvedValue(null);
  vi.mocked(svnApi.getSvnDiff).mockResolvedValue({ diff: '' });
});

const deferred = <T,>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
};

describe('SvnStatusPanel rescans', () => {
  it('shows Refresh as busy while scanning and refetches the open diff afterwards', async () => {
    const second = deferred<SvnStatusResult>();
    vi.mocked(svnApi.getSvnStatus)
      .mockResolvedValueOnce(status(['src/a.ts']))
      .mockReturnValueOnce(second.promise);
    vi.mocked(svnApi.getSvnDiff).mockClear();
    renderPanel('rescan');
    fireEvent.click(await screen.findByTitle('src/a.ts'));
    await waitFor(() => expect(svnApi.getSvnDiff).toHaveBeenCalledTimes(1));

    fireEvent.click(await screen.findByRole('button', { name: 'Refresh' }));
    const busy = screen.getByRole('button', { name: 'Checking…' }) as HTMLButtonElement;
    expect(busy.disabled).toBe(true);

    second.resolve(status(['src/a.ts']));
    await screen.findByRole('button', { name: 'Refresh' });
    await waitFor(() => expect(svnApi.getSvnDiff).toHaveBeenCalledTimes(2));
  });

  it('still reports the incoming count when a local scan starts during Check repository', async () => {
    const remote = deferred<SvnStatusResult>();
    vi.mocked(svnApi.getSvnStatus).mockImplementation((_id, showUpdates) =>
      (showUpdates ? remote.promise : Promise.resolve(status(['src/a.ts']))));
    const view = renderPanel('remote');
    fireEvent.click(await screen.findByRole('button', { name: /Check repository/ }));
    view.rerender(<I18nProvider><SvnStatusPanel project={project('remote')} refreshTrigger={1} /></I18nProvider>);

    remote.resolve({ ...status(['src/a.ts']), behind: 3 });
    expect(await screen.findByText('3 incoming change(s) on server')).toBeTruthy();
  });
});

describe('SvnStatusPanel changelist drop', () => {
  const sectionHeader = (label: string) => screen.getByText(label, { selector: 'span.font-bold' }).parentElement!;
  const drop = (label: string, paths: string[]) => fireEvent.drop(sectionHeader(label), {
    dataTransfer: { getData: (type: string) => (type === 'text/plain' ? JSON.stringify(paths) : '') },
  });

  it('skips files already in the target and says why a drop during a command does nothing', async () => {
    vi.mocked(svnApi.getSvnStatus).mockResolvedValue({
      ...status(['src/a.ts', 'src/b.ts']),
      files: [
        { path: 'src/a.ts', index: ' ', working_dir: 'M', changelist: 'work' },
        { path: 'src/b.ts', index: ' ', working_dir: 'M' },
      ],
    });
    vi.mocked(svnApi.startSvnJob).mockClear().mockResolvedValue('job-1');
    vi.mocked(svnApi.waitSvnJob).mockReturnValue(new Promise(() => {}));
    renderPanel('drop');
    await screen.findByTitle('src/a.ts');

    drop('work', ['src/a.ts']);
    drop('Changes', ['src/b.ts']);
    expect(svnApi.startSvnJob).not.toHaveBeenCalled();

    drop('Changes', ['src/a.ts']);
    expect(svnApi.startSvnJob).toHaveBeenCalledWith('drop', 'changelist', { name: null, files: ['src/a.ts'] });

    drop('work', ['src/b.ts']);
    expect(await screen.findByText('Another SVN command is still running on this working copy')).toBeTruthy();
    expect(svnApi.startSvnJob).toHaveBeenCalledTimes(1);
  });
});

describe('SvnStatusPanel file tree', () => {
  const twoChangelists = (): SvnStatusResult => ({
    ...status([]),
    files: [
      { path: 'src/a.ts', index: ' ', working_dir: 'M', changelist: 'work' },
      { path: 'src/b.ts', index: ' ', working_dir: 'M' },
    ],
  });

  it('collapses a folder only in the section it was clicked in', async () => {
    vi.mocked(svnApi.getSvnStatus).mockResolvedValue(twoChangelists());
    renderPanel('tree');
    await screen.findByTitle('src/a.ts');
    const [workSrc] = screen.getAllByTitle('src');
    fireEvent.click(workSrc.parentElement!);
    expect(screen.queryByTitle('src/a.ts')).toBeNull();
    expect(screen.getByTitle('src/b.ts')).toBeTruthy();
  });

  it('keeps the row menu 8px inside the viewport and closes it on Escape', async () => {
    vi.mocked(svnApi.getSvnStatus).mockResolvedValue(twoChangelists());
    renderPanel('menu');
    fireEvent.contextMenu(await screen.findByTitle('src/b.ts'), { clientX: 2, clientY: 3 });
    const revert = await screen.findByRole('button', { name: 'Revert' });
    const menu = revert.parentElement!;
    expect([menu.style.left, menu.style.top]).toEqual(['8px', '8px']);

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('button', { name: 'Revert' })).toBeNull();
  });
});

describe('SvnStatusPanel log', () => {
  it('does not refetch the files of the revision already shown', async () => {
    vi.mocked(svnApi.getSvnStatus).mockResolvedValue(status([]));
    vi.mocked(svnApi.getSvnLog).mockResolvedValue({
      commits: [{ hash: '12', parentHashes: [], refs: [], message: 'fix', author: 'me', date: '' }],
      hasMore: false,
    });
    vi.mocked(svnApi.getSvnCommitFiles).mockClear().mockResolvedValue({ files: [{ path: 'src/a.ts', status: 'M' }] } as never);
    renderPanel('log');
    fireEvent.click(await screen.findByText('Show log'));
    fireEvent.click(await screen.findByRole('button', { name: /Load log/ }));
    const row = await screen.findByText('r12');
    fireEvent.click(row);
    await waitFor(() => expect(svnApi.getSvnCommitFiles).toHaveBeenCalledTimes(1));
    await new Promise((r) => setTimeout(r, 20));

    fireEvent.click(row);
    await new Promise((r) => setTimeout(r, 20));
    expect(svnApi.getSvnCommitFiles).toHaveBeenCalledTimes(1);
  });
});

describe('SvnStatusPanel commit scope', () => {
  it('keeps ticked files across a tab-switch remount and names the scope on the Commit button', async () => {
    vi.mocked(svnApi.getSvnStatus).mockResolvedValue(status(['src/a.ts', 'src/b.ts']));
    const first = renderPanel('scope');
    await screen.findByTitle('src/a.ts');
    expect(screen.getByRole('button', { name: 'Commit all' })).toBeTruthy();

    fireEvent.click(rowCheckbox('src/a.ts'));
    expect(screen.getByRole('button', { name: 'Commit 1 selected' })).toBeTruthy();

    first.unmount();
    renderPanel('scope');
    await screen.findByTitle('src/a.ts');
    await waitFor(() => expect((rowCheckbox('src/a.ts') as HTMLInputElement).checked).toBe(true));
    expect(screen.getByRole('button', { name: 'Commit 1 selected' })).toBeTruthy();
  });
});
