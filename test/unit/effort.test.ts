import { describe, expect, it } from 'vitest';
import { claudeAdapter } from '../../src/adapters/claude';
import { codexAdapter } from '../../src/adapters/codex';
import { withEffort } from '../../src/orchestra/acp';
import { parseCodexModels } from '../../src/orchestra/models';
import { isUnsupportedModelError, modelMissing } from '../../src/shared/chat';
import { effortLevels } from '../../src/shared/chat';

const base = { prompt: 'p', cwd: '/repo', readOnly: false, addDirs: [] as string[] };

describe('effort', () => {
  it('passes a known effort to Claude and Codex, and ignores anything else', () => {
    expect(claudeAdapter.buildLaunch({ ...base, options: { effort: 'high' } }).args.join(' ')).toContain('--effort high');
    expect(claudeAdapter.buildLaunch({ ...base, options: { effort: 'turbo; rm -rf' } }).args.join(' ')).not.toContain('--effort');
    expect(codexAdapter.buildLaunch({ ...base, options: { effort: 'xhigh' } }).args).toEqual(expect.arrayContaining(['-c', 'model_reasoning_effort="xhigh"']));
    expect(codexAdapter.buildLaunch({ ...base, resumeSessionId: 'S', options: { effort: 'low' } }).args).toEqual(expect.arrayContaining(['-c', 'model_reasoning_effort="low"']));
    expect(codexAdapter.buildLaunch({ ...base, options: { effort: 'x"; evil' } }).args.join(' ')).not.toContain('model_reasoning_effort');
  });

  it('rewrites the effort parameter of Cursor ACP model names only', () => {
    expect(withEffort('grok-4.7[context=256k,reasoning_effort=high,fast=true]', 'low')).toBe('grok-4.7[context=256k,reasoning_effort=low,fast=true]');
    expect(withEffort('claude-opus-5-5[context=300k,effort=medium,fast=false]', 'high')).toBe('claude-opus-5-5[context=300k,effort=high,fast=false]');
    expect(withEffort('composer-2.5[fast=true]', 'high')).toBe('composer-2.5[fast=true]');
    expect(withEffort('plain-model', 'high')).toBe('plain-model');
  });

  it('offers levels per agent, using Codex model lists when present', () => {
    expect(effortLevels('claude', undefined)).toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
    expect(effortLevels('cursor', undefined)).toEqual(['low', 'medium', 'high']);
    const [codex] = parseCodexModels(JSON.stringify({ models: [{ slug: 'gpt-6-luna', display_name: 'GPT-6-Luna', supported_reasoning_levels: [{ effort: 'low' }, { effort: 'medium' }, 'weird'] }] }));
    expect(codex).toMatchObject({ family: 'Luna', version: '6', efforts: ['low', 'medium'] });
    expect(effortLevels('codex', codex)).toEqual(['low', 'medium']);
  });
});

describe('stale Codex model', () => {
  const models = [{ id: 'gpt-6-luna', label: 'Luna 6' }];
  it('flags a Codex model the account no longer offers', () => {
    expect(modelMissing({ id: 'codex', model: 'gpt-6.2-sol', models })).toBe(true);
    expect(modelMissing({ id: 'codex', model: 'gpt-6-luna', models })).toBe(false);
    expect(modelMissing({ id: 'codex', model: undefined, models })).toBe(false);
    expect(modelMissing({ id: 'codex', model: 'x', models: [] })).toBe(false);
    expect(modelMissing({ id: 'claude', model: 'opus', models })).toBe(false);
  });
  it('recognises the unsupported-model error', () => {
    expect(isUnsupportedModelError("The 'gpt-6.2-sol' model is not supported when using Codex with a ChatGPT account.")).toBe(true);
    expect(isUnsupportedModelError('network error')).toBe(false);
  });
});
