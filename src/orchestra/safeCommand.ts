// Smart 모드에서 묻지 않고 허용할 "읽기만 하는" 셸 명령을 판별한다.
// 위험한 것을 막는 방식이 아니라, 확실히 안전한 형태만 허용하는 방식이다(허용 목록).
// - 명령 원문으로 판단한다(잘린 화면 제목으로 판단하면 "ls …; rm -rf ~" 같은 뒷부분을 못 본다).
// - 셸 특수문자(; & | > < $ ` ( ) 따옴표 \ 줄바꿈 등)가 하나라도 있으면 묻는다. 파이프·이어 쓰기도 허용하지 않는다.
// - 명령마다 받는 옵션을 정해 두고, 파일 인자는 작업 폴더 안의 상대 경로만 받는다.

/** 명령에 쓸 수 있는 글자. 이 밖의 글자가 있으면 셸이 다르게 해석할 수 있어 묻는다 */
const SAFE_CHARS = /^[A-Za-z0-9 _./:=,@+%-]+$/;

/** 설정·저장소 내부라 내용을 자동으로 읽게 두지 않는 폴더 */
const PROTECTED = new Set(['.git', '.claude', '.codex', '.cursor', '.ssh', '.aws', '.gnupg']);

/** 작업 폴더 안의 상대 경로인지(절대 경로·~·..·보호 폴더·환경 파일은 아니다) */
function insidePath(arg: string): boolean {
  if (arg.startsWith('/') || arg.startsWith('~') || arg.includes('://')) return false;
  const parts = arg.split('/').filter(Boolean);
  if (parts.some((p) => p === '..' || PROTECTED.has(p.toLowerCase()))) return false;
  // .env·.env.local 같은 비밀 파일은 묻는다.
  return !parts.some((p) => /^\.env(\..*)?$/i.test(p));
}

interface Rule {
  /** 받는 옵션(정규식). 옵션 값이 따로 오면 valueFlags에 적는다 */
  flags: RegExp;
  /** 다음 단어를 값으로 받는 옵션과 그 값의 형식 */
  valueFlags?: Record<string, RegExp>;
  /** 옵션이 아닌 첫 단어를 패턴으로 받는다(grep·rg). 경로 검사를 하지 않는다 */
  pattern?: boolean;
  /** 경로 인자를 받는지 */
  paths?: boolean;
}

const NUM = /^\d{1,6}$/;
const RULES: Record<string, Rule> = {
  ls: { flags: /^-[alhRtrSAF1d]+$/, paths: true },
  pwd: { flags: /^$/ },
  cat: { flags: /^-[nbs]+$/, paths: true },
  head: { flags: /^-(n|c|\d{1,6})$|^-n\d{1,6}$/, valueFlags: { '-n': NUM, '-c': NUM }, paths: true },
  tail: { flags: /^-(n|c|\d{1,6})$|^-n\d{1,6}$/, valueFlags: { '-n': NUM, '-c': NUM }, paths: true },
  wc: { flags: /^-[lwcm]+$/, paths: true },
  grep: { flags: /^-[rRniIlcwvEFHhos]+$/, valueFlags: { '-m': NUM, '-A': NUM, '-B': NUM, '-C': NUM }, pattern: true, paths: true },
  rg: { flags: /^-[niIlcwvFSsuH]+$|^--(line-number|ignore-case|count|files-with-matches|fixed-strings|hidden|no-heading)$/, valueFlags: { '-m': NUM, '-A': NUM, '-B': NUM, '-C': NUM }, pattern: true, paths: true },
  uname: { flags: /^-[asmnrv]+$/ },
  whoami: { flags: /^$/ },
  date: { flags: /^-u$/ },
  echo: { flags: /^-n$/, pattern: true },
};

/** git 하위 명령별 규칙. 패치·외부 diff·페이저를 쓰는 옵션은 받지 않는다 */
const GIT_RULES: Record<string, Rule> = {
  status: { flags: /^(-s|-b|-sb|--short|--branch|--porcelain|-uno|-uall)$/, paths: true },
  log: { flags: /^(--oneline|--graph|--decorate|--stat|--name-only|--name-status|--all|-\d{1,4})$/, valueFlags: { '-n': NUM }, paths: true },
  'rev-parse': { flags: /^(--show-toplevel|--show-prefix|--abbrev-ref|--short|--git-dir|--is-inside-work-tree)$/, pattern: true },
};

function argsAllowed(rule: Rule, args: string[]): boolean {
  let patternTaken = !rule.pattern;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a.startsWith('-') && a !== '-') {
      const value = rule.valueFlags?.[a];
      if (value) {
        if (!value.test(args[++i] ?? '')) return false;
        continue;
      }
      if (!rule.flags.test(a)) return false;
      continue;
    }
    if (!patternTaken) {
      patternTaken = true;
      continue;
    }
    if (!rule.paths || !insidePath(a)) return false;
  }
  return true;
}

/** 명령 전체가 확실히 읽기만 하는지. 조금이라도 애매하면 false(사람에게 묻는다) */
export function isReadOnlyCommand(command: string | undefined): boolean {
  if (!command) return false;
  const c = command.trim();
  if (!c || c.length > 300 || !SAFE_CHARS.test(c)) return false;
  const [cmd, ...args] = c.split(/ +/);
  if (cmd === 'git') {
    const [sub, ...rest] = args;
    if (sub === 'branch') return rest.length === 1 && rest[0] === '--show-current';
    const rule = sub ? GIT_RULES[sub] : undefined;
    return !!rule && argsAllowed(rule, rest);
  }
  const rule = cmd ? RULES[cmd] : undefined;
  return !!rule && argsAllowed(rule, args);
}

/**
 * 승인 요청 제목에서 명령을 꺼낸다. 원문을 모를 때만 쓴다(Cursor). 제목이 잘렸으면(…) 판단하지 않는다.
 * "Bash: cmd" · "`cmd`" 형식을 받는다. 여러 줄 제목은 판단하지 않는다.
 */
export function commandFromTitle(title: string): string | undefined {
  if (title.includes('\n') || title.includes('…')) return undefined;
  let s = title.trim();
  const prefixed = /^(Bash|Shell|Run|Terminal|Execute)\s*:\s*(.+)$/i.exec(s);
  if (prefixed) s = prefixed[2]!.trim();
  const ticked = /^`([^`]+)`$/.exec(s);
  if (ticked) s = ticked[1]!.trim();
  return s || undefined;
}
