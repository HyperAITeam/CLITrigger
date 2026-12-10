import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, act } from '@testing-library/react';
import type { Session } from '../types';

// The window chrome itself isn't under test: only what the host restores and saves.
vi.mock('./SessionWindow', () => ({ default: () => null }));
vi.mock('../hooks/useDialog', () => ({ useDialog: () => ({ confirm: async () => true, prompt: async () => null }) }));

const { I18nProvider } = await import('../i18n');
const { ToastProvider } = await import('../hooks/useToast');
const { default: SessionWindowsHost, useSessionWindowStates, useSessionWindows } = await import('./SessionWindowsHost');

const KEY = 'sessionGroups:p1';
const group = (over: Record<string, unknown>) => ({
  id: 'g1', z: 1, minimized: false, x: 100, y: 100, w: 640, h: 400,
  root: { kind: 'stack', tabs: ['s1'], activeTab: 's1' }, colors: {}, intents: {},
  ...over,
});
const seed = (groups: unknown[]) => localStorage.setItem(KEY, JSON.stringify({ groups, zCounter: 1 }));
const saved = () => JSON.parse(localStorage.getItem(KEY)!).groups[0];

let states: Record<string, string> = {};
let api: ReturnType<typeof useSessionWindows>;
function Probe() {
  states = useSessionWindowStates();
  api = useSessionWindows();
  return null;
}
const renderHost = () => render(
  <ToastProvider><I18nProvider>
    <SessionWindowsHost
      projectId="p1"
      sessions={[{ id: 's1', project_id: 'p1', title: 'one', status: 'stopped' } as Session]}
      sendMessage={() => {}} subscribeBinary={() => () => {}} onEvent={() => () => {}}
    >
      <Probe />
    </SessionWindowsHost>
  </I18nProvider></ToastProvider>,
);

beforeEach(() => {
  localStorage.clear();
  states = {};
});

describe('SessionWindowsHost layout persistence', () => {
  it('reopens windows that leaving the project minimized, and keeps ones the user minimized', () => {
    seed([group({})]);
    renderHost().unmount();
    expect(saved()).toMatchObject({ minimized: true, autoMinimized: true });

    renderHost();
    expect(states.s1).toBe('floating');

    localStorage.clear();
    seed([group({ minimized: true })]);
    renderHost();
    expect(states.s1).toBe('minimized');
  });

  it('does not save a layout squeezed into a smaller window', () => {
    // jsdom's viewport is 1024×768; this window was placed on a wider screen.
    seed([group({ x: 1800, y: 900, w: 1200, h: 700 })]);
    renderHost();
    expect(saved()).toMatchObject({ x: 1800, y: 900, w: 1200, h: 700 });
  });
});

describe('SessionWindowsHost session held by another project', () => {
  const alive = new Set<string>();
  Object.defineProperty(navigator, 'locks', {
    configurable: true,
    value: { query: async () => ({ held: [...alive].map(id => ({ name: `clitrigger:popout-alive:${id}` })) }) },
  });
  const seedOther = (over: Record<string, unknown> = { ownerWindowId: 'popout_x' }) =>
    localStorage.setItem('sessionGroups:p2', JSON.stringify({ groups: [group({ id: 'g2', ...over })], zCounter: 1 }));
  const otherGroups = () => JSON.parse(localStorage.getItem('sessionGroups:p2')!).groups;

  it('raises the live separate window instead of opening a second copy here', async () => {
    alive.add('popout_x');
    seedOther();
    renderHost();
    await act(async () => { api.openOrFocus('s1'); });
    expect(states.s1).toBeUndefined();
    expect(otherGroups()).toHaveLength(1);
  });

  it('moves it here when that separate window is gone', async () => {
    alive.clear();
    seedOther();
    renderHost();
    await act(async () => { api.openOrFocus('s1'); });
    expect(states.s1).toBe('floating');
    expect(otherGroups()).toEqual([]);
  });

  it('moves a minimized copy from another project here instead of keeping both', async () => {
    seedOther({ minimized: true });
    renderHost();
    await act(async () => { api.openOrFocus('s1'); });
    expect(states.s1).toBe('floating');
    expect(otherGroups()).toEqual([]);
  });
});
