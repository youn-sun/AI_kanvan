// 테스트용 가짜 ACP 에이전트. 줄 단위 JSON-RPC로 initialize·session/new·session/load·session/set_mode·session/prompt를 흉내 낸다.
// 프롬프트에 "edit"가 있으면 권한을 묻고, 허용되면 파일을 고친 것으로 알린다. "slow"면 session/cancel이 올 때까지 기다린다.
import * as readline from 'node:readline';

const send = (msg) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...msg })}\n`);
const update = (sessionId, u) => send({ method: 'session/update', params: { sessionId, update: u } });
const sessions = new Set();
const waiting = new Map(); // 우리가 보낸 요청 ID → resolve
const cancels = new Map(); // sessionId → resolve
let nextId = 1000;
let authed = false;
const DEFAULT_MODEL = 'grok-4.7[context=256k,fast=true]';
const OPUS = 'claude-opus-5-5[context=300k,effort=medium]';
// 실제 Cursor CLI처럼 모델은 프로세스 전체에 하나다(한 세션에서 바꾸면 다른 세션도 바뀐다).
let currentModel = DEFAULT_MODEL;
let authCalls = 0;
const ask = (method, params) =>
  new Promise((resolve) => {
    const id = nextId++;
    waiting.set(id, resolve);
    send({ id, method, params });
  });

process.stderr.write(`fake-acp started ${process.pid}\n`);
// FAKE_ACP_IGNORE_TERM: SIGTERM을 무시하는 서버
if (process.env.FAKE_ACP_IGNORE_TERM) process.on('SIGTERM', () => undefined);
console.log('not json: a log line the client must ignore');

readline.createInterface({ input: process.stdin }).on('line', async (line) => {
  const msg = JSON.parse(line);
  if (msg.id !== undefined && !msg.method) {
    waiting.get(msg.id)?.(msg.result);
    waiting.delete(msg.id);
    return;
  }
  const { id, method, params } = msg;
  switch (method) {
    case 'initialize':
      // FAKE_ACP_INIT_DELAY: 초기화 응답을 늦춘다(초기화 중 창 닫기 재현).
      if (process.env.FAKE_ACP_INIT_DELAY) await new Promise((r) => setTimeout(r, Number(process.env.FAKE_ACP_INIT_DELAY)));
      return send({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true }, authMethods: [{ id: 'cursor_login', name: 'Cursor login' }] } });
    case 'authenticate':
      // FAKE_ACP_AUTH=deny면 로그인돼 있지 않은 CLI를 흉내 낸다.
      if (process.env.FAKE_ACP_AUTH === 'deny') return send({ id, error: { code: -32000, message: 'Authentication required' } });
      authCalls += 1;
      // FAKE_ACP_AUTH=hang-once: 첫 인증에는 응답하지 않는다(두 번째부터는 정상)
      if (process.env.FAKE_ACP_AUTH === 'hang-once') {
        if (authCalls === 1) return;
      } else if (authCalls > 1) {
        // 인증이 겹쳐 오면 실패하는 서버(두 번째 인증 거절)
        return send({ id, error: { code: -32603, message: 'already authenticating' } });
      }
      await new Promise((r) => setTimeout(r, 100));
      authed = params.methodId === 'cursor_login';
      return send({ id, result: {} });
    case 'session/new': {
      // FAKE_ACP_HANG_NEW: 세션 만들기에 응답하지 않는 서버
      if (process.env.FAKE_ACP_HANG_NEW) return;
      if (process.env.FAKE_ACP_AUTH && !authed) return send({ id, error: { code: -32000, message: 'Authentication required' } });
      const sessionId = `s-${sessions.size + 1}-${process.pid}`;
      sessions.add(sessionId);
      return send({
        id,
        result: {
          sessionId,
          modes: { currentModeId: 'agent', availableModes: [{ id: 'agent' }, { id: 'ask' }] },
          models: { currentModelId: currentModel, availableModels: [{ modelId: DEFAULT_MODEL, name: 'grok-4.7' }, { modelId: OPUS, name: 'claude-opus-5-5' }] },
        },
      });
    }
    case 'session/set_model': {
      // FAKE_ACP_REJECT_MODEL: 이 글자가 들어간 모델로는 바꾸지 않는다
      if (process.env.FAKE_ACP_REJECT_MODEL && params.modelId.includes(process.env.FAKE_ACP_REJECT_MODEL)) {
        return send({ id, error: { code: -32602, message: `model not allowed: ${params.modelId}` } });
      }
      // FAKE_ACP_SET_MODEL_DELAY: 모델 변경을 늦게 적용하고 답한다
      if (process.env.FAKE_ACP_SET_MODEL_DELAY) await new Promise((r) => setTimeout(r, Number(process.env.FAKE_ACP_SET_MODEL_DELAY)));
      currentModel = params.modelId;
      return send({ id, result: {} });
    }
    case 'session/load':
      if (!sessions.has(params.sessionId) && !params.sessionId.startsWith('known-')) return send({ id, error: { code: -32002, message: 'session not found' } });
      sessions.add(params.sessionId);
      update(params.sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'replayed history' } });
      return send({
        id,
        result: {
          modes: { currentModeId: 'agent', availableModes: [{ id: 'agent' }, { id: 'ask' }] },
          models: { currentModelId: currentModel, availableModels: [{ modelId: DEFAULT_MODEL, name: 'grok-4.7' }, { modelId: OPUS, name: 'claude-opus-5-5' }] },
        },
      });
    case 'session/set_mode':
      update(params.sessionId, { sessionUpdate: 'current_mode_update', currentModeId: params.modeId });
      return send({ id, result: {} });
    case 'session/cancel':
      // FAKE_ACP_IGNORE_CANCEL: 취소에 응답하지 않는 서버
      if (!process.env.FAKE_ACP_IGNORE_CANCEL) cancels.get(params.sessionId)?.();
      return;
    case 'session/prompt': {
      const s = params.sessionId;
      const text = params.prompt.map((p) => p.text).join('');
      update(s, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `pid ${process.pid}. ` } });
      update(s, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Looking.' } });
      // 요청을 받은 직후 죽는 서버(이미 일부를 했을 수 있음)
      if (text.includes('crash')) process.exit(3);
      // 취소를 받고도 권한을 묻고, 성공으로 늦게 끝내는 서버
      if (text.includes('late')) {
        await new Promise((resolve) => cancels.set(s, resolve));
        await ask('session/request_permission', { sessionId: s, toolCall: { toolCallId: 't9', title: 'Run rm' }, options: [{ optionId: 'yes', name: 'Allow', kind: 'allow_once' }] });
        update(s, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Finished anyway.' } });
        return send({ id, result: { stopReason: 'end_turn' } });
      }
      if (text.includes('slow')) {
        await new Promise((resolve) => cancels.set(s, resolve));
        return send({ id, result: { stopReason: 'cancelled' } });
      }
      if (text.includes('edit')) {
        update(s, { sessionUpdate: 'tool_call', toolCallId: 't1', title: 'Edit src/a.ts', kind: 'edit', status: 'pending' });
        const answer = await ask('session/request_permission', {
          sessionId: s,
          toolCall: { toolCallId: 't1' },
          options: [
            { optionId: 'yes', name: 'Allow', kind: 'allow_once' },
            { optionId: 'no', name: 'Reject', kind: 'reject_once' },
          ],
        });
        const allowed = answer?.outcome?.optionId === 'yes';
        update(s, {
          sessionUpdate: 'tool_call_update',
          toolCallId: 't1',
          status: allowed ? 'completed' : 'failed',
          content: allowed ? [{ type: 'diff', path: `${process.cwd()}/src/a.ts`, oldText: 'a', newText: 'b' }] : [],
        });
        update(s, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: allowed ? 'Edited.' : 'Rejected.' } });
      } else {
        // "wait"면 잠시 일한다. 끝날 때의 모델을 적으므로, 도중에 다른 세션이 모델을 바꾸면 드러난다.
        if (text.includes('wait')) await new Promise((r) => setTimeout(r, 300));
        update(s, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: ` Done. [model ${currentModel}]` } });
      }
      return send({ id, result: { stopReason: 'end_turn' } });
    }
    default:
      if (id !== undefined) send({ id, error: { code: -32601, message: `no ${method}` } });
  }
});
