import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { I18nProvider } from '../i18n';
import { ToastProvider } from '../hooks/useToast';
import { loadClientExtensions, setImportModuleForTests, useDiffPanelExtension, type LoadedClientExtension } from '../extensions/loader';
import DiffInstallGuide from '../extensions/DiffInstallGuide';
import ExtensionSessionPanel from '../extensions/ExtensionSessionPanel';
import ExtensionSettingsForm from '../extensions/ExtensionSettingsForm';
import type { SessionPanelProps } from '../extensions/host';

vi.mock('../hooks/useDialog', () => ({ useDialog: () => ({ confirm: async () => true, prompt: async () => null }) }));

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

function withProviders(ui: React.ReactElement) {
  return render(<ToastProvider><I18nProvider>{ui}</I18nProvider></ToastProvider>);
}

beforeEach(() => {
  localStorage.setItem('clitrigger-lang', 'en');
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('client extension loader', () => {
  it('loads client entries of loaded extensions and isolates a failing one', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json({ extensions: [
      { id: 'good', loaded: true, enabled: true, hasClient: true, client: 'client.js', pendingRestart: false, displayName: 'Good',
        contributes: { sessionPanel: { id: 'p', title: 'P', replacesBuiltin: 'diff' } } },
      { id: 'bad', loaded: true, enabled: true, hasClient: true, client: 'client.js', pendingRestart: false, displayName: 'Bad' },
      { id: 'off', loaded: false, enabled: false, hasClient: true, client: 'client.js', pendingRestart: false, displayName: 'Off' },
    ] })));
    const imported: string[] = [];
    setImportModuleForTests(async (url) => {
      imported.push(url);
      if (url.includes('/bad/')) throw new Error('syntax error in bundle');
      return { activate: () => ({ sessionPanel: () => null }) };
    });
    vi.spyOn(console, 'error').mockImplementation(() => {});

    const state = await loadClientExtensions();
    expect(imported).toEqual(['/api/extensions/good/files/client.js', '/api/extensions/bad/files/client.js']);
    expect(state.extensions.map((e) => e.info.id)).toEqual(['good']);
    expect(state.failed).toEqual([{ id: 'bad', error: 'syntax error in bundle' }]);
  });
});

describe('Diff panel without an extension', () => {
  it('reports "none" (not "loading") once the list is in, and the guide says where to get it', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json({ extensions: [] })));
    setImportModuleForTests(async () => ({}));
    let seen: unknown = 'unset';
    function Probe() { seen = useDiffPanelExtension(); return null; }
    render(<Probe />);
    expect(seen).toBeUndefined(); // still loading: no guide flash
    await waitFor(() => expect(seen).toBeNull());

    withProviders(<DiffInstallGuide onClose={() => {}} />);
    expect(screen.getByText('The Diff view is provided by the SnapDiff extension.')).toBeInTheDocument();
    // Get + build, full path, turn it on, restart — in that order.
    expect(screen.getByText('git clone https://github.com/OSgoodYZ/SnapDiff.git && cd SnapDiff && npm install && npm run build')).toBeInTheDocument();
    expect(screen.getByText(/SnapDiff\\packages\\clitrigger\\dist-extension\\snapdiff/)).toBeInTheDocument();
    const steps = [...document.querySelectorAll('ol > li')].map((li) => li.textContent ?? '');
    expect(steps).toHaveLength(4);
    expect(steps[1]).toMatch(/full path/);
    expect(steps[2]).toMatch(/Turn it on/);
    expect(steps[3]).toMatch(/Restart CLITrigger/);
    expect(screen.getByRole('button', { name: /Install SnapDiff/ })).toBeInTheDocument();
  });

  it('[Install SnapDiff] installs the latest GitHub release, turns it on, and asks for a restart', async () => {
    const calls: Array<{ url: string; body?: unknown }> = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, body: init?.body ? JSON.parse(String(init.body)) : undefined });
      if (url === '/api/extensions/install') return json({ installed: 'snapdiff', previousVersion: null, extension: { id: 'snapdiff' } });
      return json({ extension: { id: 'snapdiff', enabled: true } });
    }));
    withProviders(<DiffInstallGuide onClose={() => {}} />);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /Install SnapDiff/ })); });
    expect(await screen.findByText('SnapDiff is installed and on. Restart CLITrigger to see the Diff.')).toBeInTheDocument();
    expect(calls).toEqual([
      { url: '/api/extensions/install', body: { github: 'OSgoodYZ/SnapDiff' } },
      { url: '/api/extensions/snapdiff/enable', body: undefined },
    ]);
  });

  it('shows the install error and keeps the button', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json({ error: 'OSgoodYZ/SnapDiff has no published release' }, 400)));
    withProviders(<DiffInstallGuide onClose={() => {}} />);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /Install SnapDiff/ })); });
    expect(await screen.findByText('OSgoodYZ/SnapDiff has no published release')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Install SnapDiff/ })).not.toBeDisabled();
  });
});

