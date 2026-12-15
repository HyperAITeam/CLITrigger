import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { I18nProvider } from '../../i18n';
import HooksPanel from './HooksPanel';
import SkillsPanel from './SkillsPanel';
import type { HarnessSkill } from './types';

describe('harness editor drafts', () => {
  it('keeps an unsaved hooks JSON edit across a reload with the same hooks, and reports it', () => {
    const onDirtyChange = vi.fn();
    const hooks = () => ({ Stop: [{ hooks: [{ type: 'command', command: 'npm test' }] }] });
    const props = { disabledHooks: undefined, filePath: '.claude/settings.json', saving: false, onSave: vi.fn(), onToggle: vi.fn(), onDirtyChange };
    const { rerender } = render(<I18nProvider><HooksPanel hooks={hooks()} {...props} /></I18nProvider>);

    fireEvent.click(screen.getByRole('button', { name: /json/i }));
    fireEvent.change(screen.getByRole('textbox'), { target: { value: '{"Stop": []}' } });
    expect(onDirtyChange).toHaveBeenLastCalledWith(true);

    // A snapshot reload hands over an equal but new object.
    rerender(<I18nProvider><HooksPanel hooks={hooks()} {...props} /></I18nProvider>);
    expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe('{"Stop": []}');
  });

  it('replaces the open skill draft when the skill changes on disk, and reports unsaved edits by name', () => {
    const onDirtyChange = vi.fn();
    const skill = (content: string): HarnessSkill => ({ name: 'deploy', path: '.claude/skills/deploy/SKILL.md', content, enabled: true });
    const props = { directory: '.claude/skills/', saving: false, onSave: vi.fn(), onToggle: vi.fn(), onDirtyChange };
    const { rerender } = render(<I18nProvider><SkillsPanel skills={[skill('v1')]} {...props} /></I18nProvider>);

    fireEvent.click(screen.getByText('/deploy'));
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'v1 edited' } });
    expect(onDirtyChange).toHaveBeenLastCalledWith('deploy');

    rerender(<I18nProvider><SkillsPanel skills={[skill('v2 from port')]} {...props} /></I18nProvider>);
    expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe('v2 from port');
    expect(onDirtyChange).toHaveBeenLastCalledWith(null);
  });
});
