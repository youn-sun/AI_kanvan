import { createInterface } from 'node:readline';

const send = (message) => process.stdout.write(JSON.stringify(message) + '\n');
const threadId = 'codex-thread';
const turnId = 'codex-turn';
let approvalId = 0;
let job;

function complete(text, executed) {
  if (executed) send({ method: 'item/completed', params: { threadId, turnId, item: { type: 'fileChange', status: 'completed', changes: [{ path: 'src/a.ts' }] } } });
  send({ method: 'item/completed', params: { threadId, turnId, item: { type: 'agentMessage', text } } });
  send({ method: 'thread/tokenUsage/updated', params: { threadId, turnId, tokenUsage: { total: { totalTokens: 12 } } } });
  send({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed' } } });
}

createInterface({ input: process.stdin }).on('line', (line) => {
  const { method, params, id, result } = JSON.parse(line);
  if (method === 'initialize') {
    send({ id, result: { userAgent: 'fake-codex' } });
  } else if (method === 'thread/start' || method === 'thread/resume') {
    if (params.approvalPolicy !== 'on-request' || params.approvalsReviewer !== 'user' || params.sandbox !== 'workspace-write') {
      send({ id, error: { code: -32602, message: 'expected user approvals and workspace sandbox' } });
      return;
    }
    if (method === 'thread/resume' && params.threadId !== threadId) {
      send({ id, error: { code: -32602, message: 'wrong thread' } });
      return;
    }
    send({ id, result: { thread: { id: threadId } } });
  } else if (method === 'turn/start') {
    job = JSON.parse(params.input[0].text);
    const cwd = job.cwd ?? process.cwd();
    send({ id, result: { turn: { id: turnId, status: 'inProgress' } } });
    send({ method: 'turn/started', params: { threadId, turn: { id: turnId } } });
    if (job.fileChange) {
      send({
        id: `approval-${++approvalId}`,
        method: 'item/fileChange/requestApproval',
        params: { threadId: job.threadId ?? threadId, turnId, changes: [{ path: job.fileChange }] },
      });
      return;
    }
    send({
      id: `approval-${++approvalId}`,
      method: 'item/commandExecution/requestApproval',
      params: { threadId: job.threadId ?? threadId, turnId, itemId: 'command', command: job.command, cwd, networkApprovalContext: job.network, additionalPermissions: job.additionalPermissions },
    });
  } else if (method === 'turn/interrupt') {
    send({ id, result: {} });
    send({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'interrupted' } } });
  } else if (id === `approval-${approvalId}`) {
    const decision = result?.decision ?? 'error';
    if (decision !== 'cancel') complete(decision === 'accept' ? 'ran command' : 'declined command', decision === 'accept');
    else complete('cancelled approval', false);
  }
});