describe('ExtensionSessionPanel', () => {
  const ext = (Panel: (p: SessionPanelProps) => React.ReactElement): LoadedClientExtension => ({
    info: { id: 'demo', displayName: 'Demo', enabled: true, loaded: true, pendingRestart: false },
    exports: { sessionPanel: Panel },
  });
  const common = { sessionId: 's1', projectId: 'p1', onClose: () => {}, sendMessage: () => {}, onEvent: () => () => {} };

  it('passes effective project settings to the panel', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json({ schema: [], app: {}, project: {}, effective: { greeting: 'Hi' } })));
    withProviders(<ExtensionSessionPanel extension={ext((p) => <span>greeting={String(p.settings.greeting)} session={p.sessionId}</span>)} {...common} />);
    expect(await screen.findByText('greeting=Hi session=s1')).toBeInTheDocument();
  });

  it('a throwing panel shows a fallback instead of breaking the session window', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json({ schema: [], app: {}, project: {}, effective: {} })));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const Boom = () => { throw new Error('panel exploded'); };
    withProviders(<div><span>terminal</span><ExtensionSessionPanel extension={ext(Boom)} {...common} /></div>);
    expect(await screen.findByText('This extension panel stopped with an error.')).toBeInTheDocument();
    expect(screen.getByText('panel exploded')).toBeInTheDocument();
    expect(screen.getByText('terminal')).toBeInTheDocument();
  });
});

describe('ExtensionSettingsForm', () => {
  const schema = [
    { key: 'mode', type: 'enum', enum: ['auto', 'split'], default: 'auto', title: 'Mode' },
    { key: 'wrap', type: 'boolean', default: true, title: 'Wrap' },
    { key: 'ignore', type: 'string[]', default: [], title: 'Ignore' },
    { key: 'store', type: 'string', default: '', title: 'Store folder', scope: 'app' },
  ];

  it('renders one control per setting type (app scope shows every setting)', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json({ schema, app: {}, project: null, effective: { mode: 'auto', wrap: true, ignore: [], store: '' } })));
    withProviders(<ExtensionSettingsForm extensionId="x" />);
    expect(await screen.findByLabelText('Mode')).toBeInstanceOf(HTMLSelectElement);
    expect((screen.getByLabelText('Wrap') as HTMLInputElement).type).toBe('checkbox');
    expect(screen.getByLabelText('Ignore')).toBeInstanceOf(HTMLTextAreaElement);
    expect((screen.getByLabelText('Store folder') as HTMLInputElement).type).toBe('text');
  });

  it('project scope hides app-only settings; "use app setting" toggles the override', async () => {
    const calls: Array<{ url: string; body?: unknown }> = [];
    let project: Record<string, unknown> = {};
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ url, body });
      if (init?.method === 'PUT') {
        for (const [k, v] of Object.entries((body as { values: Record<string, unknown> }).values)) {
          if (v === null) delete project[k]; else project[k] = v;
        }
      }
      return json({ schema, app: { mode: 'split' }, project, effective: { mode: project.mode ?? 'split', wrap: true, ignore: [] } });
    }));
    withProviders(<ExtensionSettingsForm extensionId="x" projectId="p1" />);
    await screen.findByLabelText('Mode');
    expect(screen.queryByLabelText('Store folder')).toBeNull();

    const follow = screen.getAllByLabelText('Use app setting')[0] as HTMLInputElement;
    expect(follow.checked).toBe(true);
    expect(screen.getByLabelText('Mode')).toBeDisabled();

    await act(async () => { fireEvent.click(follow); });
    await waitFor(() => expect(calls.at(-1)).toEqual({ url: '/api/extensions/x/settings?projectId=p1', body: { values: { mode: 'split' } } }));
    expect(screen.getByLabelText('Mode')).not.toBeDisabled();

    await act(async () => { fireEvent.change(screen.getByLabelText('Mode'), { target: { value: 'auto' } }); });
    await waitFor(() => expect(calls.at(-1)?.body).toEqual({ values: { mode: 'auto' } }));

    await act(async () => { fireEvent.click(screen.getAllByLabelText('Use app setting')[0]); });
    await waitFor(() => expect(calls.at(-1)?.body).toEqual({ values: { mode: null } }));
    expect(project).toEqual({});
  });
});
