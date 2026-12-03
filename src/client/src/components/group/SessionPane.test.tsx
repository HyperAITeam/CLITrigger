import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { useEffect } from 'react';
import type { Session } from '../../types';

vi.mock('../SessionTerminal', () => ({
  default: ({ onFitted }: { onFitted: (cols: number, rows: number) => void }) => {
    useEffect(() => { onFitted(80, 24); }, [onFitted]);
    return null;
  },
}));
vi.mock('../../api/sessions', () => ({ startSession: vi.fn(async () => ({})) }));

const sessionsApi = await import('../../api/sessions');
const { I18nProvider } = await import('../../i18n');
const { ToastProvider } = await import('../../hooks/useToast');
const { default: SessionPane } = await import('./SessionPane');

const renderPane = (session: Partial<Session>) => render(
  <ToastProvider><I18nProvider>
    <SessionPane
      session={{ id: 's1', status: 'stopped', cli_tool: 'claude', ...session } as Session}
      visible intent="open" intentNonce={0} onClose={() => {}} sendMessage={() => {}}
      subscribeBinary={() => () => {}} onEvent={() => () => {}}
    />
  </I18nProvider></ToastProvider>,
);

beforeEach(() => {
  localStorage.setItem('clitrigger-lang', 'en');
  vi.mocked(sessionsApi.startSession).mockClear();
});

describe('SessionPane start overlay', () => {
  it('offers Resume only when the session has a saved conversation', () => {
    renderPane({ resumable: false });
    expect(screen.getByRole('button', { name: /Start/ })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Resume/ })).toBeNull();
  });

  it('starts a fresh conversation from Start and continues it from Resume', async () => {
    const first = renderPane({ resumable: true });
    fireEvent.click(screen.getByRole('button', { name: /Resume/ }));
    await waitFor(() => expect(sessionsApi.startSession).toHaveBeenCalledWith('s1', { cols: 80, rows: 24 }, { continueSession: true }));
    first.unmount();

    renderPane({ resumable: true });
    fireEvent.click(screen.getByRole('button', { name: /Start/ }));
    await waitFor(() => expect(sessionsApi.startSession).toHaveBeenLastCalledWith('s1', { cols: 80, rows: 24 }, undefined));
  });
});
