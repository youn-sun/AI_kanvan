# Agent Board

Cursor·VS Code 안에서 에이전트 작업을 카드 단위로 관리하는 칸반 확장 프로그램입니다. 카드마다 작업 명세(`intent.md`·`spec.md`·`plan.md`), 진행률, 에이전트 실행 이력, 코드 리뷰 결과를 함께 관리합니다. Claude Code·Codex·Cursor CLI를 구현자와 리뷰어로 지정해 실행할 수 있습니다.

- 기획: [intent.md](intent.md)
- 요구사항: [spec.md](spec.md)
- 구현 계획: [plan.md](plan.md)
- 에이전트 CLI 조사 결과: [docs/agent-cli.md](docs/agent-cli.md)

## 사용법

1. 명령 팔레트에서 **Agent Board: 보드 열기**를 실행하고 **이 레포에 보드 만들기**를 누릅니다.
2. Todo 열의 `+ 새 카드`로 카드를 만듭니다. 카드마다 `.agent-board/tasks/<작업 ID>/` 아래에 작업 문서 3종이 생깁니다.
3. 카드를 클릭해 상세 화면을 엽니다. **개요** 탭에서 구현자·리뷰어 에이전트를 지정하고, **Plan** 탭에서 체크리스트를 작성합니다.
4. **실행 이력** 탭에서 에이전트를 실행·재개·중단하거나 리뷰를 요청합니다. 실행하면 카드 전용 worktree(`../<레포>-worktrees/<작업 ID>`, 브랜치 `task/<작업 ID>`)가 만들어집니다.
5. 카드는 자동으로 옮겨집니다.
   - 구현자가 작업을 시작하면 In Progress로 갑니다. 보드에서 실행한 경우와 채팅 세션 모두 해당합니다.
   - 응답이 끝났을 때 체크리스트가 모두 완료돼 있으면 Review로 갑니다.
   - 리뷰가 통과하면 Done으로 갑니다. 리뷰어가 없는 카드는 Review에서 멈추니 직접 Done으로 옮기세요.
   - 작업 중에 카드를 손으로 옮기면 그 요청이 끝날 때는 자동으로 옮기지 않습니다.

   **자동 수정·재리뷰**를 켜면 리뷰 지적 사항을 구현자에게 넘기고 다시 리뷰합니다(기본 최대 3회).

**카드 문서**: 카드를 누르면 전체 화면 카드 화면이 열리고, 모든 카드가 canvas 스타일 문서로 보입니다. 글은 intent·spec·plan(Markdown)이고, 다이어그램·차트는 카드 폴더의 `canvas.tsx`에 컴포넌트로 두고 md에 ```` ```canvas 이름 ```` 블록으로 넣습니다. 문서는 워드처럼 글을 눌러 바로 고치고(Enter는 새 문단·새 항목), 그림 안의 글자는 두 번 눌러 고칩니다. 고친 글에서 벗어나면 원문 파일의 해당 줄만 저장됩니다. **코드 편집**은 그림 코드를 보드 옆 칸에 엽니다. 칸반 아래의 공용 문서 표는 문서·일자(마지막 커밋일)·브랜치·구분을 보여 주고, `.canvas.tsx`·`.md` 문서는 보드 안에서 같은 스타일로 열립니다. 구분은 문서 행의 `⋯`에서 지정합니다. API 명세서처럼 같은 구조가 반복되는 참조 문서는 페이지 전체를 컴포넌트로 쓴 `.canvas.tsx`입니다([docs/api.canvas.tsx](docs/api.canvas.tsx), 접점마다 Request/Response). 그림 코드는 Cursor canvas와 같은 형식(`import … from "cursor/canvas"`)이라 Cursor·Claude Code·Codex 어느 에이전트든 쓸 수 있습니다. **에이전트에게 그림 요청**을 누르면 에이전트가 [docs/canvas-guide.md](docs/canvas-guide.md)를 읽고 그림을 넣습니다.

**구분과 일정**: plan.md 절 제목을 `## [BE] 로그인 API`처럼 쓰면 그 아래 항목이 BE로 집계되어 보드 위쪽의 구분별 진척과 카드 태그에 나타납니다. 구분은 설정 화면에서 추가합니다. 카드 상세의 개요 탭에서 시작일·마감일·선행 카드를 지정하면, 마감일을 넘긴 카드에 D+N이 표시됩니다.

