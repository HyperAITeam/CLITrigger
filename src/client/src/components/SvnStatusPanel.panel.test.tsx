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
