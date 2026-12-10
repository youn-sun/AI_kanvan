import { describe, expect, it } from 'vitest';
import { resumeCommand } from '../../src/runner/openSession';

describe('resumeCommand', () => {
  it('quotes for POSIX shells on macOS and Linux', () => {
    expect(resumeCommand('/usr/local/bin/claude', ['--resume', 'abc'], 'darwin')).toBe('/usr/local/bin/claude --resume abc');
    expect(resumeCommand("/Users/O'Neil/bin/claude", ['--resume', 'abc'], 'linux')).toBe("'/Users/O'\\''Neil/bin/claude' --resume abc");
  });

  it('uses the PowerShell call operator on Windows', () => {
    expect(resumeCommand('C:\\Program Files\\Claude\\claude.exe', ['--resume', 'abc'], 'win32')).toBe("& 'C:\\Program Files\\Claude\\claude.exe' '--resume' 'abc'");
    expect(resumeCommand("C:\\O'Neil\\codex.cmd", ['resume', 'x'], 'win32')).toBe("& 'C:\\O''Neil\\codex.cmd' 'resume' 'x'");
  });
});
