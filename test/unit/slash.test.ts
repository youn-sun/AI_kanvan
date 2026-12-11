import { describe, expect, it } from 'vitest';
import { exactSlash, slashQuery, slashSuggestions } from '../../src/webview/chat/slash';

describe('slash commands', () => {
  it('reads a leading slash and ignores one inside a message', () => {
    expect(slashQuery('/cl', 3)).toBe('cl');
    expect(slashQuery('/model c', 8)).toBe('model c');
    expect(slashQuery('hello /clear', 12)).toBeUndefined();
    expect(slashQuery('/clear more', 6)).toBeUndefined();
    expect(slashQuery('/clear', 0)).toBeUndefined();
  });

  it('filters commands and lists agents after /model', () => {
    expect(slashSuggestions('').map((s) => s.command)).toEqual(['/clear', '/model', '/readonly', '/stop']);
    expect(slashSuggestions('c').map((s) => s.command)).toEqual(['/clear']);
    expect(slashSuggestions('model').map((s) => s.command)).toEqual(['/model', '/model claude', '/model codex', '/model cursor']);
    expect(slashSuggestions('model cu').map((s) => s.command)).toEqual(['/model cursor']);
    expect(slashSuggestions('nope')).toEqual([]);
  });

  it('runs only a finished command', () => {
    expect(exactSlash('/clear')?.action).toBe('clear');
    expect(exactSlash('  /READONLY ')?.action).toBe('readonly');
    expect(exactSlash('/stop')?.action).toBe('stop');
    expect(exactSlash('/model claude')).toMatchObject({ action: 'model-agent', agent: 'claude' });
    expect(exactSlash('/model')).toBeUndefined();
    expect(exactSlash('/nope')).toBeUndefined();
    expect(exactSlash('please /clear')).toBeUndefined();
  });
});
