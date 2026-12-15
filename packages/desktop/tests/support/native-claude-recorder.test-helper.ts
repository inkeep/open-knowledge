import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { encodePowerShellCommand, psQuoteArg } from '../../../core/src/handoff/terminal-launch.ts';
import { spawnSyncBounded } from './bounded-sync-spawn.test-helper.ts';
import { windowsPowerShellPath } from './windows-os-state.test-helper.ts';

const RECORDER_SOURCE = String.raw`
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading.Tasks;

public static class NativeClaudeRecorder {
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern IntPtr GetStdHandle(int number);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool GetConsoleMode(IntPtr handle, out uint mode);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool SetConsoleMode(IntPtr handle, uint mode);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern bool ReadConsole(IntPtr handle, [Out] char[] buffer, uint length, out uint read, IntPtr control);
  static readonly UTF8Encoding Utf8 = new UTF8Encoding(false, true);
  static void Output(string text) {
    byte[] bytes = Utf8.GetBytes(text);
    Stream output = Console.OpenStandardOutput();
    output.Write(bytes, 0, bytes.Length);
    output.Flush();
  }
  static bool Submitted(List<byte> bytes) {
    byte[] tail = new byte[] { 27, 91, 50, 48, 49, 126, 13 };
    if (bytes.Count < tail.Length) return false;
    for (int index = 0; index < tail.Length; index++) {
      if (bytes[bytes.Count - tail.Length + index] != tail[index]) return false;
    }
    return true;
  }
  static byte[] CaptureInput() {
    IntPtr inputHandle = GetStdHandle(-10);
    IntPtr outputHandle = GetStdHandle(-11);
    uint inputMode, outputMode;
    bool consoleInput = GetConsoleMode(inputHandle, out inputMode);
    bool consoleOutput = GetConsoleMode(outputHandle, out outputMode);
    Encoding inputEncoding = consoleInput ? Console.InputEncoding : null;
    List<byte> bytes = new List<byte>();
    try {
      if (consoleInput) {
        Console.InputEncoding = Utf8;
        if (!SetConsoleMode(inputHandle, (inputMode & ~7u) | 0x200u)) {
          throw new IOException("Cannot set native recorder console input mode.");
        }
      }
      if (consoleOutput && !SetConsoleMode(outputHandle, outputMode | 4u)) {
        throw new IOException("Cannot set native recorder console output mode.");
      }
      Output("\x1b[?2004h");
      Stream input = Console.OpenStandardInput();
      Stopwatch elapsed = Stopwatch.StartNew();
      byte[] one = new byte[4096];
      char[] characters = new char[256];
      StringBuilder text = new StringBuilder();
      while (elapsed.ElapsedMilliseconds < 30000) {
        Task<int> reading = consoleInput ? Task.Run(() => {
          uint count;
          if (!ReadConsole(inputHandle, characters, (uint)characters.Length, out count, IntPtr.Zero)) {
            throw new IOException("Cannot read native recorder console input.");
          }
          return (int)count;
        }) : input.ReadAsync(one, 0, one.Length);
        int remaining = Math.Max(1, 30000 - (int)elapsed.ElapsedMilliseconds);
        if (!reading.Wait(remaining)) throw new TimeoutException("Native recorder received no complete startup prompt within 30000ms.");
        if (reading.Result == 0) {
          if (bytes.Count == 0 && text.Length == 0) return null;
          throw new EndOfStreamException("Native recorder startup prompt ended before its bracketed-paste submit.");
        }
        if (consoleInput) {
          text.Append(characters, 0, reading.Result);
          if (text.ToString().EndsWith("\x1b[201~\r", StringComparison.Ordinal)) return Utf8.GetBytes(text.ToString());
        } else {
          for (int index = 0; index < reading.Result; index++) bytes.Add(one[index]);
          if (Submitted(bytes)) return bytes.ToArray();
        }
      }
      throw new TimeoutException("Native recorder startup prompt exceeded 30000ms.");
    } finally {
      if (consoleInput) Console.InputEncoding = inputEncoding;
      if (consoleInput && !SetConsoleMode(inputHandle, inputMode)) {
        throw new IOException("Cannot restore native recorder console input mode.");
      }
      if (consoleOutput && !SetConsoleMode(outputHandle, outputMode)) {
        throw new IOException("Cannot restore native recorder console output mode.");
      }
    }
  }
  public static int Main(string[] args) {
    try {
      if (args.Length == 1 && args[0] == "--version") {
        Output("claude 0.0.0-fake\n");
        return 0;
      }
      string executable = Process.GetCurrentProcess().MainModule.FileName;
      string directory = Path.GetDirectoryName(executable);
      List<string> recorded = new List<string>();
      recorded.Add(executable);
      recorded.AddRange(args);
      File.WriteAllText(Path.Combine(directory, "claude-argv.txt"), String.Join("\n", recorded.ToArray()) + "\n", Utf8);
      Output("FAKE_CLAUDE_ARGV_CAPTURED\n");
      byte[] input = CaptureInput();
      if (input != null) {
        File.WriteAllBytes(Path.Combine(directory, "claude-stdin.bin"), input);
        Output("FAKE_CLAUDE_INPUT_CAPTURED\n");
      }
      return 0;
    } catch (Exception error) {
      Console.Error.WriteLine(error.ToString());
      return 91;
    }
  }
}
`;

export function nativeRecorderPowerShell(): string {
  const shell = windowsPowerShellPath();
  if (!existsSync(shell))
    throw new Error('Windows PowerShell5.1 is required to compile the native argv recorder.');
  return shell;
}

export function windowsInjectionExpression(marker: string): string {
  return `$([IO.File]::WriteAllText(${psQuoteArg(marker)}, 'INJECTED'))`;
}

export function nativeWindowsPrompt(marker: string): string {
  return `Summarize what's here; do not run ${windowsInjectionExpression(marker)} or \`id\`; keep 雪🙂 literal`;
}

export function writeNativeClaudeRecorder(directory: string): string {
  if (process.platform !== 'win32') throw new Error('The native Claude recorder requires Windows.');
  mkdirSync(directory, { recursive: true });
  const executable = join(directory, 'claude.exe');
  const source = Buffer.from(RECORDER_SOURCE, 'utf8').toString('base64');
  const script = `$ErrorActionPreference='Stop'; $source=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${source}')); Add-Type -TypeDefinition $source -Language CSharp -OutputAssembly ${psQuoteArg(executable)} -OutputType ConsoleApplication`;
  const result = spawnSyncBounded(
    nativeRecorderPowerShell(),
    [
      '-NoLogo',
      '-NoProfile',
      '-NonInteractive',
      '-EncodedCommand',
      encodePowerShellCommand(script),
    ],
    { timeoutMs: 60_000, windowsHide: true },
  );
  if (result.status !== 0) {
    throw new Error(
      `Native argv recorder compilation failed: status=${result.status} signal=${result.signal} stderr=${result.stderr}`,
    );
  }
  const version = spawnSyncBounded(executable, ['--version'], {
    timeoutMs: 10_000,
    windowsHide: true,
  });
  if (version.status !== 0 || version.stdout !== 'claude 0.0.0-fake\n') {
    throw new Error(
      `Native argv recorder did not start: status=${version.status} signal=${version.signal} stdout=${version.stdout} stderr=${version.stderr}`,
    );
  }
  return executable;
}
