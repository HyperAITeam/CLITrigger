import { describe, it, expect } from 'vitest';
import path from 'path';
import { claudeTrustKey, withFolderTrust } from '../claude-trust.js';

const home = path.resolve('/home/me');
const project = path.join(home, 'work', 'proj');
const trusted = (dir: string) => ({ projects: { [claudeTrustKey(dir)]: { hasTrustDialogAccepted: true } } });

describe('withFolderTrust', () => {
  it('trusts an unseen folder, keeping the rest of the config and the entry\'s other fields', () => {
    const config = { userID: 'u', projects: { [claudeTrustKey(project)]: { allowedTools: ['x'] } } };
    expect(withFolderTrust(config, project, home)).toEqual({
      userID: 'u',
      projects: { [claudeTrustKey(project)]: { allowedTools: ['x'], hasTrustDialogAccepted: true } },
    });
  });

  it('changes nothing when the folder or an ancestor is already trusted', () => {
    expect(withFolderTrust(trusted(project), project, home)).toBeNull();
    expect(withFolderTrust(trusted(project), path.join(project, '.worktrees', 'task-1'), home)).toBeNull();
  });

  it('refuses the home folder and anything above it', () => {
    expect(withFolderTrust({}, home, home)).toBeNull();
    expect(withFolderTrust({}, path.dirname(home), home)).toBeNull();
    expect(withFolderTrust({}, project, home)).not.toBeNull();
  });

  it('leaves a config whose projects is not an object alone', () => {
    expect(withFolderTrust({ projects: [] }, project, home)).toBeNull();
  });
});
