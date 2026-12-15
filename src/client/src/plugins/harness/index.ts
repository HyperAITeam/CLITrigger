import type { ClientPluginManifest } from '../types';
import HarnessPanel from './HarnessPanel';
import HarnessSettings from './HarnessSettings';

export const harnessClientPlugin: ClientPluginManifest = {
  id: 'harness',
  displayName: 'Harness',
  displayNameKo: '하네스',
  PanelComponent: HarnessPanel,
  SettingsComponent: HarnessSettings,
  hasTab: false,
  isEnabled: (project) => !!project.path,
  translations: {
    en: {
      'tabs.harness': 'Harness',
      'tabs.harness.help': 'Edit your global Claude/Antigravity/Codex CLI config — settings, memory, and MCP servers — without leaving the project. Note: changes affect your user-level CLI dirs, not the worktree.',
      'harness.settingsTitle': 'Harness Configuration',
      'harness.settingsDesc': 'Edit Claude / Antigravity / Codex CLI settings, memory files, and MCP servers.',
      'harness.loading': 'Loading harness configuration…',
      'harness.cli.claude': 'Claude',
      'harness.cli.antigravity': 'Antigravity',
      'harness.cli.codex': 'Codex',
      'harness.section.settings': 'Settings',
      'harness.section.mcp': 'MCP Servers',
      'harness.field.model': 'Model',
      'harness.field.modelPlaceholder.claude': 'e.g. claude-sonnet-4-6',
      'harness.field.modelPlaceholder.antigravity': 'e.g. leave blank for default',
      'harness.field.modelPlaceholder.codex': 'e.g. gpt-5',
      'harness.field.approvalMode': 'Approval Mode',
      'harness.field.sandbox': 'Sandbox',
      'harness.field.unset': '(unset)',
      'harness.save': 'Save',
      'harness.saving': 'Saving…',
      'harness.cancel': 'Cancel',
      'harness.edit': 'Edit',
      'harness.delete': 'Delete',
      'harness.noChanges': 'No changes',
      'harness.memory.placeholder': 'Project context the AI should always know about (preferences, conventions, key files)…',
      'harness.memory.expand': 'Expand editor',
      'harness.memory.collapse': 'Collapse editor',
      'harness.localMemory.create': 'Create CLAUDE.local.md',
      'harness.memory.resize': 'Drag to resize, double-click to reset',
      'harness.find.open': 'Find (Ctrl+F)',
      'harness.find.placeholder': 'Find… (Enter: next, Shift+Enter: previous)',
      'harness.find.prev': 'Previous match',
      'harness.find.next': 'Next match',
      'harness.find.close': 'Close (Esc)',
      'harness.hooks.empty': 'No hooks configured.',
      'harness.hooks.editJson': 'Edit JSON',
      'harness.hooks.invalidJson': 'Invalid JSON — fix the syntax and try again.',
      'harness.hooks.parkedNote': 'Disabled hooks are kept in hooks.disabled.json next to the hooks file and restored when re-enabled.',
      'harness.skills.empty': 'No skills found.',
      'harness.plugins.empty': 'No plugins installed for this project.',
      'harness.plugins.noteGlobal': 'This CLI keeps plugin on/off state in its user config, so toggling applies to every project. Takes effect in new sessions.',
      'harness.plugins.note': 'Toggling writes a per-project override (.claude/settings.json, or settings.local.json if it already sets the plugin). Takes effect in new Claude sessions.',
      'harness.toggle.enable': 'Enable',
      'harness.toggle.disable': 'Disable',
      'harness.port.button': 'Import from Claude',
      'harness.port.buttonReverse': 'Import from AGENTS.md',
      'harness.port.running': 'Importing…',
      'harness.port.apply': 'Import',
      'harness.port.note':
        'Copies CLAUDE.md into a marked block in AGENTS.md, skills into .agents/skills/, and hooks to Codex for the events both CLIs have.',
      'harness.port.noteReverse':
        'Adds an @AGENTS.md import to CLAUDE.md (a reference, not a copy, so the two can\'t drift) and brings .agents/skills/ and Codex hooks into Claude.',
      'harness.port.confirm': 'Import the Claude harness into this CLI?',
      'harness.port.confirmReverse': 'Import the AGENTS.md side into Claude?',
      'harness.port.checking': 'Checking…',
      'harness.port.pending': 'There are changes to import.',
      'harness.port.upToDate': 'Up to date.',
      'harness.port.memory.ported': 'AGENTS.md: update the block copied from CLAUDE.md',
      'harness.port.memory.imported': 'CLAUDE.md: add an @AGENTS.md import',
      'harness.port.memory.merged':
        'AGENTS.md: the old copied block is replaced by the current CLAUDE.md; CLAUDE.md keeps only @AGENTS.md',
      'harness.port.memory.unwrapped':
        'AGENTS.md: the old copied block stays as plain text (its markers are removed); CLAUDE.md imports AGENTS.md',
      'harness.port.memory.brokenMarkers':
        'Instructions: AGENTS.md\'s clitrigger:port-from-claude markers were edited by hand, so it is left alone. Fix or remove the markers first.',
      'harness.port.memory.sharedSource': 'Instructions: CLAUDE.md already imports AGENTS.md, nothing to copy',
      'harness.port.memory.empty': 'Instructions: the source file is empty',
      'harness.port.skillsAdded': 'Add skills',
      'harness.port.skillsUpdated': 'Update skills',
      'harness.port.hooksAdded': 'Add hooks',
      'harness.port.hooksSkipped': 'Skipped hooks',
      'harness.port.skip.noEquivalent': 'no matching event',
      'harness.port.skip.claudeEnv': 'uses a Claude-only variable',
      'harness.port.skip.unsupported': 'Antigravity hooks are not converted',
      'harness.port.previewFiles': 'Preview instruction files after import',
      'harness.check.title': 'Harness check',
      'harness.check.desc':
        'Finds instruction files that are too long, paths and hook scripts that don\'t exist, skills without a description, and lines repeated from global instructions.',
      'harness.check.button': 'Check',
      'harness.check.running': 'Checking…',
      'harness.check.clean': 'No problems found.',
      'harness.check.memoryTooLarge': 'too long ({detail})',
      'harness.check.missingPath': 'mentions a path that doesn\'t exist: {detail}',
      'harness.check.skillNoDescription': 'skill "{detail}" has no description (the CLI uses it to decide when to load the skill)',
      'harness.check.hookScriptMissing': 'hook runs a script that doesn\'t exist: {detail}',
      'harness.check.duplicateLines': '{count} lines repeated in {detail}',
      'harness.refine.button': 'Refine with AI',
      'harness.refine.confirm':
        'Create and start a task in which the project\'s default CLI cleans up the harness files? Review its changes before merging, like any task.',
      'harness.refine.title': 'Refine the agent harness',
      'harness.refine.running': 'Starting…',
      'harness.refine.startFailed': 'The refine task was created but could not start ({error}). Start it from the task list.',
      'harness.refine.started': 'Started the refine task. Follow it in the task list.',
      'harness.refine.noFindings': '(none)',
      'harness.refine.prompt': `Refine this project's AI agent harness.

Files: CLAUDE.md, AGENTS.md, .claude/skills/*/SKILL.md, .agents/skills/*/SKILL.md, and the hooks in .claude/settings.json, .codex/hooks.json and .agents/hooks.json — only those tracked by git.

Do:
- Merge rules that contradict or repeat each other into one
- Fix or remove rules that no longer match the code (files, paths or commands that don't exist)
- Remove explanations the code already makes obvious; shorten long ones
- Give every skill without a clear description a one-line description of when to use it

Keep to:
- Don't change what a rule means. If you're not sure it's wrong, leave it
- Don't edit any other file. If a finding below is about a file that isn't in this list or isn't in your working folder (e.g. an untracked CLAUDE.local.md), leave it and mention it in your final report
- Summarize what you changed and why in the commit message

Static check findings:
{findings}`,
      'harness.mcp.sync': 'Copy to other CLIs',
      'harness.mcp.syncNone': 'The other CLIs already have these servers.',
      'harness.mcp.syncConfirm': 'Add or update these MCP servers in the other CLIs? Nothing is removed.',
      'harness.mcp.syncAdd': 'add',
      'harness.mcp.syncUpdate': 'update',
      'harness.mcp.add': 'Add Server',
      'harness.mcp.empty': 'No MCP servers configured.',
      'harness.mcp.addTitle': 'Add MCP Server',
      'harness.mcp.editTitle': 'Edit MCP Server',
      'harness.mcp.alias': 'Alias',
      'harness.mcp.transport': 'Transport',
      'harness.mcp.command': 'Command',
      'harness.mcp.args': 'Arguments (space-separated)',
      'harness.mcp.env': 'Environment (one KEY=VALUE per line)',
      'harness.mcp.url': 'URL',
      'harness.mcp.headers': 'Headers (one KEY=VALUE per line)',
      'harness.mcp.confirmRemove': 'Remove MCP server "{alias}"?',
      'harness.mcp.errAlias': 'Alias is required.',
      'harness.mcp.errAliasExists': 'An MCP server with this alias already exists.',
      'harness.mcp.errCommand': 'Command is required for stdio transport.',
      'harness.mcp.errUrl': 'URL is required for HTTP/SSE transport.',
      'harness.warning.worktreeIsolation.title': 'Edits apply outside CLITrigger worktrees',
      'harness.warning.worktreeIsolation.body':
        'Changes are saved to the project root. CLI tools launched directly from your terminal pick them up immediately. CLITrigger todos run inside .worktrees/<branch>/, so tracked files (CLAUDE.md, .claude/settings.json) are only included once you commit, and untracked files (.mcp.json, settings.local.json) are not copied automatically.',
      'harness.warning.tomlComments': 'Note: saving Codex config.toml via this UI may strip existing comments. Edit the file in a text editor if you want to preserve them.',
      'harness.warning.codexTrustLevel.title': 'Codex trust level required',
      'harness.warning.codexTrustLevel.body':
        'Codex only loads project-level config.toml when this project is marked trusted in your user-global ~/.codex/config.toml. Add the snippet below to enable it:',
    },
    ko: {
      'tabs.harness': '하네스',
      'tabs.harness.help': 'Claude/Antigravity/Codex의 사용자 설정·메모리·MCP 서버를 한 곳에서 편집. 변경은 worktree가 아니라 사용자 글로벌 CLI 디렉토리에 적용됩니다.',
      'harness.settingsTitle': '하네스 구성',
      'harness.settingsDesc': 'Claude / Antigravity / Codex CLI 설정·메모리 파일·MCP 서버를 편집합니다.',
      'harness.loading': '하네스 구성 불러오는 중…',
      'harness.cli.claude': 'Claude',
      'harness.cli.antigravity': 'Antigravity',
      'harness.cli.codex': 'Codex',
      'harness.section.settings': '설정',
      'harness.section.mcp': 'MCP 서버',
      'harness.field.model': '모델',
      'harness.field.modelPlaceholder.claude': '예: claude-sonnet-4-6',
      'harness.field.modelPlaceholder.antigravity': '예: 비워두면 기본값',
      'harness.field.modelPlaceholder.codex': '예: gpt-5',
      'harness.field.approvalMode': '승인 모드',
      'harness.field.sandbox': '샌드박스',
      'harness.field.unset': '(미설정)',
      'harness.save': '저장',
      'harness.saving': '저장 중…',
      'harness.cancel': '취소',
      'harness.edit': '편집',
      'harness.delete': '삭제',
      'harness.noChanges': '변경사항 없음',
      'harness.memory.placeholder': 'AI가 항상 알고 있어야 할 프로젝트 컨텍스트(취향, 컨벤션, 주요 파일)…',
      'harness.memory.expand': '에디터 확대',
      'harness.memory.collapse': '에디터 축소',
      'harness.localMemory.create': 'CLAUDE.local.md 만들기',
      'harness.memory.resize': '드래그로 높이 조절, 더블클릭으로 초기화',
      'harness.find.open': '찾기 (Ctrl+F)',
      'harness.find.placeholder': '찾기… (Enter: 다음, Shift+Enter: 이전)',
      'harness.find.prev': '이전 결과',
      'harness.find.next': '다음 결과',
      'harness.find.close': '닫기 (Esc)',
      'harness.hooks.empty': '설정된 hook이 없습니다.',
      'harness.hooks.editJson': 'JSON 편집',
      'harness.hooks.invalidJson': 'JSON 형식이 올바르지 않습니다. 수정 후 다시 저장하세요.',
      'harness.hooks.parkedNote': '꺼진 훅은 훅 파일 옆 hooks.disabled.json 에 보관되며, 다시 켜면 복원됩니다.',
      'harness.skills.empty': '스킬이 없습니다.',
      'harness.plugins.empty': '이 프로젝트에서 쓰는 플러그인이 없습니다.',
      'harness.plugins.noteGlobal': '이 CLI는 플러그인 켜짐 상태를 사용자 전역 설정에만 저장하므로, 켜기/끄기가 모든 프로젝트에 적용됩니다. 새 세션부터 반영됩니다.',
      'harness.plugins.note': '켜기/끄기는 이 프로젝트에만 적용됩니다 (.claude/settings.json, 해당 플러그인이 settings.local.json에 있으면 그쪽). 새 Claude 세션부터 반영됩니다.',
      'harness.toggle.enable': '켜기',
      'harness.toggle.disable': '끄기',
      'harness.port.button': 'Claude에서 가져오기',
      'harness.port.buttonReverse': 'AGENTS.md 쪽에서 가져오기',
      'harness.port.running': '가져오는 중…',
      'harness.port.apply': '가져오기',
      'harness.port.note':
        'CLAUDE.md는 AGENTS.md 안의 표시된 블록으로, 스킬은 .agents/skills/로 복사하고, 훅은 두 CLI에 다 있는 이벤트만 Codex로 옮깁니다.',
      'harness.port.noteReverse':
        'CLAUDE.md에 @AGENTS.md 불러오기를 넣고(복사가 아니라 참조라서 둘이 어긋나지 않음), .agents/skills/와 Codex 훅을 Claude로 가져옵니다.',
      'harness.port.confirm': 'Claude 하네스를 이 CLI로 가져올까요?',
      'harness.port.confirmReverse': 'AGENTS.md 쪽 하네스를 Claude로 가져올까요?',
      'harness.port.checking': '확인 중…',
      'harness.port.pending': '가져올 변경이 있어요.',
      'harness.port.upToDate': '이미 맞춰져 있어요.',
      'harness.port.memory.ported': 'AGENTS.md: CLAUDE.md를 복사한 블록 갱신',
      'harness.port.memory.imported': 'CLAUDE.md: @AGENTS.md 불러오기 추가',
      'harness.port.memory.merged':
        'AGENTS.md: 예전 복사 블록 자리에 지금 CLAUDE.md 내용을 넣고, CLAUDE.md에는 @AGENTS.md만 남김',
      'harness.port.memory.unwrapped':
        'AGENTS.md: 예전 복사 블록은 표시만 지우고 내용은 그대로 둠, CLAUDE.md는 AGENTS.md를 불러옴',
      'harness.port.memory.brokenMarkers':
        '지침: AGENTS.md의 clitrigger:port-from-claude 표시가 손으로 고쳐져 있어 건드리지 않음. 표시를 바로잡거나 지운 뒤 다시 하세요.',
      'harness.port.memory.sharedSource': '지침: CLAUDE.md가 이미 AGENTS.md를 불러와서 옮길 게 없음',
      'harness.port.memory.empty': '지침: 원본 파일이 비어 있음',
      'harness.port.skillsAdded': '스킬 추가',
      'harness.port.skillsUpdated': '스킬 갱신',
      'harness.port.hooksAdded': '훅 추가',
      'harness.port.hooksSkipped': '건너뛴 훅',
      'harness.port.skip.noEquivalent': '대응 이벤트 없음',
      'harness.port.skip.claudeEnv': 'Claude 전용 환경 변수 사용',
      'harness.port.skip.unsupported': 'Antigravity 훅은 변환하지 않음',
      'harness.port.previewFiles': '가져온 뒤 지침 파일 미리보기',
      'harness.check.title': '하네스 점검',
      'harness.check.desc': '너무 긴 지침 파일, 없는 경로와 훅 스크립트, description 없는 스킬, 전역 지침과 겹치는 줄을 찾습니다.',
      'harness.check.button': '점검',
      'harness.check.running': '점검 중…',
      'harness.check.clean': '문제를 찾지 못했어요.',
      'harness.check.memoryTooLarge': '너무 김 ({detail})',
      'harness.check.missingPath': '가리키는 경로가 없음: {detail}',
      'harness.check.skillNoDescription': '스킬 "{detail}"에 description이 없음 (CLI가 이걸 보고 스킬을 언제 쓸지 정함)',
      'harness.check.hookScriptMissing': '훅이 부르는 스크립트가 없음: {detail}',
      'harness.check.duplicateLines': '겹치는 줄 {count}개: {detail}',
      'harness.refine.button': 'AI로 다듬기',
      'harness.refine.confirm':
        '프로젝트 기본 CLI가 하네스 파일을 정리하는 작업을 만들어 바로 시작할까요? 결과는 다른 작업처럼 변경 내용을 검토한 뒤 병합합니다.',
      'harness.refine.title': '하네스 다듬기',
      'harness.refine.running': '시작하는 중…',
      'harness.refine.startFailed': '다듬기 작업은 만들었지만 시작하지 못했어요 ({error}). 작업 목록에서 시작하세요.',
      'harness.refine.started': '다듬기 작업을 시작했어요. 작업 목록에서 확인하세요.',
      'harness.refine.noFindings': '(없음)',
      'harness.refine.prompt': `이 프로젝트의 AI 에이전트 하네스를 다듬어 주세요.

대상 파일: CLAUDE.md, AGENTS.md, .claude/skills/*/SKILL.md, .agents/skills/*/SKILL.md, 그리고 .claude/settings.json·.codex/hooks.json·.agents/hooks.json의 hooks. 이 중 git으로 추적되는 파일만.

할 일:
- 서로 모순되거나 겹치는 규칙을 하나로 합치기
- 지금 코드와 맞지 않는 규칙(없는 파일·경로·명령)을 고치거나 지우기
- 코드만 봐도 알 수 있는 설명은 지우고, 긴 설명은 짧게 줄이기
- description이 없거나 모호한 스킬에는 언제 쓰는지 한 줄로 적기

지킬 점:
- 규칙의 뜻을 바꾸지 말 것. 틀렸는지 확실하지 않으면 그대로 둘 것
- 위 파일 말고는 고치지 말 것. 아래 점검 결과 중 목록 밖 파일이나 작업 폴더에 없는 파일(예: git에 없는 CLAUDE.local.md)에 대한 것은 건드리지 말고 마지막 보고에 따로 적을 것
- 바꾼 내용과 이유를 커밋 메시지에 요약할 것

정적 점검 결과:
{findings}`,
      'harness.mcp.sync': '다른 CLI에도 맞추기',
      'harness.mcp.syncNone': '다른 CLI에 이미 모두 있어요.',
      'harness.mcp.syncConfirm': '다른 CLI에 이 MCP 서버들을 추가하거나 갱신할까요? 지우는 건 없어요.',
      'harness.mcp.syncAdd': '추가',
      'harness.mcp.syncUpdate': '갱신',
      'harness.mcp.add': '서버 추가',
      'harness.mcp.empty': '등록된 MCP 서버가 없습니다.',
      'harness.mcp.addTitle': 'MCP 서버 추가',
      'harness.mcp.editTitle': 'MCP 서버 편집',
      'harness.mcp.alias': '별칭',
      'harness.mcp.transport': '전송 방식',
      'harness.mcp.command': '명령어',
      'harness.mcp.args': '인자 (공백 구분)',
      'harness.mcp.env': '환경 변수 (한 줄에 KEY=VALUE)',
      'harness.mcp.url': 'URL',
      'harness.mcp.headers': '헤더 (한 줄에 KEY=VALUE)',
      'harness.mcp.confirmRemove': 'MCP 서버 "{alias}" 을(를) 삭제할까요?',
      'harness.mcp.errAlias': '별칭은 필수입니다.',
      'harness.mcp.errAliasExists': '이미 같은 별칭의 MCP 서버가 있습니다.',
      'harness.mcp.errCommand': 'stdio 전송 방식에는 명령어가 필요합니다.',
      'harness.mcp.errUrl': 'HTTP/SSE 전송 방식에는 URL이 필요합니다.',
      'harness.warning.worktreeIsolation.title': '편집 사항은 CLITrigger worktree 밖에 적용됩니다',
      'harness.warning.worktreeIsolation.body':
        '변경 사항은 프로젝트 루트에 저장됩니다. 터미널에서 CLI를 직접 띄울 때는 바로 적용되지만, CLITrigger의 todo는 .worktrees/<branch>/ 안에서 실행되므로 추적 파일(CLAUDE.md, .claude/settings.json)은 커밋해야 다음 worktree 생성 시 반영되고, untracked 파일(.mcp.json, settings.local.json)은 자동으로 복사되지 않습니다.',
      'harness.warning.tomlComments': '참고: 이 UI로 Codex config.toml을 저장하면 기존 주석이 사라질 수 있습니다. 주석을 보존하려면 텍스트 에디터에서 직접 편집하세요.',
      'harness.warning.codexTrustLevel.title': 'Codex 신뢰 수준이 필요합니다',
      'harness.warning.codexTrustLevel.body':
        'Codex는 ~/.codex/config.toml에 이 프로젝트가 trusted로 등록된 경우에만 프로젝트별 config.toml을 읽습니다. 아래 스니펫을 추가하세요:',
    },
  },
};
