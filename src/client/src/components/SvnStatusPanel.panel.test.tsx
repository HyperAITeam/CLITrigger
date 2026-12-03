import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import type { Project } from '../types';
import type { SvnStatusResult } from '../api/svn';

vi.mock('../api/svn', () => ({
  getSvnStatus: vi.fn(),
  getSvnDiff: vi.fn(),
  findSvnJobToAttach: vi.fn(),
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
