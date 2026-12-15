import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import SessionList from '../../components/SessionList';
import { I18nProvider } from '../../i18n';
import type { Session } from '../../types';

vi.mock('../../components/SessionWindowsHost', () => ({
  useSessionWindows: () => ({ openOrFocus: vi.fn(), recallPopout: vi.fn(), focusPopout: vi.fn() }),
  useSessionWindowStates: () => ({}),
  useSessionWindowGroups: () => ({}),
}));
vi.mock('../../hooks/useDialog', () => ({ useDialog: () => ({ confirm: vi.fn() }) }));
vi.mock('../../api/sessionTags', () => ({ getSessionTags: () => Promise.resolve([]) }));
vi.mock('../../api/projects', () => ({ getGitStatusTree: () => Promise.resolve({ branch: 'main' }) }));
vi.mock('../../api/cli-status', () => ({ getCliStatus: () => Promise.resolve([]) }));
vi.mock('../../api/vault', () => ({ getVaultFiles: () => Promise.resolve([]), previewVaultInjection: () => Promise.resolve(null) }));

const session = (id: string, title: string): Session => ({ id, title, status: 'pending', cli_tool: 'claude' }) as Session;

beforeEach(() => {
  localStorage.setItem('clitrigger-lang', 'en');
});

describe('SessionList editing', () => {
  it('turns the edited card itself into the form, in its place in the list', () => {
    const noop = vi.fn();
    render(
      <I18nProvider>
        <SessionList
          projectId="p"
          sessions={[session('a', 'First'), session('b', 'Second')]}
          onAddSession={noop}
          onUpdateSession={noop}
          onStopSession={noop}
          onDeleteSession={noop}
          onCleanupSession={noop}
          onReorderSessions={noop}
        />
      </I18nProvider>,
    );

    fireEvent.click(screen.getAllByTitle('Edit')[1]);

    const cards = document.querySelectorAll('[data-block-index]');
    expect(cards).toHaveLength(2);
    expect(cards[0].textContent).toContain('First');
    expect(cards[1].querySelector('form')).not.toBeNull();
    expect((cards[1].querySelector('input[type="text"]') as HTMLInputElement).value).toBe('Second');
    expect(document.querySelectorAll('form')).toHaveLength(1);
  });
});
