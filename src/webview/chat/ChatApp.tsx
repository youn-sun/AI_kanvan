// Claude Code·Codex·Cursor 공용 채팅 화면.
// 받을 AI는 본문의 @멘션이 정하고, 멘션이 없으면 입력창 아래에서 고른 AI가 받는다.

import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import type { AgentUsage } from '../../core/runs';
import { AGENT_NAMES, IMAGE_MIMES, MAX_IMAGE_BYTES, CHAT_MODES, chatImages, chatModeOf, effortLevels, isUnsupportedModelError, modelMissing, orderForPermissions, parseMentions, type ChatAgentId, type ChatMode, type ChatAgentInfo, type ChatMessage, type ChatModelOption, type ChatState, type Effort, type ChatToWebview } from '../../shared/chat';
import { translate, type Locale, type MessageKey } from '../../shared/i18n';
import { api, send } from './api';
import { Markdown } from './Markdown';
import claudeIcon from './icons/claude.svg';
import codexIcon from './icons/codex.svg';
import cursorDarkIcon from './icons/cursor-dark.svg';
import cursorLightIcon from './icons/cursor-light.svg';
import { imageFiles } from './clipboard';
import { exactSlash, slashQuery, slashSuggestions, type SlashSuggestion } from './slash';

/** CLI(Hook) 권한 요청의 버튼 이름. ACP 에이전트는 자기가 정한 이름을 쓴다 */
const PERMISSION_LABELS: Record<string, MessageKey> = {
  allow_once: 'chat.permAllowOnce',
  allow_always: 'chat.permAllowAlways',
  codex_allow_in_project: 'chat.permAllowInProject',
  reject_once: 'chat.permDeny',
};

/** ACP 에이전트의 버튼은 종류(kind)로 이름을 붙인다 */
const PERMISSION_KIND_LABELS: Record<string, MessageKey> = {
  allow_once: 'chat.permAllowOnce',
  allow_always: 'chat.permAlways',
  reject_once: 'chat.permDeny',
  reject_always: 'chat.permDenyAlways',
};

const MODE_LABELS: Record<ChatMode, MessageKey> = { ask: 'chat.modeAsk', smart: 'chat.modeSmart', nobreak: 'chat.modeNoBreak', plan: 'chat.modePlan' };
const MODE_HINTS: Record<ChatMode, MessageKey> = {
  ask: 'chat.modeAskHint',
  smart: 'chat.modeSmartHint',
  nobreak: 'chat.modeNoBreakHint',
  plan: 'chat.modePlanHint',
};

const AGENTS: ChatAgentId[] = ['claude', 'codex', 'cursor'];

/** 각 도구의 대표 아이콘(설치된 Claude Code·ChatGPT 확장과 Cursor 앱에 든 SVG). Cursor는 테마별로 다르다 */
const AGENT_ICONS: Record<ChatAgentId, string[]> = {
  claude: [claudeIcon],
  codex: [codexIcon],
  cursor: [cursorDarkIcon, cursorLightIcon],
};

function AgentIcon({ agent }: { agent: ChatAgentId }) {
  const [dark, light] = AGENT_ICONS[agent];
  return (
    <span className={`agent-icon icon-${agent}`} aria-hidden>
      {/* 빌드 때 넣은 고정 SVG라 그대로 그린다 */}
      <span className={light ? 'icon-dark' : undefined} dangerouslySetInnerHTML={{ __html: dark! }} />
      {light && <span className="icon-light" dangerouslySetInnerHTML={{ __html: light }} />}
    </span>
  );
}

/** "Bash: npm test" → ['Bash', 'npm test']. 앞부분이 도구 이름처럼 짧을 때만 나눈다 */
function splitTitle(title: string): [string | undefined, string] {
  const i = title.indexOf(': ');
  return i > 0 && i <= 24 && !title.slice(0, i).includes('\n') ? [title.slice(0, i), title.slice(i + 2)] : [undefined, title];
}

function buttonClass(kind: string): string {
  if (kind === 'allow_once' || kind === 'allow') return 'btn btn-primary';
  if (kind.startsWith('allow')) return 'btn btn-secondary';
  return 'btn btn-danger';
}

/** 8단계: 이 메시지가 채팅 밖 세션으로 보낸 메시지함 줄의 상태 */
function MailStatus({ m, locale }: { m: ChatMessage; locale: Locale }) {
  if (!m.mail?.length) return null;
  const key = { pending: 'chat.mailPending', delivered: 'chat.mailDelivered', failed: 'chat.mailFailed' } as const;
  return (
    <div className="mail-status">
      {m.mail.map((x, i) => (
        <div key={i} className="mail-line">
          <span className={`badge mail-${x.status}`} title={x.error}>
            {translate(locale, key[x.status], { agent: AGENT_NAMES[x.to], card: x.card })}
            {x.role && (x.role === 'implementer' || x.role === 'reviewer') && ` · ${translate(locale, `role.${x.role}`)}`}
          </span>
          <span className="mail-text">{x.text}</span>
        </div>
      ))}
    </div>
  );
}

