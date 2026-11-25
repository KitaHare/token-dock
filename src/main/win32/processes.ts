// 找运行中的 Antigravity 语言服务，以及它们在本机监听的端口（沿用旧 QuotaWidget 审查后修好的双重校验：
// 进程命令行里有 --app_data_dir antigravity，且 hub 文件里的端口确实是这个进程在监听）。
// 命令行里有本机令牌，只在内存里用来判断，不保存、不写日志。
import type { AntigravityServer } from '../../core/providers/antigravity';
import { win32 } from './ffi';

const TH32CS_SNAPPROCESS = 0x2;
const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
const ProcessCommandLineInformation = 60;
const AF_INET = 2;
const TCP_TABLE_OWNER_PID_LISTENER = 3;
const ERROR_INSUFFICIENT_BUFFER = 122;
const INVALID_HANDLE = -1;

const ANTIGRAVITY_DIR = /--app_data_dir(?:=|\s+)"?antigravity"?(\s|$)/;

/** 同一类语言服务也被别的编辑器用，要看它是不是 Antigravity 的。 */
export function isAntigravityCommandLine(commandLine: string): boolean {
  return ANTIGRAVITY_DIR.test(commandLine);
}

function languageServerPids(): number[] {
  const w = win32();
  const snap = Number(w.CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0));
  if (snap === INVALID_HANDLE || snap === 0) return [];
  const pids: number[] = [];
  try {
    const entry: Record<string, unknown> = { dwSize: w.sizeof(w.PROCESSENTRY32W) };
    let ok = w.Process32FirstW(snap, entry);
    while (ok) {
      const exe = String(entry.szExeFile ?? '').toLowerCase();
      if (exe.startsWith('language_server')) pids.push(Number(entry.th32ProcessID));
      entry.dwSize = w.sizeof(w.PROCESSENTRY32W);
      ok = w.Process32NextW(snap, entry);
    }
  } finally {
    w.CloseHandle(snap);
  }
  return pids;
}

function commandLineOf(pid: number): string | null {
  const w = win32();
  const h = Number(w.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid));
  if (!h) return null;
  try {
    const needed = [0];
    w.NtQueryInformationProcess(h, ProcessCommandLineInformation, null, 0, needed);
    const n = needed[0] ?? 0;
    if (n < 16 || n > 1024 * 1024) return null;
    const buf = Buffer.alloc(n);
    try {
      if (w.NtQueryInformationProcess(h, ProcessCommandLineInformation, buf, n, needed) !== 0) return null;
      // 开头是 UNICODE_STRING（Length、MaximumLength、对齐、Buffer 指针，共 16 字节），字符串紧跟在后面
      const length = buf.readUInt16LE(0);
      if (16 + length > n) return null;
      return buf.toString('utf16le', 16, 16 + length);
    } finally {
      buf.fill(0);
    }
  } finally {
    w.CloseHandle(h);
  }
}

/** pid → 在 127.0.0.1 或 0.0.0.0 上监听的端口。 */
export function listeningPorts(): Map<number, number[]> {
  const w = win32();
  const result = new Map<number, number[]>();
  const size = [0];
  w.GetExtendedTcpTable(null, size, false, AF_INET, TCP_TABLE_OWNER_PID_LISTENER, 0);
  for (let attempt = 0; attempt < 3; attempt++) {
    const n = (size[0] ?? 0) + 4096;
    const buf = Buffer.alloc(n);
    size[0] = n;
    const rc = w.GetExtendedTcpTable(buf, size, false, AF_INET, TCP_TABLE_OWNER_PID_LISTENER, 0);
    if (rc === ERROR_INSUFFICIENT_BUFFER) continue; // 表在两次调用之间变大了
    if (rc !== 0) return result;
    const count = buf.readUInt32LE(0);
    for (let i = 0; i < count; i++) {
      const row = 4 + i * 24; // MIB_TCPROW_OWNER_PID：6 个 DWORD
      if (row + 24 > n) break;
      const addr = buf.readUInt32BE(row + 4);
      if (addr !== 0x7f000001 && addr !== 0) continue;
      const port = buf.readUInt16BE(row + 8); // 网络字节序存在 DWORD 的前两个字节
      const pid = buf.readUInt32LE(row + 20);
      const list = result.get(pid) ?? [];
      list.push(port);
      result.set(pid, list);
    }
    return result;
  }
  return result;
}

/** 给数据核心的 GeminiDeps.listServers。 */
export async function listAntigravityServers(): Promise<AntigravityServer[]> {
  const pids = languageServerPids().filter((pid) => {
    const cl = commandLineOf(pid);
    return cl !== null && isAntigravityCommandLine(cl);
  });
  if (pids.length === 0) return [];
  const ports = listeningPorts();
  return pids.map((pid) => ({ pid, listeningPorts: ports.get(pid) ?? [] }));
}
