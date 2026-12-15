import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import type { ElectronApplication, Page } from '@playwright/test';
import { encodePowerShellCommand } from '../../../core/src/handoff/terminal-launch.ts';
import { spawnSyncBounded } from './bounded-sync-spawn.test-helper.ts';
import { windowsPowerShellPath } from './windows-os-state.test-helper.ts';

const NATIVE_SHORTCUT_SOURCE = `
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.Runtime.InteropServices;

public sealed class NativeShortcutReceipt {
  public string targetHwnd { get; set; }
  public uint targetPid { get; set; }
  public int sessionId { get; set; }
  public int connectionState { get; set; }
  public string windowStation { get; set; }
  public string desktop { get; set; }
  public bool targetOnInputDesktop { get; set; }
  public bool foregroundAccepted { get; set; }
  public string foregroundBeforeInput { get; set; }
  public string foregroundAfterInput { get; set; }
  public uint injected { get; set; }
  public int inputSize { get; set; }
}

public static class NativeWindowsShortcut {
  [StructLayout(LayoutKind.Sequential)]
  struct KEYBDINPUT {
    public ushort wVk;
    public ushort wScan;
    public uint dwFlags;
    public uint time;
    public UIntPtr dwExtraInfo;
  }
  [StructLayout(LayoutKind.Sequential)]
  struct MOUSEINPUT {
    public int dx;
    public int dy;
    public uint mouseData;
    public uint dwFlags;
    public uint time;
    public UIntPtr dwExtraInfo;
  }
  [StructLayout(LayoutKind.Sequential)]
  struct HARDWAREINPUT {
    public uint uMsg;
    public ushort wParamL;
    public ushort wParamH;
  }
  [StructLayout(LayoutKind.Explicit)]
  struct INPUTUNION {
    [FieldOffset(0)] public KEYBDINPUT ki;
    [FieldOffset(0)] public MOUSEINPUT mi;
    [FieldOffset(0)] public HARDWAREINPUT hi;
  }
  [StructLayout(LayoutKind.Sequential)]
  struct INPUT {
    public uint type;
    public INPUTUNION data;
  }
  [DllImport("user32.dll", SetLastError = true)]
  static extern bool IsWindow(IntPtr window);
  [DllImport("user32.dll", SetLastError = true)]
  static extern bool IsWindowVisible(IntPtr window);
  [DllImport("user32.dll", SetLastError = true)]
  static extern uint GetWindowThreadProcessId(IntPtr window, out uint pid);
  [DllImport("user32.dll", SetLastError = true)]
  static extern bool SetForegroundWindow(IntPtr window);
  [DllImport("user32.dll")]
  static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")]
  static extern short GetAsyncKeyState(int key);
  [DllImport("user32.dll", SetLastError = true)]
  static extern uint SendInput(uint count, INPUT[] inputs, int size);
  [DllImport("user32.dll", SetLastError = true)]
  static extern IntPtr GetProcessWindowStation();
  [DllImport("user32.dll", SetLastError = true)]
  static extern IntPtr GetThreadDesktop(uint threadId);
  [DllImport("user32.dll", SetLastError = true)]
  static extern IntPtr OpenInputDesktop(uint flags, bool inherit, uint access);
  [DllImport("user32.dll", SetLastError = true)]
  static extern bool CloseDesktop(IntPtr desktop);
  [DllImport("user32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
  static extern bool GetUserObjectInformationW(IntPtr handle, int index, IntPtr data, uint bytes, out uint needed);
  [DllImport("kernel32.dll")]
  static extern uint GetCurrentThreadId();
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);
  [DllImport("wtsapi32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
  static extern bool WTSQuerySessionInformationW(IntPtr server, uint sessionId, int infoClass, out IntPtr data, out uint bytes);
  [DllImport("wtsapi32.dll")]
  static extern void WTSFreeMemory(IntPtr data);

  static string HandleText(IntPtr handle) {
    if (IntPtr.Size == 4) return unchecked((uint)handle.ToInt32()).ToString(System.Globalization.CultureInfo.InvariantCulture);
    return unchecked((ulong)handle.ToInt64()).ToString(System.Globalization.CultureInfo.InvariantCulture);
  }
  static void Require(bool condition, string message) {
    if (!condition) throw new InvalidOperationException(message);
  }
  static void RequireLiveOwner(IntPtr owner) {
    uint state = WaitForSingleObject(owner, 0);
    Require(state == 258, "Native shortcut owner is no longer live; wait=" + state);
  }
  static string ObjectName(IntPtr handle) {
    Require(handle != IntPtr.Zero, "Native shortcut received a null desktop/window-station handle.");
    uint needed;
    GetUserObjectInformationW(handle, 2, IntPtr.Zero, 0, out needed);
    Require(needed > 0, "Cannot size desktop/window-station name.");
    IntPtr data = Marshal.AllocHGlobal(checked((int)needed));
    try {
      if (!GetUserObjectInformationW(handle, 2, data, needed, out needed)) throw new Win32Exception();
      return Marshal.PtrToStringUni(data);
    } finally {
      Marshal.FreeHGlobal(data);
    }
  }
  static bool ReceivesInput(IntPtr desktop) {
    IntPtr data = Marshal.AllocHGlobal(4);
    try {
      uint needed;
      if (!GetUserObjectInformationW(desktop, 6, data, 4, out needed)) throw new Win32Exception();
      return Marshal.ReadInt32(data) != 0;
    } finally {
      Marshal.FreeHGlobal(data);
    }
  }
  static int ConnectionState(int sessionId) {
    IntPtr data;
    uint bytes;
    if (!WTSQuerySessionInformationW(IntPtr.Zero, checked((uint)sessionId), 8, out data, out bytes)) throw new Win32Exception();
    try {
      Require(bytes >= 4 && data != IntPtr.Zero, "WTS connection-state result is incomplete.");
      return Marshal.ReadInt32(data);
    } finally {
      WTSFreeMemory(data);
    }
  }
  static INPUT Key(ushort key, bool up) {
    INPUT input = new INPUT();
    input.type = 1;
    input.data.ki.wVk = key;
    input.data.ki.dwFlags = up ? 2u : 0u;
    return input;
  }
  static void RequireReleasedKeys() {
    int[] keys = new int[] { 0x10, 0x11, 0x12, 0x5B, 0x5C, 0x57, 0xA0, 0xA1, 0xA2, 0xA3, 0xA4, 0xA5 };
    foreach (int key in keys) {
      Require((GetAsyncKeyState(key) & 0x8000) == 0, "A modifier or W is already held: virtualKey=" + key);
    }
  }
  static void RequireOwnedWindow(IntPtr window, uint expectedPid) {
    Require(IsWindow(window) && IsWindowVisible(window), "The owned Electron window is unavailable or invisible.");
    uint actualPid;
    uint thread = GetWindowThreadProcessId(window, out actualPid);
    Require(thread != 0 && actualPid == expectedPid, "HWND ownership changed: expectedPid=" + expectedPid + " actualPid=" + actualPid);
  }
  public static NativeShortcutReceipt CtrlW(ulong handle, uint expectedPid, IntPtr owner) {
    RequireLiveOwner(owner);
    Require(Environment.UserInteractive, "Native shortcut requires an interactive Windows user venue.");
    int sessionId = Process.GetCurrentProcess().SessionId;
    Require(sessionId != 0, "Native shortcut refuses Windows Session0; an interactive user venue is required.");
    int targetSession;
    using (Process target = Process.GetProcessById(checked((int)expectedPid))) targetSession = target.SessionId;
    Require(targetSession == sessionId, "Native shortcut and Electron must share one Windows session.");
    int connection = ConnectionState(sessionId);
    Require(connection == 0, "Native shortcut requires WTSActive; actualState=" + connection);
    string station = ObjectName(GetProcessWindowStation());
    Require(String.Equals(station, "WinSta0", StringComparison.OrdinalIgnoreCase), "Native shortcut requires WinSta0; actual=" + station);
    IntPtr window = IntPtr.Size == 8 ? new IntPtr(unchecked((long)handle)) : new IntPtr(unchecked((int)handle));
    RequireOwnedWindow(window, expectedPid);
    uint actualPid;
    uint windowThread = GetWindowThreadProcessId(window, out actualPid);
    IntPtr targetDesktop = GetThreadDesktop(windowThread);
    IntPtr currentDesktop = GetThreadDesktop(GetCurrentThreadId());
    IntPtr inputDesktop = OpenInputDesktop(0, false, 1);
    if (inputDesktop == IntPtr.Zero) throw new Win32Exception();
    string desktop;
    try {
      desktop = ObjectName(inputDesktop);
      Require(ObjectName(currentDesktop) == desktop && ObjectName(targetDesktop) == desktop,
        "Native shortcut helper, Electron and input desktop must match.");
      Require(ReceivesInput(currentDesktop) && ReceivesInput(targetDesktop), "The owned Electron desktop is not receiving input.");
    } finally {
      if (!CloseDesktop(inputDesktop)) throw new Win32Exception();
    }
    RequireReleasedKeys();
    bool accepted = SetForegroundWindow(window);
    IntPtr foreground = GetForegroundWindow();
    Require(accepted && foreground == window, "Cannot foreground the owned HWND: accepted=" + accepted + " expected=" + HandleText(window) + " actual=" + HandleText(foreground));
    RequireLiveOwner(owner);
    RequireOwnedWindow(window, expectedPid);
    Require(ReceivesInput(targetDesktop) && ConnectionState(sessionId) == 0, "Interactive input venue changed before native shortcut delivery.");
    RequireReleasedKeys();
    Require(GetForegroundWindow() == window, "Foreground changed before native shortcut delivery.");
    INPUT[] inputs = new INPUT[] { Key(0x11, false), Key(0x57, false), Key(0x57, true), Key(0x11, true) };
    int size = Marshal.SizeOf(typeof(INPUT));
    uint inserted = SendInput(4, inputs, size);
    int sendError = Marshal.GetLastWin32Error();
    if (inserted != 4) {
      List<INPUT> releases = new List<INPUT>();
      if (inserted == 2) releases.Add(Key(0x57, true));
      if (inserted >= 1 && inserted <= 3) releases.Add(Key(0x11, true));
      uint released = releases.Count == 0 ? 0 : SendInput(checked((uint)releases.Count), releases.ToArray(), size);
      throw new InvalidOperationException("SendInput inserted " + inserted + "/4; win32=" + sendError + "; owned-key cleanup inserted " + released + "/" + releases.Count + ". UIPI or venue failure is not diagnosed by this return alone.");
    }
    IntPtr after = GetForegroundWindow();
    Require(after == window, "Foreground changed during native shortcut delivery: actual=" + HandleText(after));
    return new NativeShortcutReceipt {
      targetHwnd = HandleText(window), targetPid = expectedPid, sessionId = sessionId,
      connectionState = connection, windowStation = station, desktop = desktop,
      targetOnInputDesktop = true, foregroundAccepted = accepted,
      foregroundBeforeInput = HandleText(foreground), foregroundAfterInput = HandleText(after),
      injected = inserted, inputSize = size
    };
  }
}
`;