/** 에이전트의 실행 권한 요청. 사람이 고를 때까지 에이전트는 기다린다 */
function PermissionCard({
  reply,
  permission,
  t,
  onAnswer,
}: {
  reply: string;
  permission: NonNullable<ChatMessage['permission']>;
  t: (k: MessageKey) => string;
  /** 답을 고르면(맨 아래에 띄운 답을 원래 자리로 돌려보내며 그 위치로 스크롤한다) */
  onAnswer?: (reply: string) => void;
}) {
  const [tool, body] = splitTitle(permission.title);
  return (
    <div className="permission" role="group" aria-label={t('chat.permissionAsk')}>
      <div className="permission-head">
        <svg className="permission-icon" viewBox="0 0 16 16" aria-hidden>
          <path d="M8 1.5 2.5 3.6v4.1c0 3.3 2.3 5.9 5.5 6.8 3.2-.9 5.5-3.5 5.5-6.8V3.6L8 1.5Z" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" />
          <path d="M8 5v3.6M8 10.6v.4" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
        </svg>
        <span>{t('chat.permissionAsk')}</span>
        {permission.outside && <span className="permission-flag">{t('chat.permOutside')}</span>}
        {permission.risky && <span className="permission-flag" title={t('chat.permRiskyHint')}>{t('chat.permRisky')}</span>}
        {!!permission.more && <span className="permission-more">{t('chat.permMore').replace('{n}', String(permission.more))}</span>}
      </div>
      <div className="permission-body">
        {tool && <span className="permission-tool">{tool}</span>}
        <pre className="permission-command">{body}</pre>
      </div>
      <div className="permission-actions">
        {permission.options.map((o) => (
          <button
            key={o.id}
            className={buttonClass(o.kind)}
            onClick={() => {
              onAnswer?.(reply);
              send({ type: 'answerPermission', id: reply, permissionId: permission.id, optionId: o.id });
            }}
          >
            {(() => {
              const key = PERMISSION_LABELS[o.id] ?? PERMISSION_KIND_LABELS[o.kind];
              return key ? t(key) : o.name;
            })()}
          </button>
        ))}
      </div>
    </div>
  );
}
/** 자동완성에 보일 멘션. 별칭(오타·한글)은 입력하면 인식만 한다. */
const SUGGEST: { word: string; label: string; agent?: ChatAgentId }[] = [
  { word: 'claude', label: 'Claude', agent: 'claude' },
  { word: 'codex', label: 'Codex (GPT)', agent: 'codex' },
  { word: 'cursor', label: 'Cursor', agent: 'cursor' },
  { word: 'all', label: 'Claude · Codex · Cursor' },
];

