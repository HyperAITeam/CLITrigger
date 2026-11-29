# 확장 개발 가이드

CLITrigger는 로컬에서 만든 **확장(extension)** 을 앱을 다시 빌드하지 않고 붙일 수 있습니다. 확장은 서버 쪽 코드(라우트, 세션 훅, MCP 도구)와 화면 쪽 코드(세션 창 패널), 설정 항목을 가질 수 있습니다.

실제 예:
- [`examples/hello-extension`](../examples/hello-extension) — 빌드 없이 동작하는 최소 예제 (패널·라우트·설정·세션 훅·MCP 도구)
- [SnapDiff](https://github.com/OSgoodYZ/SnapDiff) `packages/clitrigger` — 세션 Diff 패널. 번들러로 빌드하는 실전 예

> 확장은 이 컴퓨터에서 **CLITrigger와 같은 권한**으로 실행됩니다 (파일·프로세스·네트워크 모두). 믿을 수 있는 코드만 추가하세요.

## 추가하고 켜기

1. **설정(왼쪽 아래) → 확장** 에서 둘 중 하나로 추가
   - **GitHub에서 설치**: `owner/repo` 를 입력하면 그 저장소의 **최신 Release** 에서 확장 `.zip` 을 받아 설치 (아래 "GitHub 릴리스와 업데이트")
   - **폴더에서 추가**: 확장 폴더의 **전체 경로** 를 입력 — 기본은 CLITrigger 데이터 폴더 안으로 **복사**
   - **그 자리에서 불러오기** 를 체크하면 복사하지 않고 그 폴더를 바로 씀 — 확장을 개발할 때. 다시 빌드한 뒤 CLITrigger를 재시작하면 반영
2. 새로 추가한 확장은 **꺼진 상태** 입니다. **켜기** 를 누르면 권한 경고를 확인받습니다.
3. **CLITrigger를 다시 시작** 해야 적용됩니다 (켜기·끄기·추가·다시 가져오기·제거 모두). 데스크톱 앱은 화면의 **지금 다시 시작** 버튼을 쓰면 됩니다.

[원래 폴더에서 다시 가져오기] 는 복사로 추가한 확장에만 있고, 복사해 온 원래 폴더에서 다시 복사합니다 (그 자리에서 불러오는 확장은 다시 빌드하고 재시작하면 됨). 제거할 때 "데이터도 삭제" 를 고르면 확장 데이터 폴더와 설정도 지웁니다.

### GitHub 릴리스와 업데이트

- 확장 저장소의 GitHub Release에 빌드한 확장 폴더를 **.zip** 으로 첨부합니다. CLITrigger는 `.zip` 중 이름에 `clitrigger` 가 들어간 것을, 없으면 `.zip` 이 하나뿐일 때 그것을 씁니다. zip 안에 최상위 폴더가 하나면 그 안을 확장 폴더로 봅니다.
- 매니페스트에 `"update": { "github": "owner/repo" }` 를 넣으면, 폴더로 추가한 경우에도 그 저장소에서 업데이트를 확인합니다. GitHub에서 설치한 확장은 설치한 저장소에서 확인합니다. **그 자리에서 불러오는 확장은 업데이트 대상이 아닙니다.**
- 버전은 Release 태그(`v` 제외)와 매니페스트 `version` 을 semver로 비교합니다.
- 목록의 **업데이트 확인** / **vX로 업데이트** 버튼, 그리고 확장별 **자동 업데이트** 토글 (기본 꺼짐). 켜 두면 앱 시작 직후와 하루에 한 번 확인해 새 버전을 받아 둡니다. 모든 업데이트는 **재시작 후 적용** 됩니다.
- 받을 때 GitHub가 알려주는 sha256 해시가 있으면 대조하고, github.com HTTPS 주소에서만 받습니다. zip 안의 경로 탈출(`../`)·심볼릭 링크는 거부합니다.

확장 폴더 위치는 **DB 파일과 같은 폴더** 아래 `extensions/<id>/`, 데이터는 `extension-data/<id>/` 입니다 (데스크톱 앱: userData, npm CLI: `~/.clitrigger`, 개발 중: 저장소 루트). 환경변수 `CLITRIGGER_EXTENSIONS_HOME` 으로 기준 폴더를 바꿀 수 있습니다. 이 폴더에 확장 폴더를 직접 넣어도 다음 시작 때 목록에 나타납니다 (꺼진 상태).

## 폴더 구성

```
my-extension/
├─ clitrigger-extension.json   매니페스트 (필수)
├─ server.mjs                  서버 진입점 (선택, ESM)
└─ client.js                   화면 진입점 (선택, ESM)
```

- 실행에 필요한 것을 **전부 이 폴더에 넣어야** 합니다. CLITrigger는 `npm install` 을 하지 않습니다. 라이브러리를 쓰려면 번들해서 넣으세요.
- 네이티브 모듈(C/C++ 빌드)은 지원하지 않습니다.

## 매니페스트 `clitrigger-extension.json`

```json
{
  "id": "hello",
  "version": "0.1.0",
  "apiVersion": 1,
  "displayName": "Hello extension",
  "displayNameKo": "Hello 예제 확장",
  "description": "…",
  "server": "server.mjs",
  "client": "client.js",
  "contributes": {
    "sessionPanel": { "id": "hello", "title": "Hello", "replacesBuiltin": "diff" },
    "mcpTools": true,
    "settings": [
      { "key": "greeting", "type": "string", "default": "Hello", "title": "Greeting", "titleKo": "인사말" },
      { "key": "verbose", "type": "boolean", "default": false, "title": "Verbose log", "scope": "app" }
    ]
  }
}
```

| 필드 | 설명 |
|---|---|
| `id` | `^[a-z0-9][a-z0-9-]*$`. 확장 폴더(`extensions/`)에 직접 넣을 때는 폴더 이름이 id와 같아야 함 (설정 화면으로 추가하면 알아서 맞춤) |
| `apiVersion` | 지금은 `1`. 다르면 불러오지 않고 오류로 표시 |
| `server`, `client` | 확장 폴더 안의 상대 경로. `../` 나 절대 경로는 거부 |
| `contributes.sessionPanel` | 세션 창 패널. **현재 붙일 수 있는 자리는 Diff 자리 하나** (`replacesBuiltin: "diff"`) — 세션 창의 Diff 버튼·`Ctrl/⌘+Shift+D` 가 이 패널을 엽니다. 여러 확장이 선언하면 id 순으로 첫 번째만 쓰입니다 |
| `contributes.settings` | 설정 항목 (아래) |
| `update.github` | `"owner/repo"` — 업데이트를 받을 GitHub 저장소 (선택) |

## 서버 쪽 — `activate(ctx)`

서버 진입점은 **ESM** 이어야 합니다: `.mjs` 를 쓰거나 폴더에 `"type": "module"` 인 `package.json` 을 두세요. `activate` 를 이름으로 내보내거나 `default` 객체에 넣습니다. `activate` 가 예외를 던지면 그 확장만 오류로 표시되고, 그때까지 등록한 훅·도구는 하나도 남지 않습니다.

```js
export function activate(ctx) {
  ctx.router.get('/hello/:name', (req, res) => res.json({ hi: req.params.name }));   // GET /api/ext/<id>/hello/:name
  ctx.sessions.onStart(async (s) => { /* CLI가 뜨기 전 */ });
  ctx.mcp.registerTool('greet', { description: '…', args: { name: { type: 'string' } } }, ({ name }) => `hi ${name}`);
}
```

| `ctx` | 설명 |
|---|---|
| `id`, `dataDir` | 확장 id, 확장 전용 쓰기 폴더 |
| `log(level, message)` | 서버 로그에 `[ext:<id>]` 로 기록 |
| `router` | Express 라우터. `/api/ext/<id>/` 에 붙고 **로그인 뒤** 에 있음 |
| `sessions.get(id)` | `{ id, projectId, workDir, resume }` — `workDir` 는 CLI가 도는 폴더(worktree면 그 경로, `/` 구분) |
| `sessions.onStart(fn)` | **CLI 프로세스가 뜨기 전에** 호출. CLITrigger는 돌려준 promise를 **최대 3초** 기다린 뒤 CLI를 시작합니다. CLI가 파일을 만지기 전에 끝나야 하는 일(예: 기준 스냅샷)을 여기서 하세요 |
| `sessions.onDeleted(fn)` | 세션이 지워질 때 (프로젝트를 지워 딸린 세션이 지워질 때도) |
| `projects.get(id)` | `{ id, name, path, vcsType }` |
| `settings.get(key, projectId?)` | 실제 적용 값: 프로젝트 값 → 앱 공통 값 → 매니페스트 기본값 |
| `settings.onChange(fn)` | 설정이 바뀌면 `(key, projectId \| null)` 로 호출 — 재시작 없이 반영 |
| `mcp.registerTool(name, def, handler)` | CLITrigger MCP(`/mcp`)에 `<id>_<name>` 으로 노출 (`-` 는 `_`). 인자는 `{ type: 'string'\|'number'\|'boolean', description?, optional? }` 맵. 반환값이 문자열이 아니면 JSON으로 보냄 |

## 화면 쪽 — 세션 패널

화면 진입점은 브라우저가 `import()` 하는 **ESM 한 파일** 입니다. `activate()` 가 `{ sessionPanel: Component }` 를 돌려주면 그 컴포넌트가 세션 창의 Diff 자리에 그려집니다.

**React는 CLITrigger 것을 써야 합니다.** 확장이 React를 따로 들고 오면 hook 오류("Invalid hook call")가 납니다. CLITrigger는 `window.__CLITRIGGER_EXT__` 에 `{ React, ReactDOM, ReactDOMClient, jsxRuntime }` 을 노출합니다.

- 빌드 없이 쓸 때: `const { React } = window.__CLITRIGGER_EXT__` 후 `React.createElement` ([hello 예제](../examples/hello-extension/client.js))
- 번들러로 빌드할 때: `react` 와 `react/jsx-runtime` 을 이 전역을 다시 내보내는 작은 모듈로 **alias** 하세요. 예: SnapDiff의 `packages/clitrigger/src/shims/` 와 `build.mjs`

패널이 받는 props:

| prop | 설명 |
|---|---|
| `sessionId`, `projectId` | 세션·프로젝트 id |
| `onClose()` | 패널 닫기 |
| `settings` | 이 프로젝트에 실제 적용되는 설정 값 |
| `lang`, `theme` | `'ko' \| 'en'`, 앱 테마 |
| `fetchJson(path, init?)` | 이 확장의 서버 라우트 호출. `path` 는 `/api/ext/<id>/` 기준 상대 경로 |
| `sendWs(msg)`, `onWsEvent(cb)` | CLITrigger WebSocket. 예: `sendWs({ type: 'git:watch', projectId })` 후 `git:changed` 이벤트로 파일 변경 감지, 끝나면 `git:unwatch` |

패널 안에서 오류가 나면 그 패널 자리에만 오류가 표시되고 세션 창은 그대로입니다. 색은 CLITrigger 테마 변수(`var(--color-bg-card)`, `var(--color-text-primary)` 등)를 쓰면 라이트/다크를 자동으로 따릅니다.

## 설정 항목

`contributes.settings` 에 선언하면 입력 화면이 자동으로 생깁니다.

| 필드 | 설명 |
|---|---|
| `key` | `^[a-zA-Z0-9_.-]+$` |
| `type` | `string` · `number` (`min`/`max`) · `boolean` · `enum` (`enum: [...]`) · `string[]` (한 줄에 하나) |
| `default` | 기본값 (타입에 맞아야 함) |
| `title` / `titleKo`, `description` / `descriptionKo` | 화면 문구 |
| `scope` | 생략: 앱 공통 + 프로젝트별 덮어쓰기. `"app"`: 앱 공통만 |

- **앱 공통 값**: 설정(왼쪽 아래) → 확장 → [설정]
- **프로젝트별 값**: 프로젝트 설정(오른쪽 위) → 확장. 항목마다 "앱 설정 따름" 을 끄면 그 프로젝트만 다른 값
- 값은 서버에서 검증합니다 (타입·enum·min/max). 바꾸면 바로 저장되고 `settings.onChange` 가 불립니다.

## REST API (참고)

모두 로그인 뒤 `/api` 아래에 있습니다.

| 메서드 | 경로 | 설명 |
|---|---|---|
| GET | `/api/extensions` | 확장 목록과 상태 (`enabled`, `loaded`, `pendingRestart`, `error`) |
| POST | `/api/extensions/install` | `{ path, link? }` — 폴더 추가 · `{ github: "owner/repo" }` — 최신 Release 설치 |
| POST | `/api/extensions/:id/check-update` | 최신 Release 확인 (`{ current, latest, available }`) |
| POST | `/api/extensions/:id/github-update` | 최신 Release로 업데이트 (재시작 후 적용) |
| PUT | `/api/extensions/:id/auto-update` | `{ enabled }` — 자동 업데이트 켜기·끄기 |
| POST | `/api/extensions/:id/enable` · `/disable` | 켜기·끄기 (재시작 후 적용) |
| POST | `/api/extensions/:id/update` | 원래 폴더에서 다시 가져오기 |
| DELETE | `/api/extensions/:id?purge=1` | 제거 (`purge=1`: 데이터·설정도) |
| GET / PUT | `/api/extensions/:id/settings[?projectId=]` | 설정 읽기 / `{ values: { key: value \| null } }` 저장 (`null` = 그 단계 값 지움) |
| GET | `/api/extensions/:id/files/<경로>` | 불러온 확장의 파일 (화면 진입점을 여기서 import) |
| * | `/api/ext/:id/...` | 확장이 `ctx.router` 에 등록한 라우트 |

## 알아둘 점

- **재시작해야 적용**: 서버 쪽 ESM 모듈은 실행 중에 내릴 수 없어서, 켜기·끄기·추가·다시 가져오기·제거는 재시작 후 적용됩니다. 화면의 "재시작 필요" 표시는 이 경우들을 모두 알려주지만 (같은 버전을 다시 가져온 경우 포함), **그 자리에서 불러오는 확장을 다시 빌드한 경우** 는 CLITrigger가 알 수 없으니 직접 재시작하세요.
- **시작 훅은 짧게**: `onStart` 는 세션 시작을 최대 3초 늦출 수 있습니다. 3초가 넘으면 CLI는 그냥 시작합니다.
- **붙일 수 있는 자리**: 현재 화면 자리는 세션 Diff 자리 하나입니다. 프로젝트 탭 같은 다른 자리는 아직 없습니다.