function windowsPowerShell(): string {
  const shell = windowsPowerShellPath();
  assert(existsSync(shell), 'Windows PowerShell5.1 is required for the native input helper.');
  return shell;
}

export function windowsInteractiveSession(): boolean {
  assert.equal(process.platform, 'win32', 'An interactive session probe requires Windows.');
  const result = spawnSyncBounded(
    windowsPowerShell(),
    [
      '-NoLogo',
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      '[Environment]::UserInteractive -and [Diagnostics.Process]::GetCurrentProcess().SessionId -ne 0',
    ],
    { timeoutMs: 10_000, windowsHide: true, env: { ...process.env } },
  );
  assert.equal(
    result.status,
    0,
    `The interactive session probe failed: signal=${result.signal}\n${result.stderr}`,
  );
  const answer = result.stdout.trim();
  assert(answer === 'True' || answer === 'False', `Unexpected probe answer: ${answer}`);
  return answer === 'True';
}

export async function sendNativeWindowsCtrlW(
  app: ElectronApplication,
  page: Page,
  options: { deadlineAt: number; workers: number },
): Promise<string> {
  assert.equal(process.platform, 'win32', 'Native Ctrl+W requires Windows.');
  assert.equal(
    options.workers,
    1,
    'Native input requires one desktop test worker in an isolated interactive venue.',
  );
  const target = await app.browserWindow(page);
  const owned = await target.evaluate((win: Electron.BrowserWindow) => {
    if (win.isDestroyed()) throw new Error('The owned BrowserWindow is destroyed.');
    const handle = win.getNativeWindowHandle();
    let hwnd: string;
    if (handle.length === 8) hwnd = handle.readBigUInt64LE().toString();
    else if (handle.length === 4) hwnd = BigInt(handle.readUInt32LE()).toString();
    else throw new Error(`Unsupported native HWND size: ${handle.length}`);
    return { hwnd, pid: process.pid };
  });
  assert.match(owned.hwnd, /^[1-9]\d*$/);
  assert(Number.isSafeInteger(owned.pid) && owned.pid > 0);
  const shell = windowsPowerShell();
  const source = Buffer.from(NATIVE_SHORTCUT_SOURCE, 'utf8').toString('base64');
  const script = `$ErrorActionPreference='Stop'; $owner=[Diagnostics.Process]::GetProcessById(${process.pid}); try { $ownerHandle=$owner.Handle; $source=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadToEnd())); Add-Type -TypeDefinition $source -Language CSharp; [NativeWindowsShortcut]::CtrlW([UInt64]::Parse('${owned.hwnd}'), [UInt32]${owned.pid}, $ownerHandle) | ConvertTo-Json -Compress } finally { $owner.Dispose() }`;
  const timeoutMs = Math.min(10_000, Math.floor(options.deadlineAt - performance.now()));
  assert(timeoutMs > 0, 'The test deadline elapsed before native shortcut delivery.');
  const result = spawnSyncBounded(
    shell,
    [
      '-NoLogo',
      '-NoProfile',
      '-NonInteractive',
      '-EncodedCommand',
      encodePowerShellCommand(script),
    ],
    { timeoutMs, windowsHide: true, env: { ...process.env }, input: source },
  );
  assert.equal(
    result.status,
    0,
    `Native Ctrl+W failed: signal=${result.signal}\n${result.stderr}\n${result.stdout}`,
  );
  assert.equal(result.signal, null);
  const receipt: unknown = JSON.parse(result.stdout);
  assert(typeof receipt === 'object' && receipt !== null);
  assert('targetHwnd' in receipt && receipt.targetHwnd === owned.hwnd);
  assert('targetPid' in receipt && receipt.targetPid === owned.pid);
  assert('sessionId' in receipt && typeof receipt.sessionId === 'number' && receipt.sessionId > 0);
  assert('connectionState' in receipt && receipt.connectionState === 0);
  assert('windowStation' in receipt && receipt.windowStation === 'WinSta0');
  assert('desktop' in receipt && typeof receipt.desktop === 'string' && receipt.desktop.length > 0);
  assert('targetOnInputDesktop' in receipt && receipt.targetOnInputDesktop === true);
  assert('foregroundAccepted' in receipt && receipt.foregroundAccepted === true);
  assert('foregroundBeforeInput' in receipt && receipt.foregroundBeforeInput === owned.hwnd);
  assert('foregroundAfterInput' in receipt && receipt.foregroundAfterInput === owned.hwnd);
  assert('injected' in receipt && receipt.injected === 4);
  assert('inputSize' in receipt && (receipt.inputSize === 28 || receipt.inputSize === 40));
  return result.stdout;
}