function elapsed(from: string, to?: string): string {
  const s = Math.max(0, Math.round(((to ? Date.parse(to) : Date.now()) - Date.parse(from)) / 1000));
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`;
}

function time(at: string): string {
  return new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

const compactTokens = new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 });
const usd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });

function usageSummary(usage: AgentUsage, locale: Locale, exact = false): string {
  const parts: string[] = [];
  const tokens = usage.turnTokens ?? usage.sessionTokens;
  if (tokens !== undefined) {
    parts.push(translate(locale, usage.turnTokens === undefined ? 'chat.sessionTokens' : 'chat.turnTokens', {
      count: exact ? tokens.toLocaleString(locale) : compactTokens.format(tokens),
    }));
  }
  if (usage.sessionCostUsd !== undefined) {
    const cost = usage.sessionCostUsd > 0 && usage.sessionCostUsd < 0.01 ? '<$0.01' : usd.format(usage.sessionCostUsd);
    parts.push(translate(locale, 'chat.sessionCost', { cost }));
  }
  return parts.join(' · ');
}

/** 커서 앞에서 입력 중인 @단어 */
function mentionAt(text: string, caret: number): { start: number; query: string } | undefined {
  const m = /(^|[^\w@])@([\p{L}\p{N}_-]*)$/u.exec(text.slice(0, caret));
  return m ? { start: caret - m[2]!.length - 1, query: m[2]!.toLowerCase() } : undefined;
}

/** 본문의 @멘션을 강조해 보여 준다. */
function Highlighted({ text }: { text: string }) {
  const parts = text.split(/((?:^|(?<=[^\w@]))@[\p{L}\p{N}_-]+)/u);
  return (
    <>
      {parts.map((p, i) => {
        const ids = p.startsWith('@') ? parseMentions(p) : [];
        return ids.length ? (
          <span key={i} className={`mention agent-${ids.length > 1 ? 'all' : ids[0]}`}>
            {p}
          </span>
        ) : (
          <span key={i}>{p}</span>
        );
      })}
    </>
  );
}

/** 메시지 원문(Markdown)을 클립보드에 복사한다. 잠깐 "복사됨"으로 바뀐다. */
function CopyButton({ text, t }: { text: string; t: (k: MessageKey) => string }) {
  const [status, setStatus] = useState<MessageKey>('chat.copy');
  return (
    <button
      className="link"
      disabled={status !== 'chat.copy'}
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(text);
          setStatus('chat.copied');
        } catch {
          setStatus('chat.copyFailed');
        }
        setTimeout(() => setStatus('chat.copy'), 1500);
      }}
    >
      {t(status)}
    </button>
  );
}


/** 버블에는 경로 문장 대신 미리보기만 보여 준다. 원문은 그대로 저장된다. */
function withoutImageMarkdown(text: string): string {
  return text.replace(/!\[[^\]\n]*\]\([^)\s]+\)/g, (reference) => chatImages(reference).length ? '' : reference).trim();
}

/** 이미지를 base64로 읽어 확장에 보낸다. 확장이 저장하고 입력창에 참조를 넣는다. */
async function sendImages(files: File[], showError: (key: MessageKey) => void): Promise<void> {
  for (const f of files) {
    if (!Object.hasOwn(IMAGE_MIMES, f.type)) {
      showError('chat.imageUnsupported');
      continue;
    }
    if (f.size > MAX_IMAGE_BYTES) {
      showError('chat.imageTooLarge');
      continue;
    }
    try {
      const data = await new Promise<string>((resolve, reject) => {
        const r = new FileReader();
        r.onload = () => resolve(String(r.result).replace(/^data:[^,]*,/, ''));
        r.onerror = () => reject(r.error);
        r.readAsDataURL(f);
      });
      send({ type: 'attachImage', name: f.name || 'pasted', mime: f.type, data });
    } catch {
      showError('chat.imageReadFailed');
    }
  }
}

/** 메시지의 첨부 이미지 미리보기. 누르면 편집기에서 연다. */
function Thumbnails({ text, imageBase }: { text: string; imageBase?: string }) {
  const images = chatImages(text);
  if (!images.length || !imageBase) return null;
  return (
    <div className="thumbs">
      {images.map((img) => (
        <button key={img.path} className="thumb" title={img.path} onClick={() => send({ type: 'openFile', path: img.path })}>
          <img src={`${imageBase}/${img.path}`} alt={img.alt} loading="lazy" decoding="async" />
        </button>
      ))}
    </div>
  );
}

function Message({
  m,
  t,
  locale,
  agents,
  onStop,
  imageBase,
  onAnswer,
}: {
  m: ChatMessage;
  t: (k: MessageKey) => string;
  locale: Locale;
  agents: ChatAgentInfo[];
  onStop: (id: string) => void;
  imageBase?: string;
  onAnswer?: (reply: string) => void;
}) {
  const [, tick] = useState(0);
  const active = m.status === 'running' || m.status === 'queued';
  useEffect(() => {
    if (m.status !== 'running') return;
    const timer = setInterval(() => tick((n) => n + 1), 1000);
    return () => clearInterval(timer);
  }, [m.status]);

  if (m.from === 'user') {
    return (
      <div className="msg msg-user">
        <div className="msg-head">
          <span className="who">{t('chat.you')}</span>
          <span className="to">
            →{' '}
            {(m.to ?? []).map((id) => (
              <span key={id} className={`chip agent-${id}`}>
                {AGENT_NAMES[id]}
              </span>
            ))}
          </span>
          <span className="time">{time(m.at)}</span>
          <span className="actions">
            <button className="link" title={t('chat.resendHint')} onClick={() => send({ type: 'send', text: m.text, agent: m.to?.[0] ?? 'claude' })}>
              {t('chat.resend')}
            </button>
            <CopyButton text={m.text} t={t} />
          </span>
        </div>
        <div className="bubble">
          {withoutImageMarkdown(m.text) && <Highlighted text={withoutImageMarkdown(m.text)} />}
          <Thumbnails text={m.text} imageBase={imageBase} />
        </div>
        <MailStatus m={m} locale={locale} />
      </div>
    );
  }

  // 답한 모델을 보여 준다. 아직 시작 전이면 지금 고른 모델이다.
  const model = m.model ?? (m.status === 'queued' ? agents.find((a) => a.id === m.from)?.model : undefined);
  return (
    <div className={`msg msg-agent agent-${m.from} status-${m.status ?? 'done'}`}>
      <div className="msg-head">
        <AgentIcon agent={m.from} />
        <span className="who">{AGENT_NAMES[m.from]}</span>
        {model && <span className="model">{model}</span>}
        {m.usage && <span className="usage" title={usageSummary(m.usage, locale, true)}>{usageSummary(m.usage, locale)}</span>}
        {!!m.to?.length && (
          <span className="to" title={t('chat.handoff')}>
            →{' '}
            {m.to.map((id) => (
              <span key={id} className={`chip agent-${id}`}>
                {AGENT_NAMES[id]}
              </span>
            ))}
          </span>
        )}
        <span className="time">
          {time(m.at)}
          {m.status !== 'queued' && ` · ${elapsed(m.at, m.endedAt)}`}
        </span>
        {m.live && (
          <span className="badge badge-live" title={m.live.files.join('\n')}>
            {translate(locale, 'chat.liveOf', { agent: AGENT_NAMES[m.live.of] })}
          </span>
        )}
        {m.live?.delivered && <span className="badge">{t('chat.liveDelivered')}</span>}
        {m.live?.missed && (
          <span className="badge" title={t('chat.liveMissedHint')}>
            {t('chat.liveMissed')}
          </span>
        )}
        {m.live?.nextTurn && (
          <span className="badge" title={t('chat.liveNextTurnHint')}>
            {t('chat.liveNextTurn')}
          </span>
        )}
        {m.status === 'stopped' && <span className="badge">{t('chat.stopped')}</span>}
        {m.status === 'error' && <span className="badge badge-error">{t('chat.failed')}</span>}
        {active && (
          <button className="link stop" onClick={() => onStop(m.id)}>
            {t('chat.stop')}
          </button>
        )}
        {m.checkpoint?.rewoundAt && <span className="badge">{t('chat.rewound')}</span>}
        {!!m.handoffBlocked?.length && (
          <>
            <span className="badge badge-error" title={t('chat.handoffBlockedHint')}>
              {translate(locale, 'chat.handoffBlocked', { agents: m.handoffBlocked.map((a) => AGENT_NAMES[a]).join(', ') })}
            </span>
            <button className="link" title={t('chat.handoffContinueHint')} onClick={() => send({ type: 'continueHandoff', id: m.id })}>
              {t('chat.handoffContinue')}
            </button>
          </>
        )}
        {m.plan?.ran && <span className="badge">{t('chat.planRan')}</span>}
        {!active && m.text && (
          <span className="actions">
            {m.plan && !m.plan.ran && m.status === 'done' && (
              <button className="link run-plan" title={t('chat.runPlanHint')} onClick={() => send({ type: 'runPlan', id: m.id })}>
                {t('chat.runPlan')}
              </button>
            )}
            {m.checkpoint && !!m.changes?.length && (
              <button className="link" title={t('chat.rewindHint')} onClick={() => send({ type: 'rewind', id: m.id })}>
                {t('chat.rewind')}
              </button>
            )}
            <CopyButton text={m.text} t={t} />
          </span>
        )}
      </div>
      {active && (
        <div className="working">
          <span className="spinner" aria-hidden />
          <span>{m.status === 'queued' ? t('chat.queued') : (m.activity ?? t('chat.running'))}</span>
        </div>
      )}
      {m.permission && <PermissionCard reply={m.id} permission={m.permission} t={t} onAnswer={onAnswer} />}
      <MailStatus m={m} locale={locale} />
      {m.worktreeApply && (
        <div className="permission" role="group" aria-label={t('chat.worktreeConflict')}>
          <div className="permission-head">
            <span>{t('chat.worktreeConflict')}</span>
          </div>
          <div className="permission-body">
            <pre className="permission-command">{m.worktreeApply.conflicts.join('\n')}</pre>
          </div>
          <div className="permission-actions">
            <button className="btn btn-primary" onClick={() => send({ type: 'resolveWorktree', id: m.id, action: 'apply' })}>
              {t('chat.worktreeOverwrite')}
            </button>
            <button className="btn" onClick={() => send({ type: 'resolveWorktree', id: m.id, action: 'discard' })}>
              {t('chat.worktreeDiscard')}
            </button>
          </div>
        </div>
      )}
      {m.text && (
        <div className={active ? 'draft' : undefined}>
          <Markdown text={m.text} onFile={(p) => send({ type: 'openFile', path: p })} />
        </div>
      )}
      {m.error && <pre className="error">{m.error}</pre>}
      {m.error && isUnsupportedModelError(m.error) && <p className="error-hint">{t('chat.modelUnsupported')}</p>}
      {!!m.changes?.length && (
        <div className="changes">
          <span className="label">{t('chat.changed')}</span>
          {m.changes.map((f) => (
            <span key={f} className="change-file">
              <button className="file" onClick={() => send({ type: 'openFile', path: f })}>{f}</button>
              <button
                className="link"
                aria-label={`${t('chat.openDiff')} ${f}`}
                onClick={() => send({ type: 'openChatDiff', id: m.id, path: f })}
              >
                {t('chat.openDiff')}
              </button>
            </span>
          ))}
        </div>
      )}
    </div>
  );
}

/** 칩에 보일 짧은 모델 이름. 없으면 CLI 기본값 */
function modelLabel(info: ChatAgentInfo | undefined, t: (k: MessageKey) => string): string {
  const id = info?.model ?? '';
  const name = !id ? t('chat.modelDefault') : (info?.models.find((m) => m.id === id)?.label ?? id);
  return info?.effort ? `${name} · ${info.effort}` : name;
}

/** 모델 메뉴 맨 위: 생각 깊이(에포트). "기본"은 CLI·모델 기본값 */
function EffortRow({ info, t }: { info: ChatAgentInfo; t: (k: MessageKey) => string }) {
  const levels = effortLevels(info.id, info.models.find((m) => m.id === info.model));
  const pick = (effort: Effort | '') => send({ type: 'effort', agent: info.id, effort });
  return (
    <li className="effort-row" role="presentation" title={t('chat.effortHint')}>
      <span className="effort-label">{t('chat.effort')}</span>
      <span className="family-versions">
        <button className={`version-chip${!info.effort ? ' is-current' : ''}`} onClick={() => pick('')}>
          {t('chat.effortDefault')}
        </button>
        {levels.map((l) => (
          <button key={l} className={`version-chip${info.effort === l ? ' is-current' : ''}`} onClick={() => pick(l)}>
            {l}
          </button>
        ))}
      </span>
    </li>
  );
}

/** 메뉴 항목(role=option)에 포커스가 있을 때 Enter·Space로 고른다(마우스 없이도 쓸 수 있게) */
function clickOnEnter(e: KeyboardEvent<HTMLElement>): void {
  const el = e.target as HTMLElement;
  if ((e.key === 'Enter' || e.key === ' ') && el.getAttribute('role') === 'option') {
    e.preventDefault();
    el.click();
  }
}

type ModelGroup =
  | { kind: 'family'; family: string; latest?: ChatModelOption; versions: ChatModelOption[] }
  | { kind: 'single'; model: ChatModelOption };

/** 계열이 있는 모델은 계열 한 줄(최신 별칭 + 버전들)로 묶고, 나머지는 한 줄씩 둔다. 처음 나온 순서를 지킨다 */
function groupModels(options: ChatModelOption[]): ModelGroup[] {
  const groups: ModelGroup[] = [];
  const byFamily = new Map<string, Extract<ModelGroup, { kind: 'family' }>>();
  for (const m of options) {
    if (!m.family) {
      groups.push({ kind: 'single', model: m });
      continue;
    }
    let g = byFamily.get(m.family);
    if (!g) {
      g = { kind: 'family', family: m.family, versions: [] };
      byFamily.set(m.family, g);
      groups.push(g);
    }
    if (m.version) g.versions.push(m);
    else g.latest ??= m;
  }
  return groups;
}

/** 계열 한 줄: 왼쪽 이름은 최신(별칭, 없으면 가장 앞 버전), 오른쪽 칩은 그 버전 */
function FamilyRow({
  group,
  current,
  choose,
  t,
}: {
  group: Extract<ModelGroup, { kind: 'family' }>;
  current: string;
  choose: (id: string) => void;
  t: (k: MessageKey) => string;
}) {
  const head = group.latest ?? group.versions[0]!;
  const inGroup = group.latest?.id === current || group.versions.some((v) => v.id === current);
  return (
    <li role="option" aria-selected={inGroup} className={`family-row${inGroup ? ' active' : ''}`}>
      <button className="family-name" onClick={() => choose(head.id)} title={group.latest ? t('chat.modelLatestHint') : head.id}>
        <span className="check">{inGroup ? '✓' : ''}</span>
        <span>{group.family}</span>
        {group.latest && <span className="muted latest-tag">{t('chat.modelLatest')}</span>}
      </button>
      <span className="family-versions">
        {group.versions.map((v) => (
          <button key={v.id} className={`version-chip${v.id === current ? ' is-current' : ''}`} onClick={() => choose(v.id)} title={v.id}>
            {v.version}
          </button>
        ))}
      </span>
    </li>
  );
}

/**
 * 에이전트 칩 아래(위로 펼쳐지는) 모델 목록. 칩을 누르면 그 에이전트를 고르고 목록을 연다.
 * 목록에 없는 이름은 "다른 모델 입력…"으로 넣는다.
 */
function ModelMenu({
  info,
  t,
  hasSession,
  busy,
  busyHint,
  onClose,
}: {
  info: ChatAgentInfo;
  t: (k: MessageKey) => string;
  hasSession: boolean;
  busy: boolean;
  /** 답하는 중이라 열 수 없을 때의 안내(에이전트 이름이 들어간 번역문) */
  busyHint: string;
  onClose: () => void;
}) {
  const terminalBlocked = !hasSession || busy;
  const current = info.model ?? '';
  const options = info.models.some((m) => m.id === current) || !current ? info.models : [{ id: current, label: current }, ...info.models];
  const choose = (model: string) => {
    send({ type: 'model', agent: info.id, model });
    onClose();
  };
  return (
    <ul className={`model-menu agent-${info.id}`} role="listbox" aria-label={`${AGENT_NAMES[info.id]} ${t('chat.model')}`} onKeyDown={clickOnEnter}>
      <EffortRow info={info} t={t} />
      <li role="option" tabIndex={0} aria-selected={!current} className={!current ? 'active' : undefined} onClick={() => choose('')}>
        <span className="check">{!current ? '✓' : ''}</span>
        <span>{t('chat.modelDefault')}</span>
      </li>
      {groupModels(options).map((g) =>
        g.kind === 'family' ? (
          <FamilyRow key={g.family} group={g} current={current} choose={choose} t={t} />
        ) : (
          <li key={g.model.id} role="option" tabIndex={0} aria-selected={g.model.id === current} className={g.model.id === current ? 'active' : undefined} onClick={() => choose(g.model.id)}>
            <span className="check">{g.model.id === current ? '✓' : ''}</span>
            <span>{g.model.label}</span>
            {g.model.label !== g.model.id && <span className="muted model-id">{g.model.id}</span>}
          </li>
        ),
      )}
      {!info.models.length && <li className="muted disabled">{t('chat.modelLoading')}</li>}
      <li
        role="option" tabIndex={0}
        aria-selected={false}
        className="custom"
        onClick={() => {
          send({ type: 'customModel', agent: info.id });
          onClose();
        }}
      >
        <span className="check" />
        <span>{t('chat.modelCustom')}</span>
      </li>
      {/* 모델 목록과 성격이 다른 동작이라 줄을 나눠 둔다. 대화가 없거나 답하는 중이면 누를 수 없다. */}
      <li
        role="option" tabIndex={0}
        aria-selected={false}
        aria-disabled={terminalBlocked}
        className={`custom terminal${terminalBlocked ? ' disabled' : ''}`}
        title={!hasSession ? t('chat.openTerminalNoSession') : busy ? busyHint : undefined}
        onClick={() => {
          if (terminalBlocked) return;
          send({ type: 'openTerminal', agent: info.id });
          onClose();
        }}
      >
        <span className="check">⌨</span>
        <span>{t('chat.openTerminal')}</span>
      </li>
    </ul>
  );
}

/** 모드 아이콘(16px, currentColor) */
function ModeIcon({ mode }: { mode: ChatMode }) {
  const common = { fill: 'none', stroke: 'currentColor', strokeWidth: 1.4, strokeLinecap: 'round' as const, strokeLinejoin: 'round' as const };
  return (
    <svg className="mode-icon" viewBox="0 0 16 16" aria-hidden>
      {mode === 'ask' && (
        <>
          <path {...common} d="M3 4.5A1.5 1.5 0 0 1 4.5 3h7A1.5 1.5 0 0 1 13 4.5v5a1.5 1.5 0 0 1-1.5 1.5H7l-3 2.5V11h.5" />
          <path {...common} d="M6.6 6.1a1.4 1.4 0 1 1 2 1.3c-.4.2-.6.5-.6.9M8 9.4v.1" />
        </>
      )}
      {mode === 'smart' && (
        <>
          <path {...common} d="M7 2.5 8.2 6 11.5 7.2 8.2 8.4 7 12 5.8 8.4 2.5 7.2 5.8 6Z" />
          <path {...common} d="M12 2v2.5M10.8 3.2h2.4M12.5 10.5v2M11.5 11.5h2" />
        </>
      )}
      {mode === 'nobreak' && <path {...common} d="M9 1.8 3.5 9h4L6.8 14.2 12.5 7h-4Z" />}
      {mode === 'plan' && (
        <>
          <path {...common} d="M4 2.5h6l2.5 2.5v8.5H4Z" />
          <path {...common} d="M6 7h4.5M6 9.5h4.5M6 12h2.5" />
        </>
      )}
    </svg>
  );
}

/** 위쪽의 모드 메뉴. 버튼에 지금 모드를, 펼친 목록에 모드마다 한 줄 설명을 보여 준다 */
function ModeMenu({ mode, t }: { mode: ChatMode; t: (k: MessageKey) => string }) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (!box.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);
  return (
    <div className="mode-menu-wrap" ref={box}>
      <button
        className={`mode-button mode-${mode}`}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={`${t('chat.mode')}: ${t(MODE_LABELS[mode])}`}
        title={t(MODE_HINTS[mode])}
        onClick={() => setOpen((o) => !o)}
      >
        <ModeIcon mode={mode} />
        <span>{t(MODE_LABELS[mode])}</span>
        <span className="caret">▾</span>
      </button>
      {open && (
        <ul className="mode-menu" role="listbox" aria-label={t('chat.mode')} onKeyDown={clickOnEnter}>
          {CHAT_MODES.map((m) => (
            <li
              key={m}
              role="option" tabIndex={0}
              aria-selected={m === mode}
              className={`mode-${m}${m === mode ? ' active' : ''}`}
              onClick={() => {
                send({ type: 'chatMode', mode: m });
                setOpen(false);
              }}
            >
              <ModeIcon mode={m} />
              <span className="mode-text">
                <span className="mode-name">{t(MODE_LABELS[m])}</span>
                <span className="mode-desc">{t(MODE_HINTS[m])}</span>
              </span>
              <span className="check">{m === mode ? '✓' : ''}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

export function ChatApp() {
  const [state, setState] = useState<ChatState>();
  const [agents, setAgents] = useState<ChatAgentInfo[]>([]);
  const [locale, setLocale] = useState<Locale>('en');
  const [imageBase, setImageBase] = useState<string>();
  const [imageError, setImageError] = useState<MessageKey>();
  const [draft, setDraft] = useState(() => ((api.getState() as { draft?: string } | undefined)?.draft ?? ''));
  const [caret, setCaret] = useState(0);
  const [pick, setPick] = useState(0);
  const [menuFor, setMenuFor] = useState<ChatAgentId>();
  const [suggestHidden, setSuggestHidden] = useState(false);
  const picker = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const t = (k: MessageKey) => translate(locale, k);

  useEffect(() => {
    const onMsg = (e: MessageEvent<ChatToWebview>) => {
      if (e.data?.type === 'insert') {
        // 커서 위치에 참조를 넣는다. 앞 글자가 공백이 아니면 한 칸 띄운다.
        const text = e.data.text;
        const el = input.current;
        const selectionStart = el?.selectionStart;
        setDraft((d) => {
          const at = selectionStart ?? d.length;
          const pad = at > 0 && !/\s/.test(d[at - 1]!) ? ' ' : '';
          const next = `${d.slice(0, at)}${pad}${text}${d.slice(at)}`;
          const pos = at + pad.length + text.length;
          requestAnimationFrame(() => {
            el?.focus();
            el?.setSelectionRange(pos, pos);
            setCaret(pos);
          });
          return next;
        });
        return;
      }
      if (e.data?.type !== 'state') return;
      setState(e.data.state);
      setAgents(e.data.agents);
      setLocale(e.data.locale);
      setImageBase(e.data.imageBase);
    };
    window.addEventListener('message', onMsg);
    send({ type: 'ready' });
    return () => window.removeEventListener('message', onMsg);
  }, []);

  useEffect(() => {
    api.setState({ draft });
  }, [draft]);

  // 입력창 밖(메시지 목록 등)에 포커스가 있어도 Cmd+V로 스크린샷을 붙일 수 있게 한다. 입력창 안은 textarea의 onPaste가 처리한다.
  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      if (e.target === input.current || (e.target instanceof HTMLElement && e.target.closest('input, textarea, select'))) return;
      const files = imageFiles(e.clipboardData);
      if (files.length) {
        e.preventDefault();
        void sendImages(files, setImageError);
      } else if (!e.clipboardData?.getData('text/plain')) {
        e.preventDefault();
        send({ type: 'pasteClipboardImage' });
      }
      input.current?.focus();
    };
    document.addEventListener('paste', onPaste);
    return () => document.removeEventListener('paste', onPaste);
  }, []);

  // 모델 목록은 바깥을 누르거나 Esc로 닫는다.
  useEffect(() => {
    if (!menuFor) return;
    const onDown = (e: MouseEvent) => {
      const target = e.target;
      if (target instanceof Node && picker.current?.contains(target)) return;
      // 슬래시 목록에서 `/model`을 고르는 클릭은 메뉴를 여는 클릭이다.
      if (target instanceof Element && target.closest('.suggest')) return;
      setMenuFor(undefined);
    };
    const onEsc = (e: globalThis.KeyboardEvent) => {
      if (e.key === 'Escape') setMenuFor(undefined);
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onEsc);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onEsc);
    };
  }, [menuFor]);

  // 승인 버튼을 눌러 원래 자리로 돌려보낼 답
  const [returnTo, setReturnTo] = useState<string>();
  /** 지금 맨 아래에 띄운 승인 요청(새로 뜨면 그쪽으로 내려간다) */
  const pinnedSeen = useRef(new Set<string>());

  // 맨 아래를 보고 있을 때만 새 메시지를 따라 내려간다. 새 승인 요청이 뜨면 위를 보고 있어도 맨 아래로 내려간다.
  // 승인에 답한 답이 원래 자리로 돌아가면 그 위치로 스크롤한다.
  useLayoutEffect(() => {
    const el = list.current;
    if (!el) return;
    const pending = new Set((state?.messages ?? []).filter((m) => m.permission).map((m) => `${m.id}:${m.permission!.id}`));
    const fresh = [...pending].some((k) => !pinnedSeen.current.has(k));
    pinnedSeen.current = pending;
    const back = returnTo && state?.messages.find((m) => m.id === returnTo && !m.permission);
    if (back) {
      el.querySelector(`[data-msg="${CSS.escape(back.id)}"]`)?.scrollIntoView({ block: 'center' });
      stick.current = false;
      setReturnTo(undefined);
      return;
    }
    if (fresh || stick.current) {
      el.scrollTop = el.scrollHeight;
      if (fresh) stick.current = true;
    }
  }, [state, returnTo]);

  const selected = state?.selected ?? 'claude';
  const mode: ChatMode = state ? chatModeOf(state) : 'smart';
  const mentioned = useMemo(() => parseMentions(draft), [draft]);
  const draftImages = useMemo(() => chatImages(draft), [draft]);
  const targets = mentioned.length ? mentioned : [selected];
  const slashQ = suggestHidden ? undefined : slashQuery(draft, caret);
  const slashList = slashQ !== undefined ? slashSuggestions(slashQ) : [];
  const mention = slashQ === undefined && !suggestHidden ? mentionAt(draft, caret) : undefined;
  const suggestions = mention ? SUGGEST.filter((s) => s.word.startsWith(mention.query) || s.label.toLowerCase().startsWith(mention.query)) : [];
  const busy = state?.messages.some((m) => m.status === 'running' || m.status === 'queued') ?? false;

  const slashLabel = (s: SlashSuggestion) => {
    if (s.action === 'model-agent' && s.agent) return translate(locale, 'chat.slashModelFor', { agent: AGENT_NAMES[s.agent] });
    if (s.action === 'clear') return t('chat.slashClear');
    if (s.action === 'model') return t('chat.slashModel');
    if (s.action === 'readonly') return t('chat.slashReadonly');
    return t('chat.slashStop');
  };

  const focusAt = (pos: number) => {
    requestAnimationFrame(() => {
      input.current?.focus();
      input.current?.setSelectionRange(pos, pos);
      setCaret(pos);
    });
  };

  /** 슬래시 명령을 실행한다. `/model`은 입력을 남기고 에이전트 선택을 연다. */
  const runSlash = (item: SlashSuggestion) => {
    setSuggestHidden(false);
    setPick(0);
    if (item.insert) {
      const next = `${item.command} `;
      setDraft(next);
      focusAt(next.length);
      return;
    }
    setDraft('');
    setCaret(0);
    if (item.action === 'clear') {
      setMenuFor(undefined);
      send({ type: 'clear' });
    } else if (item.action === 'readonly') {
      setMenuFor(undefined);
      send({ type: 'allowEdits', on: !(state?.allowEdits ?? true) });
    } else if (item.action === 'stop') {
      setMenuFor(undefined);
      send({ type: 'stop' });
    } else if (item.action === 'model-agent' && item.agent) {
      if (selected !== item.agent) send({ type: 'select', agent: item.agent });
      setMenuFor(agents.find((a) => a.id === item.agent)?.installed ? item.agent : undefined);
    }
  };

  const complete = (word: string) => {
    if (!mention) return;
    const next = `${draft.slice(0, mention.start)}@${word} ${draft.slice(caret)}`;
    const pos = mention.start + word.length + 2;
    setDraft(next);
    setPick(0);
    requestAnimationFrame(() => {
      input.current?.focus();
      input.current?.setSelectionRange(pos, pos);
      setCaret(pos);
    });
  };

  const submit = () => {
    const exact = exactSlash(draft);
    if (exact) {
      runSlash(exact);
      return;
    }
    if (draft.trim().toLowerCase() === '/model') {
      runSlash({ command: '/model', action: 'model', insert: true });
      return;
    }
    if (!draft.trim()) return;
    send({ type: 'send', text: draft, agent: selected });
    setDraft('');
    setCaret(0);
    stick.current = true;
  };

  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    // 한글 IME는 조합을 끝내는 Enter를 keyCode 229로 보내고, 그때 isComposing이 이미 false인 경우가 있다.
    // 그 키를 자동완성·전송이 가져가면 @멘션이나 /명령이 글자 확정과 함께 실행된다.
    if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
    const open = slashList.length || suggestions.length;
    if (open) {
      const count = slashList.length || suggestions.length;
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        setPick((p) => (p + (e.key === 'ArrowDown' ? 1 : count - 1)) % count);
        return;
      }
      if (e.key === 'Enter' || e.key === 'Tab') {
        e.preventDefault();
        if (slashList.length) runSlash(slashList[Math.min(pick, slashList.length - 1)]!);
        else complete(suggestions[Math.min(pick, suggestions.length - 1)]!.word);
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        setSuggestHidden(true);
        return;
      }
    }
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      submit();
    }
  };

  const installed = (id: ChatAgentId) => agents.find((a) => a.id === id)?.installed ?? true;
  const runningOf = (id: ChatAgentId) => state?.messages.some((m) => m.from === id && m.status === 'running');

  return (
    <div className="chat">
      <header className="chat-header">
        <span className="title">{t('chat.title')}</span>
        <span className="presence">
          {AGENTS.map((id) => (
            <span key={id} className={`presence-item agent-${id}${runningOf(id) ? ' is-running' : ''}${installed(id) ? '' : ' is-missing'}`} title={installed(id) ? AGENT_NAMES[id] : t('chat.notInstalled')}>
              <AgentIcon agent={id} />
              {AGENT_NAMES[id]}
            </span>
          ))}
        </span>
        <span className="spacer" />
        {/* 모드: 파일 수정 허용과 승인 범위를 함께 정한다 */}
        <ModeMenu mode={mode} t={t} />
        <label className="toggle" title={t('chat.parallelHint')}>
          <input type="checkbox" checked={state?.parallel ?? true} onChange={(e) => send({ type: 'parallel', on: e.target.checked })} />
          {t('chat.parallel')}
        </label>
        <label className="toggle" title={t('chat.liveReviewHint')}>
          <input type="checkbox" checked={state?.liveReview ?? false} onChange={(e) => send({ type: 'liveReview', on: e.target.checked })} />
          {t('chat.liveReview')}
        </label>
        {state?.liveReview && (
          <select
            className="reviewer"
            aria-label={t('chat.reviewer')}
            title={t('chat.reviewerHint')}
            value={state.reviewer ?? 'codex'}
            onChange={(e) => send({ type: 'liveReview', on: true, reviewer: e.target.value as ChatAgentId })}
          >
            {AGENTS.filter(installed).map((id) => (
              <option key={id} value={id}>
                {AGENT_NAMES[id]}
              </option>
            ))}
          </select>
        )}
        {busy && (
          <button className="secondary" onClick={() => send({ type: 'stop' })}>
            {t('chat.stopAll')}
          </button>
        )}
        {/* 지금 대화는 그대로 두고 새 채팅 창을 연다. 지금 대화를 비우려면 /clear */}
        <button className="secondary" title={t('chat.newChatHint')} onClick={() => send({ type: 'newChat' })}>
          {t('chat.newChat')}
        </button>
      </header>

      <div
        className="messages"
        ref={list}
        onScroll={(e) => {
          const el = e.currentTarget;
          stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
        }}
      >
        {state && !state.messages.length && (
          <div className="empty">
            <div className="empty-title">{t('chat.emptyTitle')}</div>
            <p>{t('chat.emptyBody')}</p>
            {(['chat.example1', 'chat.example2', 'chat.example3'] as const).map((k) => (
              <button key={k} className="example" onClick={() => (setDraft(t(k)), input.current?.focus())}>
                <Highlighted text={t(k)} />
              </button>
            ))}
          </div>
        )}
        {/* 승인을 기다리는 답은 놓치지 않게 맨 아래에 모아 띄운다. 답하면 원래 자리로 돌아가고 그 위치로 스크롤한다. */}
        {orderForPermissions(state?.messages ?? []).map(({ m, pinned }) => (
          <div key={m.id} className={pinned ? 'msg-slot msg-pinned' : 'msg-slot'} data-msg={m.id}>
            {pinned && <div className="pinned-note">{t('chat.permissionPinned')}</div>}
            <Message m={m} t={t} locale={locale} agents={agents} imageBase={imageBase} onStop={(id) => send({ type: 'stop', id })} onAnswer={setReturnTo} />
          </div>
        ))}
      </div>

      <footer className="composer">
        {slashList.length > 0 && (
          <ul className="suggest" role="listbox" onMouseDown={(e) => e.stopPropagation()}>
            {slashList.map((s, i) => (
              <li
                key={s.command}
                role="option"
                aria-selected={i === pick}
                className={i === pick ? 'active' : undefined}
                onMouseDown={(e) => {
                  e.preventDefault();
                  runSlash(s);
                }}
              >
                <span className="cmd">{s.command}</span>
                <span className="muted">{slashLabel(s)}</span>
              </li>
            ))}
          </ul>
        )}
        {slashList.length === 0 && suggestions.length > 0 && (
          <ul className="suggest" role="listbox" onMouseDown={(e) => e.stopPropagation()}>
            {suggestions.map((s, i) => (
              <li
                key={s.word}
                role="option"
                aria-selected={i === pick}
                className={i === pick ? 'active' : undefined}
                onMouseDown={(e) => {
                  e.preventDefault();
                  complete(s.word);
                }}
              >
                <span className={`mention agent-${s.agent ?? 'all'}`}>@{s.word}</span>
                <span className="muted">{s.label}</span>
              </li>
            ))}
          </ul>
        )}
        <div className={`input-box${mode === 'plan' ? ' is-plan' : ''}`}>
          <textarea
            ref={input}
            rows={3}
            value={draft}
            placeholder={mode === 'plan' ? `${t('chat.planPlaceholder')} · ${t('chat.placeholder')}` : t('chat.placeholder')}
            onChange={(e) => {
              setDraft(e.target.value);
              setCaret(e.target.selectionStart);
              setPick(0);
              setSuggestHidden(false);
            }}
            onSelect={(e) => setCaret(e.currentTarget.selectionStart)}
            onKeyDown={onKey}
            onPaste={(e) => {
              // 이미지가 있으면 첨부로 처리한다. 글자는 평소처럼 붙여 넣는다.
              const files = imageFiles(e.clipboardData);
              if (!files.length) {
                // 클립보드 스크린샷은 웹뷰에 파일로 안 올 때가 있다. 글자도 없으면 확장이 OS 클립보드에서 직접 읽는다.
                if (!e.clipboardData.getData('text/plain')) {
                  e.preventDefault();
                  send({ type: 'pasteClipboardImage' });
                }
                return;
              }
              e.preventDefault();
              setImageError(undefined);
              void sendImages(files, setImageError);
            }}
            onDragOver={(e) => {
              if ([...e.dataTransfer.items].some((i) => i.kind === 'file')) e.preventDefault();
            }}
            onDrop={(e) => {
              const files = imageFiles(e.dataTransfer, true);
              if (!files.length) return;
              e.preventDefault();
              setImageError(undefined);
              void sendImages(files, setImageError);
            }}
          />
          {draftImages.length > 0 && (
            <div className="draft-images">
              {draftImages.map((img) => (
                <span key={img.path} className="draft-image">
                  {imageBase && <img src={`${imageBase}/${img.path}`} alt={img.alt} />}
                  <button
                    className="link remove"
                    title={t('chat.imageRemove')}
                    onClick={() => setDraft((d) => d.replace(`![${img.alt}](${img.path})`, ''))}
                  >
                    ×
                  </button>
                </span>
              ))}
            </div>
          )}
          {imageError && <div className="muted hint" role="alert">{t(imageError)}</div>}
          <div className="composer-bar">
            <span className="muted">{t('chat.sendTo')}</span>
            <div className="picker" role="radiogroup" aria-label={t('chat.sendTo')} ref={picker}>
              {AGENTS.map((id) => {
                const info = agents.find((a) => a.id === id);
                return (
                  <span key={id} className="pick-wrap">
                    {/* 왼쪽(이름)은 받을 AI만 고르고, 오른쪽(모델 ▾)은 모델 메뉴를 연다 */}
                    <span className={`pick agent-${id}${targets.includes(id) ? ' is-target' : ''}${selected === id ? ' is-selected' : ''}${installed(id) ? '' : ' is-disabled'}`}>
                      <button
                        role="radio"
                        aria-checked={selected === id}
                        disabled={!installed(id)}
                        className="pick-agent"
                        title={installed(id) ? AGENT_NAMES[id] : t('chat.notInstalled')}
                        onClick={() => {
                          if (selected !== id) send({ type: 'select', agent: id });
                          setMenuFor(undefined);
                        }}
                      >
                        <AgentIcon agent={id} />
                        {AGENT_NAMES[id]}
                      </button>
                      {installed(id) && (
                        <button
                          className="pick-model"
                          aria-haspopup="listbox"
                          aria-expanded={menuFor === id}
                          title={modelMissing(info) ? t('chat.modelMissing') : translate(locale, 'chat.modelHint', { agent: AGENT_NAMES[id] })}
                          onClick={() => {
                            // 에이전트 정보가 오기 전에는 목록을 열지 않는다(나중에 불쑥 열리지 않게).
                            if (info?.installed) setMenuFor((open) => (open === id ? undefined : id));
                          }}
                        >
                          {modelMissing(info) && <span className="model-missing" aria-label={t('chat.modelMissing')}>⚠</span>}
                          {modelLabel(info, t)}
                          <span className="caret">▾</span>
                        </button>
                      )}
                    </span>
                    {menuFor === id && info?.installed && (
                      <ModelMenu
                        info={info}
                        t={t}
                        hasSession={!!state?.sessions[id]}
                        busy={!!state?.messages.some((m) => m.from === id && (m.status === 'running' || m.status === 'queued'))}
                        busyHint={translate(locale, 'chat.openTerminalBusy', { agent: AGENT_NAMES[id] })}
                        onClose={() => setMenuFor(undefined)}
                      />
                    )}
                  </span>
                );
              })}
            </div>
            <button className="link attach" title={t('chat.attachHint')} onClick={() => send({ type: 'pickFiles' })}>
              📎 {t('chat.attach')}
            </button>
            {mentioned.length > 0 && <span className="muted hint">{t('chat.mentionHint')}</span>}
            {state && !state.allowEdits && <span className="badge">{t('chat.modePlan')}</span>}
            <span className="spacer" />
            <span className="muted hint">{t('chat.enterHint')}</span>
            <button className="send" disabled={!draft.trim()} onClick={submit}>
              {t('chat.send')}
            </button>
          </div>
        </div>
      </footer>
    </div>
  );
}