**에이전트 채팅으로 카드 만들기**: **에이전트 세션 Hook 설치**를 한 번 실행해 두면, 레포에서 Cursor·Claude Code·Codex 채팅에 보낸 첫 요청이 보드에 반영됩니다. 기존 카드에 속하는 요청이면 그 카드의 intent·spec·plan에 더해지고, 아니면 Todo에 새 카드가 생깁니다. 어느 쪽이든 에이전트에게 카드 ID와 작업 문서 경로가 전달됩니다. 판단에는 설치된 CLI(기본 Claude Code haiku)를 짧게 호출하므로 모델 사용량이 조금 듭니다.

**세션 열기**: 카드의 에이전트 칩(claude·codex·cursor)을 누르면 그 세션이 열립니다. 채팅에서 시작한 세션은 이 창의 Claude Code·Codex·Cursor 채팅 화면에서, 보드가 실행한 세션은 카드 worktree 터미널에서 이어 열립니다.

키보드: 카드에 포커스를 두고 `Alt+←/→`로 열을 옮기고, `Alt+↑/↓`로 순서를 바꾸고, `Enter`로 상세 화면을 엽니다.

## 명령

| 명령 | 설명 |
| --- | --- |
| Agent Board: 보드 열기 | 보드를 엽니다 |
| Agent Board: 카드 만들기 | 제목을 입력해 Todo에 카드를 만듭니다 |
| Agent Board: 카드 ID 변경 | 병합 후 ID가 겹친 카드에 새 ID를 줍니다 |
| Agent Board: 에이전트 세션 Hook 설치 | 도구에서 직접 시작한 세션도 카드에 반영되도록 Hook을 설치합니다 |
| Agent Board: 에이전트 CLI 다시 찾기 | 설치된 CLI와 버전을 다시 확인합니다 |
| Agent Board: 설정 열기 | 구분, 연결할 도구, 리뷰·실행 옵션, 카드 자동 생성을 한곳에서 설정합니다 |
| Agent Board: AI 채팅 열기 (Claude Code · Codex · Cursor) | 세 AI가 같은 대화를 공유하는 채팅 패널을 엽니다 |
| Agent Board: AI 채팅 모델 선택 (Fable · Opus · GPT …) | 채팅 AI별 모델을 고릅니다. 목록에 없는 이름은 입력창에 쳐서 씁니다 |
| Agent Board: GPT·Cursor 자문 → 코딩 오케스트레이션 실행 | 요청을 GPT·Cursor에 보내 계획을 맞추고, 코딩 에이전트가 구현한 뒤 두 쪽이 리뷰합니다 |

## 설정

보드 상단의 **설정** 버튼에서 모든 설정을 바꿀 수 있습니다. "팀 공유" 항목(구분, 이 보드에서 쓸 도구, 리뷰·실행 옵션)은 `board.json`에 저장되어 Git으로 공유되고, "이 기기" 항목은 아래 VS Code 사용자 설정에 저장됩니다.

| 설정 | 설명 |
| --- | --- |
| `agentBoard.toolPaths` | PATH에서 찾지 못하는 CLI 경로. 예: `{ "claude": "/opt/claude/bin/claude" }` |
| `agentBoard.autoCreateCards` | 연결되지 않은 세션의 첫 요청으로 카드를 만들거나 갱신합니다. 기본 `true` |
| `agentBoard.matcherTool` | 요청이 어느 카드에 속하는지 판단할 CLI. `auto`(Claude Code → Codex → Cursor), 도구 이름, `none`(키워드 비교만) |
| `agentBoard.chatModels` | AI 채팅에서 쓸 에이전트별 모델. 예: `{ "codex": "gpt-6-sol" }`. 비우면 각 CLI 기본값(또는 `.agent-board/orchestra.json`) |

카드의 `card.json`에서 에이전트별 옵션을 지정할 수 있습니다.

| 도구 | 옵션 | 기본값 |
| --- | --- | --- |
| 공통 | `model` | 도구 기본값 |
| Claude Code | `permissionMode` (구현자) | `acceptEdits` |
| Codex | `sandbox` (구현자) | `workspace-write` |
| Cursor | `force` (`"true"`면 `--force`) | 사용 안 함 |

## Jira 티켓 발급

카드로 Jira 티켓을 만들 수 있습니다.

1. **설정 → Jira**에서 사이트(예: `example.atlassian.net`)와 프로젝트 키(예: `FDE`)를 지정합니다. 이 값은 `board.json`에 저장되어 팀과 공유됩니다.
2. **계정 연결**을 눌러 Atlassian 이메일과 [API 토큰](https://id.atlassian.com/manage-profile/security/api-tokens)을 입력합니다. Jira에 로그인되는지 확인한 뒤 이 기기의 VS Code 비밀 저장소에만 저장합니다.
3. 카드 문서(intent.md·spec.md)를 확인하고 카드 **개요** 또는 **Jira** 탭에서 **이 카드 승인**을 누릅니다. 승인한 카드만 티켓으로 발급할 수 있습니다. 승인은 그 순간의 intent.md·spec.md 내용 해시로 `card.json`에 남고, 그 뒤 문서가 바뀌면(에이전트가 고친 경우 포함) 다시 승인해야 합니다. 초안을 만들 때와 등록 직전에 모두 확인합니다.
4. 카드의 **Jira** 탭에서 **이 카드로 티켓 초안 만들기**를 누릅니다. 초안은 카드 문서로 채워집니다.
   - 제목: `[서비스] 할 일`. 카드 제목이 `[서비스] …`로 시작하면 서비스로 씁니다. 최근 티켓 제목에 쓰인 서비스명을 추천합니다.
   - 배경·목적 ← intent.md의 목적·배경
   - 할 일 ← spec.md의 요구사항 (없으면 intent.md의 범위)
   - 완료 기준 ← spec.md의 완료 조건. "마케터 리뷰가 필요한 작업"·"배포가 필요한 작업"을 고르면 승인·배포 조건을 덧붙입니다.
5. 업무 유형과, 그 유형에 Jira가 필수로 요구하는 선택 필드(예: 업무 구분)를 고릅니다. 필드와 선택값은 Jira 생성 메타데이터에서 읽습니다.
6. 아래 미리보기가 Jira에 들어갈 내용입니다. 형식 검사에서 오류가 없으면 **이 내용대로 등록**을 누릅니다. 만든 티켓 키는 카드에 저장되고 카드 앞면에 표시됩니다.

형식 검사는 다음을 확인합니다.

- 오류(등록 불가): 유형·필수 선택 필드·서비스명·할 일 제목·배경·목적·할 일·완료 기준이 비어 있음, 키나 토큰으로 보이는 글
- 경고: "개발 완료"·"정상 동작" 같은 완료 기준, "미정"·"TBD", 기대 결과와 실제 결과가 없는 버그

같은 서비스에 제목이 비슷한 티켓이 있으면 후보로 보여 줍니다. 같은 일이면 **이 티켓에 연결**로 기존 티켓을 카드에 연결하세요. **나를 담당자로 지정**이 켜져 있으면(기본값) 연결한 계정을 담당자로 지정합니다. 프로젝트의 만들기 화면에 담당자 필드가 없으면 담당자 없이 만든 뒤 바로 지정합니다. Jira가 응답하지 않으면 다시 만들지 않고, 최근 30분 안에 내가 만든 같은 제목의 티켓을 찾아 연결합니다. 찾지 못하면 Jira에서 직접 확인하라고 알립니다.

## AI 채팅 (Claude · Codex · Cursor)

세 AI와 한 대화방에서 함께 작업합니다. 보드 위쪽의 **AI 채팅** 버튼이나 명령 팔레트(`Ctrl+Shift+P` / `Cmd+Shift+P`)의 **Agent Board: AI 채팅 열기**로 엽니다.

- **받을 AI 고르기**: 입력창 아래 칩의 이름(왼쪽)을 누르면 그 AI가 받습니다. 메시지에 `@claude`·`@codex`·`@cursor`를 쓰면 선택과 상관없이 멘션한 AI가 받습니다. `@`를 입력하면 자동완성이 뜨고, 받을 AI가 입력창 아래에 강조됩니다.
  - `@all`(또는 `@모두`)은 세 AI에게 차례로 보냅니다. 뒤에 답하는 AI는 앞 AI의 답을 보고 답합니다.
  - 별칭도 받습니다: `@gpt`→Codex, `@클로드`·`@코덱스`·`@커서`, 오타 `@cladue`. `@claude한테`·`@gpt랑`처럼 조사가 붙어도 됩니다.
- **맥락 공유**: 각 AI는 자기 CLI 세션을 이어 가고, 보낼 때마다 그 AI가 아직 못 본 메시지(사용자 요청과 다른 AI의 답)를 함께 받습니다. 그래서 Claude에게만 말한 내용을 Codex가 알고, Codex의 답을 Cursor가 이어받습니다. 세션이 사라졌으면 새 세션으로 대화 전체를 다시 보냅니다.
- **모델·생각 깊이**: 칩의 모델 부분(오른쪽 ▾)을 누르면 모델 메뉴가 열립니다. 계열 이름(예: Opus)은 그 계열의 최신, 오른쪽 버전 칩은 그 버전입니다. 맨 위 **생각 깊이**에서 에포트(low~max, AI마다 다름)를 고릅니다. 명령 **Agent Board: AI 채팅 모델 선택**으로도 바꿀 수 있습니다. 다음 메시지부터 적용되고 대화는 이어집니다. 답마다 그 답을 쓴 모델이 표시됩니다.
  - Claude: `fable`·`opus`·`sonnet`·`haiku`(각 계열의 최신)나 `claude-fable-5-2`·`claude-opus-5-5` 같은 전체 이름
  - Codex: 로그인한 계정의 모델 목록(`~/.codex/models_cache.json`)
  - Cursor: `cursor-agent --list-models`가 알려 주는 모델
  - **다른 모델 입력…**으로 목록에 없는 이름을 그대로 넘길 수 있습니다. **CLI 기본값**은 각 CLI 설정을 따릅니다. 채팅에서 고른 모델이 `agentBoard.chatModels` 설정보다 우선합니다.
- **모드**(위쪽): 파일을 고칠 수 있는지와 권한 요청을 얼마나 물을지를 함께 정합니다.
  - **Ask**: 모든 권한 요청을 채팅에서 묻습니다.
  - **Smart**(기본): Claude는 `auto` 권한 모드로 돌아 요청 의도에 맞는 작업을 스스로 허용합니다. 모든 AI에서 작업 폴더 안 파일 작업, 웹 검색, 단순한 읽기 명령(`ls`·`cat`·`grep`·`git status` 등, 명령 원문을 허용 목록으로 검사)은 묻지 않고, 그 밖의 것은 묻습니다.
  - **No break**: 모든 요청을 자동으로 이번만 허용합니다.
  - **Plan**: 읽기 전용입니다. 읽고 답하고 계획만 세웁니다.
  - 작업 폴더 밖이나 `.git`·`.claude` 같은 설정 폴더를 건드리는 파일 요청은 No break가 아니면 항상 묻습니다. 여러 요청이 한꺼번에 오면 하나씩 차례로 보여 줍니다.
- **권한 요청 카드**: 이번만 허용 · 항상 허용 · 거부. Claude의 "항상 허용"은 `.claude/settings.local.json`에 규칙으로 저장됩니다.
- **진행 표시·중지**: 작업 중인 AI는 지금 하는 일(예: `$ npm test`, `Read src/a.ts`)과 경과 시간을 보여 주고, **중지**로 멈출 수 있습니다. 고친 파일과 답변 속 파일 경로를 누르면 편집기에서 열립니다.
- **채팅 밖 세션에 보내기**: 메시지에 `@claude inbox TASK-5: 테스트 다시 돌려 줘`처럼 한 줄을 쓰면, 그 카드에 연결된 그 AI의 세션(카드 실행이나 터미널)에 한 번 전달됩니다. 그 세션이 다음 작업을 할 때 맥락으로 받습니다. 카드에 그 AI 세션이 없으면 보내지 않고 알려 줍니다. 사용자 메시지에서만 동작하고, 같은 메시지의 나머지 글은 평소처럼 채팅 AI에게 갑니다.
- **되돌리기**: 답의 되돌리기는 그 답 이전 상태로 파일을 되돌립니다. AI 기록에 없는 변경(직접 고쳤거나 명령이 만든 파일)이 있으면 **AI가 고친 파일만** 되돌릴지 **전부** 되돌릴지 고릅니다.
- **새 대화**는 새 대화방을 엽니다. `/clear`는 확인 후 지금 대화를 지웁니다. 대화는 `.agent-board/local/chat/room.json`에 저장되어 창을 다시 열어도 이어집니다(Git에는 올라가지 않습니다).

다른 AI에게 동시에 보내면 병렬로 일합니다. 같은 파일을 함께 고치면 서로 덮어쓸 수 있으니, 수정 작업은 한 AI씩 맡기는 것이 안전합니다.

## GPT·Cursor 자문 → 코딩 오케스트레이션

요청 하나를 GPT와 Cursor에 보내고, 두 답을 바탕으로 코딩 에이전트가 코드를 고칩니다.

1. **자문**: GPT와 Cursor에 같은 요청을 동시에 보냅니다. GPT는 설계(요구사항 해석·설계 결정·위험·테스트 전략)를, Cursor는 코드베이스(고칠 파일·함수·기존 패턴·구체적 수정 단계)를 맡습니다.
2. **토론**: 상대의 답을 서로에게 넘겨 계획을 고칩니다. 같은 세션을 이어 가므로 앞의 대화를 기억합니다. 의견이 갈리면 무엇을 왜 만들지는 GPT를, 어디에 어떻게 넣을지는 Cursor를 따릅니다.
3. **작업 지시서**: 두 사람의 최종 계획(단계·파일·위험·테스트)을 `brief.md`로 합칩니다.
4. **구현**: 코딩 에이전트(기본 Claude Code)가 지시서대로 코드를 고치고 검사를 돌립니다.
5. **리뷰·수정**: 시작 이후 바뀐 부분의 diff를 GPT와 Cursor가 리뷰합니다. 지적이 있으면 코더가 고치고 다시 리뷰합니다(기본 최대 2회).

자문자 한쪽이 실패하면 남은 쪽만으로 계속합니다. 응답 시간 초과나 일시적 오류는 다시 시도하고(기본 1회), 둘 다 실패하면 구현하지 않고 멈춥니다. 시작할 때 이미 고쳐져 있던 파일은 기준에 포함되므로 리뷰 대상에서 빠집니다.

**실행**: 명령 팔레트에서 **Agent Board: GPT·Cursor 자문 → 코딩 오케스트레이션 실행**을 고르고 요청과 카드(선택)를 지정하면 터미널에서 진행됩니다. `Ctrl+C`로 멈출 수 있습니다. 터미널에서 직접 실행할 수도 있습니다.

```sh
npm run build
node dist/orchestra.js "calc.js에 divide 함수를 추가하고 테스트도 써줘"
node dist/orchestra.js --card TASK-5 --coder codex --rounds 2 -f request.md
node dist/orchestra.js --help   # 전체 옵션
```

카드를 지정하면 그 카드의 intent·spec·plan을 맥락으로 보내고, 코더가 끝낸 plan.md 항목에 체크합니다. 실행 기록은 `.agent-board/local/orchestra/<실행 ID>/`에 남습니다. 이 폴더는 Git에 올라가지 않습니다.

- `transcript.md`·`transcript.json`: 오간 요청과 응답 전체, 세션 ID, 바뀐 파일, 결과
- `brief.md`: 코더에게 보낸 작업 지시서
- `logs/`: 각 CLI의 stdout 원문

**연동 방식**

| 참여자 | 기본 | 다른 방식 |
| --- | --- | --- |
| GPT | Codex CLI (`codex exec --json`, 읽기 전용 샌드박스, ChatGPT 로그인) | `--gpt openai`: OpenAI Responses API. `OPENAI_API_KEY`와 `--gpt-model`(또는 `OPENAI_MODEL`)이 필요합니다. 파일을 읽지 못하므로 카드 문서 내용을 붙여 보냅니다 |
| Cursor | Cursor CLI (`cursor-agent -p --mode ask`, 읽기 전용) | `cursor.mode: "plan"` |
| 코더 | Claude Code (`--permission-mode acceptEdits`) | `--coder codex`(workspace-write) · `--coder cursor` |

**팀 기본값**은 `.agent-board/orchestra.json`에 둡니다. 명령줄 옵션이 이 값을 덮어씁니다. API 키는 이 파일에 넣지 말고 환경 변수로 넘기세요.

```json
{
  "gpt": { "backend": "codex" },
  "cursor": { "enabled": true, "mode": "ask" },
  "coder": { "tool": "claude", "permissionMode": "acceptEdits" },
  "rounds": 1,
  "maxFixes": 2,
  "review": true,
  "consultTimeoutMin": 10,
  "coderTimeoutMin": 40,
  "retries": 1
}
```

GPT가 `model ... is not supported when using Codex with a ChatGPT account`로 실패하면 `~/.codex/config.toml`의 기본 모델을 이 계정에서 쓸 수 없는 것입니다. `--gpt-model`이나 `gpt.model`로 쓸 수 있는 모델을 지정하세요. 쓸 수 있는 모델은 `~/.codex/models_cache.json`에서 확인할 수 있습니다. 이런 요청 오류(4xx)는 다시 시도하지 않고, 그 자문자만 빼고 계속합니다.

`coder`의 다른 값(`model`·`permissionMode`·`sandbox`·`force` 등)은 카드 에이전트 옵션과 같은 뜻으로 코더 CLI에 넘어갑니다. 쓰기 권한이 없는 명령(예: Claude Code의 `acceptEdits`에서 테스트 실행)은 건너뛰고 보고에 남습니다.

## 저장 구조

| 경로 | 내용 | Git |
| --- | --- | --- |
| `.agent-board/board.json` | 공용 문서 목록, 보드 설정 | 공유 |
| `.agent-board/tasks/<ID>/card.json` | 카드 메타데이터 (승인 기록, 연결한 Jira 티켓 키 포함) | 공유 |
| `.agent-board/tasks/<ID>/{intent,spec,plan}.md` | 작업 문서 | 공유 |
| `.agent-board/deleted/<ID>` | 삭제된 ID 기록 (재사용 방지) | 공유 |
| `.agent-board/local/` | 실행 기록, 이벤트 로그, 세션 연결, Hook inbox | 제외 |

## Hook

**에이전트 세션 Hook 설치**를 실행하면 레포 루트와 각 카드 worktree에 아래 파일을 만들거나 기존 설정에 항목을 추가합니다. 기존 항목은 유지하고, 이 확장 프로그램이 넣은 항목(`AGENT_BOARD_HOOK=1`)만 교체합니다.

- Claude Code: `.claude/settings.local.json`
- Codex: `.codex/hooks.json` (Codex에서 프로젝트 Hook 신뢰가 필요합니다)
- Cursor: `.cursor/hooks.json`

Hook 스크립트는 이벤트를 `.agent-board/local/inbox/`에 파일로 남깁니다. 네트워크를 쓰지 않으며, 확장 프로그램이 꺼져 있을 때 받은 이벤트도 다음에 열 때 반영합니다. Hook 명령에는 이 기기의 절대 경로가 들어가므로 `.codex/hooks.json`·`.cursor/hooks.json`을 커밋하지 않도록 주의하세요.

## 개발

Cursor나 VS Code에서 이 폴더를 열고 `F5`(**Run Extension**)를 누르면 빌드 감시가 시작되고, 확장 프로그램이 적용된 새 창이 열립니다. 새 창에서 보드를 사용할 레포 폴더를 연 뒤 명령 팔레트에서 **Agent Board: 보드 열기**를 실행합니다. 코드를 고치면 자동으로 다시 빌드되며, 새 창에서 **Developer: Reload Window**를 실행하면 반영됩니다.

```sh
npm install
npm run build            # dist/에 확장 프로그램·웹뷰·Hook 스크립트 빌드
npm run watch            # 변경 감시 빌드 (F5가 자동으로 실행)
npm test                 # 단위 테스트 (가짜 에이전트 CLI로 실행 흐름 포함)
npm run test:integration # VS Code를 내려받아 확장 프로그램 활성화 확인
AGENT_BOARD_SMOKE=claude,codex npm run test:smoke  # 실제 CLI 실행 (모델 사용량 발생)
AGENT_BOARD_SMOKE=classify,autolink npm run test:smoke  # 실제 CLI로 카드 판단·자동 연결 확인
npm run package          # VSIX 생성
```

## 알려진 제한

- Cursor CLI는 문서 기준으로 연동했으며 실제 실행으로 검증하지 않았습니다. 읽기 전용 리뷰와 세션 목록은 지원하지 않습니다.
- Hook 명령은 macOS·Linux 셸 문법으로 작성됩니다. Windows는 확인하지 않았습니다.
- 팀 실시간 동기화는 범위 밖입니다. 카드 정보는 Git으로 공유합니다.
