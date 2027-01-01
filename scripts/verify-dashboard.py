"""独立核对仪表盘（第 04 轮 PLAN.md「概览」「趋势分桶」「费用公式」「模型名配单价」；R-008、R-010、R-020）。
不用 TokenDock 的代码：直接扫本机日志和 Antigravity 对话库，按 LiteLLM 的原始价格表自己算 token 和费用，
再和真机核对导出的 dashboard-data.json（scripts/verify-glass.mjs 第 5 步，用临时数据目录从头导入）比。

口径（按 PLAN.md 的文字自己写一遍，不照抄 TypeScript）：
- Claude、Codex 的读法和去重同 verify-totals.py（复用它的找文件和逐行读取，压缩过的 .jsonl.zst 也读，要 Python 3.14+），另外记下模型和各项 token：
  Claude：未缓存输入 = input_tokens，缓存写 = cache_creation 的 5 分钟 / 1 小时（没有细分时全算 5 分钟），缓存读，输出。
  Codex：未缓存输入 = input_tokens − cached_input_tokens，缓存读 = cached_input_tokens，缓存写 = cache_write_input_tokens，输出；
  模型取这一行之前最近的 turn_context.model，没有就是 unknown。
- Gemini（Antigravity）：只读打开 ~/.gemini/antigravity/conversations/*.db（应用）、
  ~/.gemini/antigravity-acp/conversations/*.db（编辑器经 ACP 调用）和 ~/.gemini/antigravity-cli/conversations/*.db（CLI），
  steps 里 step_type = 15 的行：metadata 的 1.1 是秒级时间，9 是用量（9.2 未缓存输入、9.5 缓存读、9.3 输出、9.1 模型编号）；
  模型名从 gen_metadata.data 的 1.4.1（编号）→ 1.19（名字，要过白名单正则）配，配不上记 gemini-model-<编号>。
  用量没有编号（ACP）时按步骤序号配：1.20 里 last_step_index 为 L 的那条的 1.19 → 序号 L + 1 的用量行，配不上记 gemini-model-0。只解这几个字段号。
- Zed 自带 Agent：Zed 数据目录下 threads/threads.db 只读打开，每个对话一笔（见 zed_events），读 zstd 压缩的行要 Python 3.14+。
- 总 token = 未缓存输入 + 缓存写 + 缓存读 + 输出（推理已含在输出里，不另加）。
- 厂商：先看模型名（去掉前面的提供方、不分大小写），认不出再看提供方；都认不出时 Codex 的算 GPT、Antigravity 的算 Gemini、Grok Build 的算 Grok，其余算其他。
- 全部用量按最新单价重算，和客户端、通道无关。手填单价优先，不分长上下文或时段。
  查表时，带本厂官方前缀的先试完整名。再试去掉提供方的名字、加官方前缀的名字，依次去掉 -tiered-*、-n/-low/-high/…、日期后缀再试。
  Claude 还会把版本号里的点改成横线重试。官方完整名命中补充表时，只让位给 LiteLLM 中未去后缀的同名裸名（含 Claude 换横线的写法）。
  仍无则用裸名及依次去后缀的名字查别名，按同样顺序查别名指向的模型。最后保留提供方试小写完整原名及依次去后缀的名字。认不出厂商时不补前缀。
- LiteLLM 没有这个名字的条目时，用仓库里的补充表 extra-prices.json（取自 models.dev），条目名前加 models.dev/，来源算内置表。
- 只有配到 DeepSeek 现役模型官方条目（deepseek/ 或不带提供方）才从 UTC 2026-08-16 16:00 起分时段，
  UTC 周一到周五 1–4 点、6–10 点按价格表，其余时间减半（中国法定节假日没另算）。
  缺的单价：缓存读 → 输入；缓存写 → 输入；1 小时缓存写 → 缓存写。输入侧超过 *_above_<N>k_tokens 门槛的那次请求整次用阶梯价。
- 柱状和折线共用分桶：7 / 30 / 90 天按本机时区的日历日，1 年和全部按周，周一开头。
- 选填的 share 和 overview.modelTiers：指定 --data-dir 时从该目录的库只读提取用量，否则复用独立读出的日志。百分比按本地日截断，级别按全部历史和生效基础单价算。
- 导出时日志还在写：每项都在「概览生成前 3 分钟」和「导出时刻」两个截止点各算一次，TokenDock 的数要落在两者之间；已经过完的日子两者相等，必须一模一样。
用法：python -I scripts/verify-dashboard.py [--data 导出文件] [--data-dir TokenDock 数据目录] [--prices LiteLLM 原始 JSON] [--out 结果文件]；--self-test 只跑自测
- 单价读 TokenDock 这次实际用的那份价格表（数据目录里的价格缓存，或内置表）和库里的手填单价；给了 --prices 时另外核对缓存里用到的条目和原始表一致。
只读；不打印对话内容，只打印数字、日期和模型名。
"""
import argparse
import datetime as dt
import glob
import importlib.util
import json
import os
import re
import shutil
import sqlite3
import sys
import tempfile
import urllib.request
from collections import Counter, defaultdict

HERE = os.path.dirname(os.path.abspath(__file__))
_spec = importlib.util.spec_from_file_location('verify_totals', os.path.join(HERE, 'verify-totals.py'))
vt = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(vt)
num, parse_ts, read_rows, open_log, codex_files, rollout_name = vt.num, vt.parse_ts, vt.read_rows, vt.open_log, vt.codex_files, vt.rollout_name

HOME = os.path.expanduser('~')
FALLBACK = {'codex': 'codex', 'antigravity': 'gemini', 'grok': 'grok'}
# 厂商、模型名里的特征、提供方、价格表里的官方前缀
VENDORS = [
    ('claude', r'claude', {'anthropic'}, 'anthropic/'),
    ('codex', r'(?:^|[-_.])(?:chat)?gpt|(?:^|[-_.])codex|^o[0-9]', {'openai'}, 'openai/'),
    ('gemini', r'gem(?:ini|ma)|^(?:nano-banana|genie|learnlm|lyria|deep-research)', {'google', 'gemini'}, 'gemini/'),
    ('deepseek', r'deepseek', {'deepseek'}, 'deepseek/'),
    ('glm', r'(?:^|[-_.])(?:chat)?glm', {'zai', 'z-ai', 'zai-org', 'zhipu', 'zhipuai', 'bigmodel'}, 'zai/'),
    ('kimi', r'kimi|moonshot', {'moonshot', 'moonshotai'}, 'moonshot/'),
    ('qwen', r'qwen|q[wv]q', {'qwen', 'dashscope', 'alibaba'}, 'dashscope/'),
    ('minimax', r'minimax', {'minimax', 'minimaxai'}, 'minimax/'),
    ('hunyuan', r'hunyuan|^hy[0-9]', {'tencent', 'hunyuan'}, 'tencent/'),
    ('doubao', r'doubao|^seed-', {'volcengine', 'bytedance', 'bytedance-seed'}, 'volcengine/'),
    ('mimo', r'(?:^|[-_.])mimo', {'xiaomi', 'xiaomi_mimo', 'xiaomimimo'}, 'xiaomi_mimo/'),
    ('grok', r'grok', {'xai', 'x-ai'}, 'xai/'),
    ('meta', r'llama|^muse-', {'meta', 'meta-llama', 'meta_llama', 'meta-models'}, 'meta/'),
    ('mistral', r'(?:mi|code|dev|magi|mini)stral|mixtral|pixtral', {'mistral', 'mistralai'}, 'mistral/'),
]
PREFIX = {name: prefix for name, _, _, prefix in VENDORS}
OFF_PEAK_FROM = 1786896000000  # 2026-08-16 16:00 UTC


def model_vendor(model):
    """先看模型名，认不出再按厂商表顺序看提供方。"""
    *providers, name = model.lower().split('/')
    if 'deepseek' in name:
        return 'deepseek'
    for vendor_id, pattern, _, _ in VENDORS:
        if re.search(pattern, name):
            return vendor_id
    for vendor_id, _, names, _ in VENDORS:
        if names.intersection(providers):
            return vendor_id
    return None


def tool_id(e):
    """「按厂商」的分组。"""
    return model_vendor(e.model) or FALLBACK.get(e.tool, 'other')


def is_off_peak(ts):
    if ts < OFF_PEAK_FROM:
        return False
    t = dt.datetime.fromtimestamp(ts / 1000, dt.timezone.utc)
    return t.isoweekday() > 5 or not (1 <= t.hour < 4 or 6 <= t.hour < 10)


def is_unknown(model):
    return model == 'unknown' or re.fullmatch(r'gemini-model-\d+', model) is not None


def model_id(e):
    return 'unknown' if is_unknown(e.model) else e.model


SUFFIXES = [r'-tiered-(?:low|medium|high)$', r'-(?:n|low|medium|high|minimal|thinking|preview|latest)$', r'-(?:\d{8}|\d{4}-\d{2}-\d{2})$']
PRICE_ALIASES = {
    'gpt-reserve': 'gpt-5.6-luna',
    'deepseek-v4.1-flash': 'deepseek-v4-flash',
    'deepseek-v4.1-flash-1017': 'deepseek-v4-flash',
    'deepseek-v4.1-flash-1214': 'deepseek-v4-flash',
    'deepseek-v4.1-flash-fast': 'deepseek-v4-flash',
}
MODEL_NAME = re.compile(r'[A-Za-z0-9._:/-]{1,80}')
LAG_MS = 180_000
DAYS = {'1d': 1, '7d': 7, '30d': 30, '90d': 90, '1y': 365}


class Ev:
    __slots__ = ('tool', 'model', 'ts', 'unc', 'w5', 'w1', 'rd', 'out')

    def __init__(self, tool, model, ts, unc, w5, w1, rd, out):
        self.tool, self.model, self.ts, self.unc, self.w5, self.w1, self.rd, self.out = tool, model, ts, unc, w5, w1, rd, out

    @property
    def tokens(self):
        return self.unc + self.w5 + self.w1 + self.rd + self.out

    @property
    def input_side(self):
        return self.unc + self.w5 + self.w1 + self.rd


# ---------- 读日志 ----------

def claude_events(root, cutoff):
    best = {}
    main_files = [(p, None) for p in glob.glob(os.path.join(root, 'projects', '*', '*.jsonl'))]
    agent_files = [(p, os.path.basename(os.path.dirname(os.path.dirname(p))))
                   for p in glob.glob(os.path.join(root, 'projects', '*', '*', 'subagents', '*.jsonl'))]
    for path, folder_session in main_files + agent_files:
        for o in read_rows(path, ('"assistant"',)):
            m = o.get('message')
            if o.get('type') != 'assistant' or not isinstance(m, dict):
                continue
            u, model = m.get('usage'), m.get('model')
            if not isinstance(u, dict) or not m.get('id') or not isinstance(model, str) or not model or model == '<synthetic>':
                continue
            ts = parse_ts(o.get('timestamp'))
            if ts is None or ts >= cutoff or not (o.get('sessionId') or folder_session):
                continue
            cc = u.get('cache_creation')
            w5, w1 = (num(cc.get('ephemeral_5m_input_tokens')), num(cc.get('ephemeral_1h_input_tokens'))) if isinstance(cc, dict) else (num(u.get('cache_creation_input_tokens')), 0)
            parts = [num(u.get('input_tokens')), w5, w1, num(u.get('cache_read_input_tokens')), num(u.get('output_tokens'))]
            key = (m['id'], o.get('requestId') or '')
            prev = best.get(key)
            if prev is None:
                best[key] = [ts, model, *parts]
            else:
                prev[0] = min(prev[0], ts)
                for i, v in enumerate(parts):
                    prev[2 + i] = max(prev[2 + i], v)
    return [Ev('claude', e[1], e[0], *e[2:]) for e in best.values()]


def codex_usage(model, ts, u):
    inp, cached = num(u.get('input_tokens')), num(u.get('cached_input_tokens'))
    return Ev('codex', model or 'unknown', ts, max(0, inp - cached), num(u.get('cache_write_input_tokens')), 0, cached, num(u.get('output_tokens')))


def codex_events(root, cutoff):
    files = codex_files(root)
    markers = ('"session_meta"', '"token_usage_record"', '"token_count"', '"turn_context"')
    by_name = {}
    for path in sorted(files):
        by_name.setdefault(rollout_name(path), []).append(path)

    def has_records(path):
        with open_log(path) as f:
            return any('"token_usage_record"' in line for line in f)

    records, fallback = {}, {}
    for name, paths in by_name.items():
        use_records = any(has_records(p) for p in paths)
        for path in paths:
            thread = parent = baseline = last = model = None
            first = True
            for o in read_rows(path, markers):
                kind, p = o.get('type'), o.get('payload')
                if not isinstance(p, dict):
                    continue
                if kind == 'session_meta':
                    thread, parent = p.get('id'), p.get('parent_thread_id')
                    continue
                if kind == 'turn_context':
                    if isinstance(p.get('model'), str) and p['model']:
                        model = p['model']
                    continue
                ts = parse_ts(o.get('timestamp'))
                if use_records:
                    u, rid = p.get('usage'), p.get('response_id')
                    if kind != 'token_usage_record' or not isinstance(u, dict) or not rid or ts is None or ts >= cutoff:
                        continue
                    if not (thread or p.get('thread_id') or p.get('session_id')):
                        continue
                    records.setdefault(rid, codex_usage(model, ts, u))
                    continue
                if kind != 'event_msg' or p.get('type') != 'token_count' or not thread:
                    continue
                info = p.get('info') or {}
                tot = (info.get('total_token_usage') or {}).get('total_tokens')
                if not isinstance(tot, int) or tot == last or tot == baseline:
                    continue
                if parent and first:
                    first, baseline = False, tot
                    continue
                first, last = False, tot
                lu = info.get('last_token_usage')
                if ts is None or not isinstance(lu, dict) or ts >= cutoff:
                    continue
                fallback.setdefault((thread, tot), codex_usage(model, ts, lu))
    return list(records.values()) + list(fallback.values())


def varint(b, i):
    x = shift = 0
    while True:
        c = b[i]
        i += 1
        x |= (c & 0x7F) << shift
        if c < 0x80:
            return x, i
        shift += 7
        if shift > 63:
            raise ValueError('varint 太长')


def wire(b, varints=(), blobs=()):
    """只取白名单字段号；同号出现多次按 protobuf 的规矩取最后一个。其他字节块按长度跳过，不转成文字。"""
    vs, bs, i = {}, {}, 0
    b = bytes(b)
    while i < len(b):
        key, i = varint(b, i)
        field, wt = key >> 3, key & 7
        if wt == 0:
            v, i = varint(b, i)
            if field in varints:
                vs[field] = v
        elif wt == 1:
            i += 8
        elif wt == 2:
            n, i = varint(b, i)
            if field in blobs:
                bs[field] = b[i:i + n]
            i += n
        elif wt == 5:
            i += 4
        else:
            raise ValueError('不认识的 wire type')
        if i > len(b):
            raise ValueError('越界')
    return vs, bs


def repeated_blobs(b, field):
    """取某个长度型字段的全部出现（wire() 同号只留最后一个）。"""
    out, i = [], 0
    b = bytes(b)
    while i < len(b):
        key, i = varint(b, i)
        f, wt = key >> 3, key & 7
        if wt == 0:
            _, i = varint(b, i)
        elif wt == 1:
            i += 8
        elif wt == 2:
            n, i = varint(b, i)
            if f == field:
                out.append(b[i:i + n])
            i += n
        elif wt == 5:
            i += 4
        else:
            raise ValueError('不认识的 wire type')
        if i > len(b):
            raise ValueError('越界')
    return out


def last_step_index(gen):
    """gen_metadata 的 1.20 是一串「键 = 值」字符串对，取 last_step_index。"""
    for entry in repeated_blobs(gen, 20):
        kv = wire(entry, blobs=(1, 2))[1]
        if kv.get(1) == b'last_step_index':
            text = kv.get(2, b'').decode('ascii')
            return int(text) if text.isdigit() and len(text) <= 15 else None
    return None


def antigravity_events(folders, cutoff):
    """folders 包含 Antigravity 应用、ACP 和 CLI 的对话库目录，三者格式相同。
    ACP 的用量行没有模型编号（9.1），名字按步骤序号配：gen_metadata 里 1.20 的 last_step_index 为 L 的那条对应序号 L + 1 的用量行。"""
    events, seen = [], set()
    for path in sorted(p for folder in folders for p in glob.glob(os.path.join(folder, '*.db'))):
        # 和主程序一样：刚建、还没写进东西的空库跳过
        if not any(os.path.exists(p) and os.path.getsize(p) for p in (path, path + '-wal')):
            continue
        con = sqlite3.connect('file:' + urllib.request.pathname2url(path) + '?mode=ro', uri=True)
        try:
            con.execute('PRAGMA busy_timeout = 2000')
            names, by_step = {}, {}
            for (data,) in con.execute('SELECT data FROM gen_metadata'):
                if data is None:
                    continue
                try:
                    gen = wire(data, blobs=(1,))[1].get(1)
                    if gen is None:
                        continue
                    g = wire(gen, blobs=(4, 19))[1]
                    mid = wire(g[4], varints=(1,))[0].get(1) if 4 in g else None
                    name = g[19].decode('ascii') if 19 in g else None
                    if 4 not in g or not name or len(g[19]) > 80 or not MODEL_NAME.fullmatch(name):
                        continue
                    if mid is not None:
                        names[mid] = name
                    else:
                        step = last_step_index(gen)
                        if step is not None:
                            by_step[step + 1] = name
                except (ValueError, UnicodeDecodeError):
                    continue
            for (idx, meta) in con.execute('SELECT idx, metadata FROM steps WHERE step_type = 15'):
                if meta is None:
                    continue
                try:
                    mb = wire(meta, blobs=(1, 9))[1]
                    if 1 not in mb or 9 not in mb:
                        continue
                    sec = wire(mb[1], varints=(1,))[0].get(1)
                    u = wire(mb[9], varints=(1, 2, 3, 5))[0]
                except ValueError:
                    continue
                # 同一会话可能同时在两个目录，按会话和步骤序号只算一次
                if sec is None or 2 not in u or sec * 1000 >= cutoff or (os.path.basename(path), idx) in seen:
                    continue
                seen.add((os.path.basename(path), idx))
                mid = u.get(1)
                model = by_step.get(idx, 'gemini-model-0') if mid is None else names.get(mid, f'gemini-model-{mid}')
                events.append(Ev('antigravity', model, sec * 1000, u[2], 0, 0, u.get(5, 0), u.get(3, 0)))
        finally:
            con.close()
    return events


def zed_threads_file():
    if sys.platform == 'win32':
        base = os.path.join(os.environ.get('LOCALAPPDATA') or os.path.join(HOME, 'AppData', 'Local'), 'Zed')
    elif sys.platform == 'darwin':
        base = os.path.join(HOME, 'Library', 'Application Support', 'Zed')
    else:
        base = os.path.join(os.environ.get('XDG_DATA_HOME') or os.path.join(HOME, '.local', 'share'), 'zed')
    return os.path.join(base, 'threads', 'threads.db')


def zed_ms(text):
    """Zed 的时间是 RFC 3339，小数秒最多 9 位；按毫秒截断（不四舍五入）。"""
    m = re.fullmatch(r'(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d+))?(Z|[+-]\d{2}:\d{2})', text or '')
    if not m:
        return None
    base = dt.datetime.fromisoformat(m[1] + ('+00:00' if m[3] == 'Z' else m[3]))
    return int(base.timestamp()) * 1000 + int((m[2] or '0')[:3].ljust(3, '0'))


def zed_events(path, cutoff):
    """Zed 自带 Agent 的对话（threads.db 一行一个对话，data 是 zstd 压缩或不压缩的 JSON）：
    每个对话一笔，时间 = updated_at；用量 = cumulative_token_usage，没有（旧版本）时取 request_token_usage 各项之和。
    input_tokens 记未缓存输入、cache_creation_input_tokens 记缓存写、cache_read_input_tokens 记缓存读、output_tokens 记输出。
    模型 = model.model（提供方是 zed.dev 时）或 提供方/模型。从头导入的 TokenDock 也是每个对话一笔，可以直接比。"""
    if not os.path.exists(path):
        return []
    con = sqlite3.connect('file:' + urllib.request.pathname2url(path) + '?mode=ro', uri=True)
    events = []
    try:
        con.execute('PRAGMA busy_timeout = 2000')
        for (updated, dtype, data) in con.execute('SELECT updated_at, data_type, data FROM threads'):
            ts = zed_ms(updated)
            if ts is None or ts >= cutoff or data is None:
                continue
            try:
                if dtype == 'zstd':
                    try:
                        from compression import zstd
                    except ImportError:
                        sys.exit(f'读 Zed 的对话库要 Python 3.14 或更新的版本，当前是 {sys.version.split()[0]}')
                    raw = zstd.decompress(bytes(data))
                elif dtype == 'json':
                    raw = bytes(data)
                else:
                    continue
                thread = json.loads(raw.decode('utf-8'))
            except Exception:  # noqa: BLE001 解不开的行跳过，和 TokenDock 一样
                continue
            if not isinstance(thread, dict):
                continue

            def usage(u):
                u = u if isinstance(u, dict) else {}
                pick = lambda k: u[k] if isinstance(u.get(k), int) and not isinstance(u.get(k), bool) and u[k] > 0 else 0
                return [pick('input_tokens'), pick('cache_creation_input_tokens'), pick('cache_read_input_tokens'), pick('output_tokens')]

            unc, w5, rd, out = usage(thread.get('cumulative_token_usage'))
            if unc + w5 + rd + out == 0:
                per = thread.get('request_token_usage')
                for one in (per.values() if isinstance(per, dict) else []):
                    a, b, c, d = usage(one)
                    unc, w5, rd, out = unc + a, w5 + b, rd + c, out + d
            if unc + w5 + rd + out == 0:
                continue
            m = thread.get('model') if isinstance(thread.get('model'), dict) else {}
            provider, name = str(m.get('provider') or ''), str(m.get('model') or '')
            model = name if provider in ('', 'zed.dev') else f'{provider}/{name}'
            events.append(Ev('zed', model if MODEL_NAME.fullmatch(model) else 'zed-unknown', ts, unc, w5, 0, rd, out))
    finally:
        con.close()
    return events


def grok_events(home, cutoff):
    """Grok Build（~/.grok）。命令行版：agent-host/sessions/<会话>/usage.json 的 turns，按 modelUsage 分模型；同一个 turnId 只算一次，
    早于会话创建的（分叉带来的）不算，usage:<子会话>:… 和子会话自己的 usage.json 只算合计多的一份。没有 meta.json、文件读不出来的照常往下读。
    桌面版：agent-host-daemon/daemon.log 里每次请求一行 Setting token details。两边的输入都含缓存。default 是自动选模型，记成 grok-default。"""
    def named(model):
        return 'grok-default' if model == 'default' else model if isinstance(model, str) and MODEL_NAME.fullmatch(model) else 'grok-unknown'

    def add(model, ts, u):
        if ts < cutoff and u['input'] + u['out']:
            events.append(Ev('grok', named(model), ts, max(0, u['input'] - u['rd'] - u['w']), u['w'], 0, u['rd'], u['out']))

    def ms(text):
        return int(dt.datetime.fromisoformat(re.sub(r'(\.\d{3})\d+', r'\1', text).replace('Z', '+00:00')).timestamp() * 1000 + 0.5)

    def load(path):
        try:
            with open(path, encoding='utf-8') as f:
                value = json.load(f)
            return value if isinstance(value, dict) else {}
        except (OSError, ValueError):
            return {}

    events, seen, sessions = [], set(), {}
    root = os.path.join(home, 'agent-host', 'sessions')
    for sid in sorted(os.listdir(root)) if os.path.isdir(root) else []:
        created = load(os.path.join(root, sid, 'meta.json')).get('createdAtMs') or 0
        turns = [(ms(t['endedAt']), t) for t in load(os.path.join(root, sid, 'usage.json')).get('turns') or []]
        # 被取消的一轮没有 modelUsage，用量挪到了 usage:<轮次> 里
        sessions[sid] = [(ts, t) for ts, t in turns if ts >= created and t.get('modelUsage')]
    def child(t):
        parts = t['turnId'].split(':')
        return parts[1] if parts[0] == 'usage' and len(parts) > 2 else None

    total = lambda turns: sum(u['inputTokens'] + u['outputTokens'] for t in turns.values() for u in t['modelUsage'].values())
    rolled = {}
    for turns in sessions.values():
        for _, t in turns:
            if child(t):
                rolled.setdefault(child(t), {})[t['turnId']] = t
    own = {sid: {t['turnId']: t for _, t in turns if not child(t)} for sid, turns in sessions.items()}
    from_parent = {sid for sid, turns in rolled.items() if total(turns) > total(own.get(sid, {}))}
    for sid, turns in sessions.items():
        for ts, t in turns:
            if t['turnId'] in seen or (child(t) not in from_parent if child(t) else sid in from_parent):
                continue
            seen.add(t['turnId'])
            for model, u in t['modelUsage'].items():
                add(model, ts, {'input': u['inputTokens'], 'rd': u['cachedReadTokens'], 'w': u['cacheCreationTokens'], 'out': u['outputTokens']})
    log = os.path.join(home, 'agent-host-daemon', 'daemon.log')
    if os.path.exists(log):
        with open(log, encoding='utf-8', errors='replace') as f:
            for line in f:
                if 'Setting token details' not in line or not line.endswith('\n'):
                    continue
                n = {k: int(v) for k, v in re.findall(r'(\w+Tokens): (\d+)', line)}
                add(re.search(r'modelName: "([^"]*)"', line)[1], ms(line.split(' ', 1)[0]),
                    {'input': n['inputTokens'], 'rd': n['cacheReadTokens'], 'w': n['cacheWriteTokens'], 'out': n['outputTokens']})
    return events


def dsh_sessions_dir():
    return os.path.join(os.environ.get('DSH_HOME') or os.path.join(HOME, '.dsh'), 'sessions')


def dsh_events(root, cutoff):
    """DeepSeek Harness（DSH）的会话日志（~/.dsh/sessions/**/session.v*.jsonl[.zstd]）：
    assistant/message 里的 data.usage 记未缓存输入（inputTokens）、缓存读（cacheReadTokens）、缓存写（cacheWriteTokens）和输出（outputTokens）。
    """
    if not os.path.isdir(root):
        return []
    zstd = None
    try:
        from compression import zstd as _zstd
        zstd = _zstd
    except ImportError:
        pass

    file_re = re.compile(r'^session(?:\.v\d+)?\.jsonl(?:\.zstd?)?$')
    events, seen = [], set()
    for dirpath, _, filenames in os.walk(root):
        for fname in sorted(filenames):
            if not file_re.fullmatch(fname):
                continue
            path = os.path.join(dirpath, fname)
            try:
                raw = open(path, 'rb').read()
                if fname.endswith(('.zstd', '.zst')):
                    if zstd is None:
                        continue
                    text = zstd.decompress(raw).decode('utf-8', 'replace')
                else:
                    text = raw.decode('utf-8', 'replace')
            except Exception:  # noqa: BLE001 解不开的文件跳过
                continue
            sid = os.path.basename(dirpath) or fname
            last_model = None
            for line in text.splitlines():
                line = line.strip()
                if not line:
                    continue
                try:
                    obj = json.loads(line)
                except Exception:  # noqa: BLE001
                    continue
                if not isinstance(obj, dict):
                    continue
                t = obj.get('type')
                if t == 'session' and isinstance(obj.get('id'), str) and obj['id'].strip():
                    sid = obj['id'].strip()
                    continue
                data = obj.get('data') if isinstance(obj.get('data'), dict) else None
                if data is None:
                    continue
                if t == 'model/selection' and isinstance(data.get('model'), str) and MODEL_NAME.fullmatch(data['model'].strip()):
                    last_model = data['model'].strip()
                    continue
                if t != 'assistant/message':
                    continue
                u = data.get('usage') if isinstance(data.get('usage'), dict) else None
                ts = obj.get('time')
                if u is None or not isinstance(ts, (int, float)) or isinstance(ts, bool) or ts >= cutoff:
                    continue
                pick = lambda k: u[k] if isinstance(u.get(k), int) and not isinstance(u.get(k), bool) and u[k] > 0 else 0
                unc = pick('inputTokens') or pick('uncachedInputTokens')
                rd = pick('cacheReadTokens')
                w5 = pick('cacheWrite5mTokens') or pick('cacheWriteTokens')
                w1 = pick('cacheWrite1hTokens')
                out = pick('outputTokens')
                if unc + rd + w5 + w1 + out <= 0:
                    continue
                msg = data.get('message') if isinstance(data.get('message'), dict) else {}
                src = msg.get('source') if isinstance(msg.get('source'), dict) else {}
                raw_model = src.get('model') or data.get('model') or last_model or ''
                model = raw_model.strip() if isinstance(raw_model, str) and MODEL_NAME.fullmatch(raw_model.strip()) else 'dsh-unknown'
                last_model = model
                seq = obj.get('seq')
                # 分叉的会话带着原会话历史的副本，消息 id 和时间不变：按消息去重
                mid = msg.get('id')
                key = f'dsh:{mid}:{int(ts)}' if isinstance(mid, str) and mid \
                    else f'dsh:{sid}:{seq if isinstance(seq, int) and not isinstance(seq, bool) else int(ts)}'
                if key in seen:
                    continue
                seen.add(key)
                events.append(Ev('dsh', model, int(ts), unc, w5, w1, rd, out))
    return events


# ---------- 单价 ----------

def isnum(v):
    return isinstance(v, (int, float)) and not isinstance(v, bool)


EXTRA = 'models.dev/'


class Prices:
    """价格表统一成每个条目 {input, output, cacheRead, cacheWrite, cacheWrite1h, long}（美元 / token）；
    long = {threshold, input, output, cacheRead, cacheWrite} 或 None。手填单价按模型名覆盖，没有长上下文阶梯。"""

    def __init__(self, entries, overrides=None):
        self.cat = entries
        self.lower = {}
        for k in entries:
            self.lower.setdefault(k.lower(), k)
        self.over = overrides or {}
        self._key = {}

    @staticmethod
    def _resolve_raw_entry(raw, key):
        seen, chain, cur = set(), [], key
        while len(chain) < 8:
            if cur == 'sample_spec' or cur in seen:
                return None
            e = raw.get(cur)
            if not isinstance(e, dict):
                return None
            seen.add(cur)
            chain.append(e)
            target = e.get('alias_of')
            if not isinstance(target, str) or not target:
                break
            cur = target
        last = chain[-1] if chain else None
        if last is None or (isinstance(last.get('alias_of'), str) and last.get('alias_of')):
            return None
        if len(chain) == 1:
            return last
        merged = {}
        for item in reversed(chain):
            merged.update(item)
        return merged

    @staticmethod
    def from_raw(raw):
        """LiteLLM 原始价格表：按字段名自己归一（支持 alias_of 别名链；阶梯取最小的 input_cost_per_token_above_<N>k_tokens，同档要有输出价）。
        没有普通单价、只有 tiered_pricing 的（千问、豆包）：第一段当基础价，第二段当阶梯价，再往上的也按第二段。"""
        out = {}
        for k in raw:
            e = Prices._resolve_raw_entry(raw, k)
            parts = e.get('tiered_pricing') if e else None
            if e and not isnum(e.get('input_cost_per_token')) and isinstance(parts, list) and parts and (parts[0].get('range') or [None])[0] == 0:
                def side(part):
                    f = lambda name: part[name] if isnum(part.get(name)) else None
                    return {'input': f('input_cost_per_token'), 'output': f('output_cost_per_token'),
                            'cacheRead': f('cache_read_input_token_cost'), 'cacheWrite': f('cache_creation_input_token_cost')}
                first = side(parts[0])
                if first['input'] is not None and first['output'] is not None:
                    long = dict(side(parts[1]), threshold=int(parts[0]['range'][1])) if len(parts) > 1 else None
                    out[k] = dict(first, cacheWrite1h=None, long=long)
                continue
            if e is None or not isnum(e.get('input_cost_per_token')) or not isnum(e.get('output_cost_per_token')):
                continue
            g = lambda f: e[f] if isnum(e.get(f)) else None
            tiers = sorted(int(m.group(1)) for f, v in e.items() if isnum(v) for m in [re.fullmatch(r'input_cost_per_token_above_(\d+)k_tokens', f)] if m)
            long = None
            if tiers and isnum(e.get(f'output_cost_per_token_above_{tiers[0]}k_tokens')):
                s = f'_above_{tiers[0]}k_tokens'
                long = {'threshold': tiers[0] * 1000, 'input': g('input_cost_per_token' + s), 'output': g('output_cost_per_token' + s),
                        'cacheRead': g('cache_read_input_token_cost' + s), 'cacheWrite': g('cache_creation_input_token_cost' + s)}
            out[k] = {'input': e['input_cost_per_token'], 'output': e['output_cost_per_token'], 'cacheRead': g('cache_read_input_token_cost'),
                      'cacheWrite': g('cache_creation_input_token_cost'), 'cacheWrite1h': g('cache_creation_input_token_cost_above_1hr'), 'long': long}
        return out

    @staticmethod
    def from_cache(cache):
        """TokenDock 自己的价格缓存（pricing-cache.json）或内置价格表：{schemaVersion, fetchedAt, models}。"""
        out = {}
        for k, e in (cache.get('models') or {}).items():
            lc = e.get('longContext')
            long = None if not lc else {f: lc.get(f) for f in ('threshold', 'input', 'output', 'cacheRead', 'cacheWrite')}
            out[k] = {f: e.get(f) for f in ('input', 'output', 'cacheRead', 'cacheWrite', 'cacheWrite1h')}
            out[k]['long'] = long
        return out

    def add_extra(self, extra):
        """补充表：只补价格表里没有的名字（不分大小写）。"""
        for k, e in extra.items():
            if k.lower() not in self.lower:
                self.cat[EXTRA + k] = e
                self.lower[k.lower()] = EXTRA + k
        return self

    def key(self, model):
        """先查原名和别名的官方价，最后保留原提供方查价。手填单价另由 entry 处理。"""
        if model not in self._key:
            def variants(name):
                yield name
                for suffix in SUFFIXES:
                    shorter = re.sub(suffix, '', name)
                    if shorter != name:
                        name = shorter
                        yield name

            def lookup(initial):
                full = initial.lower()
                brand = model_vendor(initial)
                prefix = PREFIX.get(brand)
                if not prefix:
                    return None
                official = self.lower.get(full) if full.startswith(prefix) else None
                if official is not None and not official.startswith(EXTRA):
                    return official

                name = full.rsplit('/', 1)[-1]
                spellings = [name]
                if brand == 'claude':
                    dashed = re.sub(r'(?<=[0-9])\.(?=[0-9])', '-', name)
                    if dashed != name:
                        spellings.append(dashed)
                if official is not None:
                    for spelling in spellings:
                        key = self.lower.get(spelling)
                        if key is not None and not key.startswith(EXTRA):
                            return key
                    return official
                for spelling in spellings:
                    for variant in variants(spelling):
                        for candidate in (variant, prefix + variant):
                            key = self.lower.get(candidate)
                            if key is not None:
                                return key
                return None

            key = lookup(model)
            if key is None:
                for name in variants(model.lower().rsplit('/', 1)[-1]):
                    if name in PRICE_ALIASES:
                        key = lookup(PRICE_ALIASES[name])
                        break
            if key is None:
                key = next((self.lower[name] for name in variants(model.lower()) if name in self.lower), None)
            self._key[model] = key
        return self._key[model]

    def entry(self, model):
        """手填优先（没有长上下文阶梯），否则用当前价格表。"""
        if model in self.over:
            return dict(self.over[model], long=None)
        return self.cat.get(self.key(model))

    def half(self, model, ts):
        """这次用量是不是按低谷半价。"""
        k = self.key(model)
        if model in self.over or k is None:
            return False
        return re.fullmatch(r'(?:deepseek/)?deepseek-(?:v4[^/]*|(?:flash|pro)(?:[-.][^/]*)?)', k) is not None and is_off_peak(ts)

    def tier(self, model):
        e = self.entry(model)
        return None if e is None or not e['long'] else e['long']['threshold']

    def rates(self, model, long, ts=None):
        """(输入, 输出, 缓存读, 缓存写, 1 小时缓存写)，每 token 美元；没单价返回 None。"""
        e = self.entry(model)
        if e is None:
            return None
        if long and e['long']:
            l = e['long']
            inp, out, rd, w, w1 = l['input'], l['output'], l['cacheRead'], l['cacheWrite'], None
        else:
            inp, out, rd, w, w1 = e['input'], e['output'], e['cacheRead'], e['cacheWrite'], e['cacheWrite1h']
        rd = inp if rd is None else rd
        w = inp if w is None else w
        w1 = w if w1 is None else w1
        scale = 0.5 if ts is not None and self.half(model, ts) else 1
        return tuple(x * scale for x in (inp, out, rd, w, w1))

    def is_long(self, ev):
        t = self.tier(ev.model)
        return t is not None and ev.input_side > t

    def cost(self, ev):
        r = self.rates(ev.model, self.is_long(ev), ev.ts)
        if r is None:
            return None
        inp, out, rd, w, w1 = r
        return ev.unc * inp + ev.w5 * w + ev.w1 * w1 + ev.rd * rd + ev.out * out


def read_overrides(db_path):
    """库里的手填单价（美元 / token），只读打开。"""
    if not os.path.exists(db_path):
        return {}
    con = sqlite3.connect('file:' + urllib.request.pathname2url(db_path) + '?mode=ro', uri=True)
    try:
        rows = con.execute('SELECT model, input, output, cacheRead, cacheWrite, cacheWrite1h FROM price_overrides').fetchall()
    finally:
        con.close()
    return {m: {'input': i, 'output': o, 'cacheRead': r, 'cacheWrite': w, 'cacheWrite1h': w1} for m, i, o, r, w, w1 in rows}


def read_usage(db_path, cutoff):
    """只取分组、时间和计费字段。每条记录独立判定长上下文档位。"""
    con = sqlite3.connect('file:' + urllib.request.pathname2url(os.path.abspath(db_path)) + '?mode=ro', uri=True)
    try:
        rows = con.execute('SELECT tool, model, ts, uncachedInput, cacheWrite5m, cacheWrite1h, cacheRead, output '
                           'FROM usage_events WHERE ts < ?', (cutoff,))
        return [Ev(*row) for row in rows]
    finally:
        con.close()


# ---------- 汇总 ----------

def local(ts):
    return dt.datetime.fromtimestamp(ts / 1000)


def monday(d):
    return d - dt.timedelta(days=d.weekday())


def range_start(rng, today, first_day):
    return first_day if rng == 'all' else today - dt.timedelta(days=DAYS[rng] - 1)


class Tot:
    __slots__ = ('tokens', 'usd', 'unpriced', 'events')

    def __init__(self):
        self.tokens, self.usd, self.unpriced, self.events = 0, None, set(), 0

    def add(self, ev, c):
        self.tokens += ev.tokens
        self.events += 1
        if ev.tokens == 0:
            return
        if c is None:
            self.unpriced.add(ev.model)
        else:
            self.usd = (self.usd or 0.0) + c

    @property
    def cost(self):
        return 0 if self.tokens == 0 else self.usd


def group(events, costs, keyfn):
    out = {}
    for ev, c in zip(events, costs):
        k = keyfn(ev)
        if k is None:
            continue
        out.setdefault(k, Tot()).add(ev, c)
    return out


def overview(events, costs, today, model_key=model_id):
    total = group(events, costs, lambda e: 0).get(0, Tot())
    days = group(events, costs, lambda e: local(e.ts).date())
    active = sorted(d for d, t in days.items() if t.tokens > 0)
    peak = max(active, key=lambda d: (days[d].tokens, -d.toordinal())) if active else None
    streak, d = 0, today if days.get(today, Tot()).tokens > 0 else today - dt.timedelta(days=1)
    while days.get(d, Tot()).tokens > 0:
        streak, d = streak + 1, d - dt.timedelta(days=1)
    ts = sorted(e.ts for e in events)
    active_ms = sum(b - a for a, b in zip(ts, ts[1:]) if b - a <= 300_000)
    models = group(events, costs, model_key)
    top = max(models.items(), key=lambda kv: kv[1].tokens)[0] if models else None
    heat_start = monday(today) - dt.timedelta(weeks=52)
    heat = [(heat_start + dt.timedelta(days=i)) for i in range((today - heat_start).days + 1)]
    return {
        'totalTokens': total.tokens, 'totalCost': total.cost, 'unpriced': sorted(total.unpriced), 'messages': total.events,
        'activeDays': len(active), 'peakDay': (peak.isoformat(), days[peak].tokens) if peak else None, 'currentStreakDays': streak,
        'activeMinutes': active_ms // 60_000, 'topModel': top,
        'heatmap': {d.isoformat(): (days.get(d, Tot()).tokens, days.get(d, Tot()).cost) for d in heat},
        'byTool': group(events, costs, tool_id), 'byModel': models,
    }


def trend(events, costs, group_by, rng, today, first_day, model_key=model_id):
    weekly = rng in ('1y', 'all')
    # 范围 = 最近 7 / 30 / 90 / 365 个本地日（含今天）或从第一条记录那天起；按周分桶时第一周只算落在范围里的天（派活单 06 第 5 条）
    start = range_start(rng, today, first_day)
    bucket_of = (lambda d: monday(d)) if weekly else (lambda d: d)
    series, buckets, per_series = {}, {}, {}
    for e, cost in zip(events, costs):
        day = local(e.ts).date()
        if not start <= day <= today:
            continue
        sid = tool_id(e) if group_by == 'tool' else model_key(e)
        series.setdefault(sid, Tot()).add(e, cost)
        b = bucket_of(day)
        buckets.setdefault(b, Tot()).add(e, cost)
        per_series.setdefault(b, {}).setdefault(sid, Tot()).add(e, cost)

    out = {'granularity': 'week' if weekly else 'day', 'series': series, 'buckets': {}}
    b = bucket_of(start)
    while b <= today:
        t = buckets.get(b, Tot())
        used = {sid: total for sid, total in per_series.get(b, {}).items() if total.tokens > 0}
        out['buckets'][b.isoformat()] = {
            'totalTokens': t.tokens, 'costUsd': t.cost,
            'bySeries': {sid: total.tokens for sid, total in used.items()},
            'costBySeries': {sid: total.cost for sid, total in used.items()},
        }
        b += dt.timedelta(weeks=1) if weekly else dt.timedelta(days=1)
    return out


def share_rows(amounts):
    """费用分母只包括有单价的部分，免费模型在分母为正时占 0%。"""
    tokens = sum(t for t, _ in amounts.values())
    usd = sum(c for _, c in amounts.values() if c is not None)
    return {key: {'tokens': t, 'costUsd': c, 'sharePercent': 100 * t / tokens,
                  'costSharePercent': 100 * c / usd if c is not None and usd > 0 else None}
            for key, (t, c) in amounts.items()}


def share(events, costs, rng, today, included):
    first_day = today
    if rng == 'all':
        first = min((e.ts for e in events if included or e.tool != 'antigravity'), default=None)
        if first is not None:
            first_day = local(first).date()
    start = range_start(rng, today, first_day)
    total = Tot()
    groups = {'byTool': defaultdict(Tot), 'byModel': defaultdict(Tot)}
    for e, cost in zip(events, costs):
        if not e.tokens or (not included and e.tool == 'antigravity') or not start <= local(e.ts).date() <= today:
            continue
        total.add(e, cost)
        groups['byTool'][tool_id(e)].add(e, cost)
        groups['byModel'][model_id(e)].add(e, cost)
    out = {'from': start.isoformat(), 'totalTokens': total.tokens, 'totalCost': total.cost}
    for name, rows in groups.items():
        out[name] = share_rows({key: (row.tokens, row.cost) for key, row in rows.items()})
    return out


def model_tiers(events, prices, today, included):
    """按厂商分组，按现价排级别。"""
    totals, vendors = Counter(), defaultdict(Counter)
    for e in events:
        if not e.tokens or (not included and e.tool == 'antigravity') or local(e.ts).date() > today:
            continue
        model = model_id(e)
        totals[model] += e.tokens
        vendors[model][tool_id(e)] += e.tokens

    def most_used(counts):
        return min(counts, key=lambda key: (-counts[key], key))

    families = defaultdict(list)
    for model, tokens in totals.items():
        entry = None if model == 'unknown' else prices.entry(model)
        # 单价非负，缺价排在免费模型之后。只用基础价，手填已在 entry 中优先。
        price = (entry['output'], entry['input']) if entry else (-1, -1)
        families[most_used(vendors[model])].append((price, tokens, model))

    tiers = {}
    for tool, family in families.items():
        family.sort(key=lambda row: (-row[0][0], -row[0][1], -row[1], row[2]))
        distances = [0]
        for a, b in zip(family, family[1:]):
            distances.append(distances[-1] + (35 if a[0] == b[0] else 100))
        for rank, (price, _, model) in enumerate(family):
            tiers[model] = {'tool': tool, 'rank': rank, 'count': len(family), 'priced': price[0] >= 0,
                            'pos': distances[rank] / distances[-1] if distances[-1] else 0, 'steps': distances[-1] / 100}
    return tiers


# ---------- 比较 ----------

results = []


def check(name, ok, detail=None):
    results.append({'name': name, 'pass': bool(ok), 'detail': detail})
    print(('通过    ' if ok else '不通过  ') + name + ('' if ok or detail is None else '  ' + json.dumps(detail, ensure_ascii=False, default=str)[:600]))


def within(app, lo, hi):
    """TokenDock 的数要落在两个截止点算出的数之间（整数严格；金额允许 1e-9 的相对误差）。"""
    vals = [v for v in (lo, hi) if v is not None]
    if app is None or not vals:
        return app is None and (lo is None or hi is None)
    a, b = min(vals), max(vals)
    tol = 1e-9 * max(1.0, abs(b)) if any(isinstance(v, float) for v in (app, a, b)) else 0
    return a - tol <= app <= b + tol


def series_cost_within(app, lo, hi):
    # 首笔有单价用量出现前，费用显示为 None，数值累计从 0 开始。
    if app is None:
        return lo is None
    return hi is not None and within(app, 0 if lo is None else lo, hi)


def unpriced_for_export(names, row):
    # 有 unknownTokens 的导出单列未知模型的用量，缺价名单只列能填单价的模型。
    return {m for m in names if 'unknownTokens' not in row or not is_unknown(m)}


def compare_tots(label, app_items, lo, hi):
    bad = []
    ids = {i['id'] for i in app_items}
    want = {k for k, t in hi.items() if t.tokens > 0}
    if ids != want:
        bad.append({'多出': sorted(ids - want), '缺少': sorted(want - ids)})
    for item in app_items:
        L, H = lo.get(item['id'], Tot()), hi.get(item['id'], Tot())
        missing = (unpriced_for_export(L.unpriced, item), unpriced_for_export(H.unpriced, item))
        if not within(item['tokens'], L.tokens, H.tokens) or not within(item['costUsd'], L.cost, H.cost) or set(item['unpricedModels']) not in missing:
            bad.append({'id': item['id'], 'TokenDock': [item['tokens'], item['costUsd'], item['unpricedModels']], '核对': [[L.tokens, L.cost], [H.tokens, H.cost], sorted(missing[1])]})
    check(label, not bad, bad[:5] or {'条数': len(app_items)})


def share_group_errors(rows, lo, hi, tokens, usd):
    amounts = {r['id']: (r['tokens'], r['costUsd']) for r in rows}
    if len(amounts) != len(rows) or not lo.keys() <= amounts.keys() <= hi.keys():
        return [{'缺少': sorted(lo.keys() - amounts.keys()), '多出': sorted(amounts.keys() - hi.keys()),
                 '重复': len(rows) - len(amounts)}]
    bad = []
    for key, (t, c) in amounts.items():
        lower, upper = lo.get(key, {}), hi[key]
        # 用量恰好等于某个截止点时，费用也要和这一个截止点一致（包括 null）。
        if t == upper['tokens']:
            cost_ok = within(c, upper['costUsd'], upper['costUsd'])
        elif t == lower.get('tokens'):
            cost_ok = within(c, lower['costUsd'], lower['costUsd'])
        else:
            cost_ok = series_cost_within(c, lower.get('costUsd'), upper['costUsd'])
        if t <= 0 or not within(t, lower.get('tokens', 0), upper['tokens']) or not cost_ok:
            bad.append({'id': key, 'TokenDock': [t, c], '核对': [lower, upper]})
    costs = [c for _, c in amounts.values() if c is not None]
    cost_sum = sum(costs) if costs or not rows else None
    if sum(t for t, _ in amounts.values()) != tokens or not within(usd, cost_sum, cost_sum):
        bad.append('分组用量或费用之和与总计不符')
    if bad:
        return bad

    # 两个截止点间可能多家同时增长，占比不一定单调。只有在用量变化时才按已逐项核过的当时数重算。
    expected = hi if lo == hi else share_rows(amounts)
    for field in ('sharePercent', 'costSharePercent'):
        for row in rows:
            want = expected[row['id']][field]
            if field not in row or not within(row[field], want, want):
                bad.append({'id': row['id'], '字段': field, 'TokenDock': row.get(field), '核对': want})
        values = [r[field] for r in rows if r.get(field) is not None]
        if values and not within(sum(values), 100.0, 100.0):
            bad.append({field + ' 之和': sum(values)})
    return bad


def tier_errors(app, expected):
    bad = []
    for model in sorted(app.keys() | expected.keys()):
        got, want = app.get(model), expected.get(model)
        if (got is None or want is None or any(got.get(k) != want[k] for k in ('tool', 'rank', 'count'))
                or got.get('priced') is not want['priced']
                or any(not isnum(got.get(k)) or not within(got[k], want[k], want[k]) for k in ('pos', 'steps'))):
            bad.append({'模型': model, 'TokenDock': got, '核对': want})
    return bad


def check_share_and_tiers(data, prices, lo_ev, lo_cs, events, costs):
    overview_app = data['overview']
    if 'modelTiers' in overview_app:
        today = local(parse_ts(overview_app['generatedAt'])).date()
        included = overview_app['gemini']['included']
        tiers = overview_app['modelTiers']
        bad = tier_errors(tiers, model_tiers(events, prices, today, included))
        # 新增模型或同价模型换位时，整张表也可以与较早的截止点一致。
        if bad and not tier_errors(tiers, model_tiers(lo_ev, prices, today, included)):
            bad = []
        check('概览 · 模型级别（厂商、排名、数量、定价、位置和步数）', not bad, bad[:5] or {'模型数': len(tiers)})

    for rng, app in data.get('share', {}).items():
        today = local(parse_ts(app['generatedAt'])).date()
        included = app['gemini']['included']
        lo, hi = share(lo_ev, lo_cs, rng, today, included), share(events, costs, rng, today, included)
        tokens, usd = app['totalTokens'], app['totalCost']['usd']
        lower_usd = lo['totalCost'] if lo['totalTokens'] else None
        ok = (app['range'] == rng and app['from'] in (lo['from'], hi['from'])
              and within(tokens, lo['totalTokens'], hi['totalTokens'])
              and (usd == 0 if tokens == 0 else series_cost_within(usd, lower_usd, hi['totalCost'])))
        check(f'百分比 {rng} · 起点、总用量和总费用', ok, {'TokenDock': [app['from'], tokens, usd],
              '核对': [[s['from'], s['totalTokens'], s['totalCost']] for s in (lo, hi)]})
        for name in ('byTool', 'byModel'):
            bad = share_group_errors(app[name], lo[name], hi[name], tokens, usd)
            check(f'百分比 {rng} · {name} 用量、费用和两种占比', not bad, bad[:5] or {'条数': len(app[name])})


def price_row_errors(pricing, prices, events, lo_cut):
    """按厂商和模型名合计两个截止点的用量，每组只应有一行。"""
    totals = {}
    for ev in events:
        # 日志没写模型名的占位记录不在价格页列出。
        if is_unknown(ev.model):
            continue
        bounds = totals.setdefault((tool_id(ev), ev.model), [0, 0])
        if ev.ts < lo_cut:
            bounds[0] += ev.tokens
        bounds[1] += ev.tokens

    bad = []
    for row in pricing['rows']:
        vendor, model = row['tool'], row['model']
        bounds = totals.pop((vendor, model), None)
        if bounds is None or not within(row['tokens'], *bounds):
            bad.append({'tool': vendor, 'model': model, 'TokenDock': row['tokens'], '核对': bounds or '重复或没有用量'})

        e = prices.entry(model)
        want_source = 'override' if model in prices.over else ('missing' if e is None else 'bundled' if prices.key(model).startswith(EXTRA) else pricing['source'])
        want_key = None if model in prices.over else prices.key(model)
        ok = row['source'] == want_source and row['matchedKey'] == want_key
        if ok and e:
            p = row['per1M']
            ok = p is not None and all(abs(p[f] - e[f] * 1e6) < 1e-9 for f in ('input', 'output'))
            ok = ok and (row['longContext'] or {}).get('threshold') == prices.tier(model)
        if not ok:
            bad.append({'tool': vendor, 'model': model, 'TokenDock': [row['source'], row['matchedKey']], '核对': [want_source, want_key]})
    for (vendor, model), bounds in totals.items():
        if bounds[0] > 0:
            bad.append({'tool': vendor, 'model': model, 'TokenDock': '缺行', '核对': bounds})
    return bad


def hand_cost(prices, events, model):
    """手算一个模型的费用：先按长上下文和高峰低谷分别汇总用量，再乘各自的单价。"""
    sums = {}
    for e in events:
        if e.model != model:
            continue
        r = prices.rates(model, prices.is_long(e), e.ts)
        if r is None:
            continue
        s = sums.setdefault((r, prices.is_long(e), prices.half(model, e.ts)), [0, 0, 0, 0, 0])
        for i, v in enumerate((e.unc, e.w5, e.w1, e.rd, e.out)):
            s[i] += v

    usd = 0.0
    parts = []
    for (r, long, half), s in sorted(sums.items()):
        inp, out, rd, w, w1 = r
        usd += s[0] * inp + s[1] * w + s[2] * w1 + s[3] * rd + s[4] * out
        parts.append({'配到': prices.key(model), '过门槛': long, '低谷': half,
                      '未缓存输入': s[0], '缓存写5分钟': s[1], '缓存写1小时': s[2], '缓存读': s[3], '输出': s[4],
                      '单价/百万（输入、输出、缓存读、缓存写、1小时写）': [round(x * 1e6, 4) for x in r]})
    return (usd if parts else None), parts


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--data', default=os.path.join(HERE, '..', '..', 'evidence', 'build-2', 'dashboard-data.json'))
    ap.add_argument('--data-dir', help='TokenDock 的数据目录（读价格缓存、手填单价，并从库核对百分比和模型级别）；带价格副本时可省略')
    ap.add_argument('--prices', help='LiteLLM 原始价格表：可选，用来核对价格缓存里用到的条目')
    ap.add_argument('--out', default=os.path.join(HERE, '..', '..', 'evidence', 'build-2', 'verify-dashboard.json'))
    args = ap.parse_args()
    sys.stdout.reconfigure(encoding='utf-8')
    with open(args.data, encoding='utf-8') as f:
        data = json.load(f)
    # 读 TokenDock 这次实际用的那份价格表（下载的缓存或内置表）和手填单价（第 04 轮方案 2.5；审查第 2 轮第 6 条）。
    # 真机核对导出时存了一份副本（复审第 2 条：核对时目录里的价格可能已经变了）；没有副本时读 --data-dir 里现在的。
    source = data['pricing']['source']
    bundled = os.path.join(HERE, '..', 'src', 'core', 'pricing', 'bundled-prices.json')
    snap = data.get('priceSnapshot')
    if snap is not None:
        cache_file = os.path.join(os.path.dirname(os.path.abspath(args.data)), snap['cacheFile']) if snap.get('cacheFile') else bundled
        overrides = {o['model']: {f: o[f] for f in ('input', 'output', 'cacheRead', 'cacheWrite', 'cacheWrite1h')} for o in snap.get('overrides', [])}
    elif args.data_dir:
        cache_file = os.path.join(args.data_dir, 'pricing-cache.json') if source == 'litellm' else bundled
        overrides = read_overrides(os.path.join(args.data_dir, 'tokendock.db'))
    else:
        sys.exit('导出文件里没有价格副本：用 --data-dir 指定 TokenDock 的数据目录')
    with open(cache_file, encoding='utf-8') as f:
        catalog = Prices.from_cache(json.load(f))
    with open(os.path.join(os.path.dirname(bundled), 'extra-prices.json'), encoding='utf-8') as f:
        extra = Prices.from_cache(json.load(f))
    size = len(catalog)
    prices = Prices(catalog, overrides).add_extra(extra)
    print(f'价格表：{"下载的缓存" if source == "litellm" else "内置表"} {size} 个模型，手填 {len(overrides)} 个')
    ov_app = data['overview']
    gen = int(dt.datetime.fromisoformat(ov_app['generatedAt'].replace('Z', '+00:00')).timestamp() * 1000)
    hi_cut, lo_cut = data['exportedAt'], gen - LAG_MS

    claude_root = os.environ.get('CLAUDE_CONFIG_DIR') or os.path.join(HOME, '.claude')
    codex_root = os.environ.get('CODEX_HOME') or os.path.join(HOME, '.codex')
    events = claude_events(claude_root, hi_cut) + codex_events(codex_root, hi_cut) + antigravity_events([os.path.join(HOME, '.gemini', d, 'conversations') for d in ('antigravity', 'antigravity-acp', 'antigravity-cli')], hi_cut) \
        + zed_events(zed_threads_file(), hi_cut) + dsh_events(dsh_sessions_dir(), hi_cut) \
        + grok_events(os.environ['GROK_HOME'] if os.path.isabs(os.environ.get('GROK_HOME', '')) else os.path.join(HOME, '.grok'), hi_cut)
    costs = [prices.cost(e) for e in events]
    lo_sel = [(e, c) for e, c in zip(events, costs) if e.ts < lo_cut]
    lo_ev, lo_cs = [e for e, _ in lo_sel], [c for _, c in lo_sel]
    print(f'读到 {len(events)} 次用量（Claude {sum(e.tool == "claude" for e in events)}、GPT {sum(e.tool == "codex" for e in events)}、Gemini {sum(e.tool == "antigravity" for e in events)}、Zed {sum(e.tool == "zed" for e in events)}）')

    # 1) 价格页
    bad = price_row_errors(data['pricing'], prices, events, lo_cut)
    check('价格页：按厂商和模型合计的用量、来源（手填 / 价格表 / 没单价）、配到的条目、单价、长上下文门槛都对', not bad, bad or {'模型数': len(data['pricing']['rows']), '手填': sorted(overrides)})

    # 1b) 价格缓存里用到的条目和 LiteLLM 原始表逐项一致（核对缓存的裁剪）
    if args.prices and source == 'litellm':
        with open(args.prices, encoding='utf-8') as f:
            raw = Prices.from_raw(json.load(f))
        diff_keys = []
        for row in data['pricing']['rows']:
            k = row['matchedKey']
            # 直接比字典：0 和 0.0 是同一个价（复审第 3 条）
            if k and not k.startswith(EXTRA) and catalog.get(k) != raw.get(k):
                diff_keys.append(k)
        check('价格缓存里用到的条目和 LiteLLM 原始价格表一致（裁剪没丢没改）', not diff_keys, diff_keys or {'条目数': sum(1 for r in data['pricing']['rows'] if r['matchedKey'])})

    # 2) 概览
    today = local(gen).date()
    model_key = model_id if 'unknownTokens' in ov_app['totalCost'] else lambda e: e.model
    L, H = overview(lo_ev, lo_cs, today, model_key), overview(events, costs, today, model_key)
    check('概览 · 总 token', within(ov_app['totalTokens'], L['totalTokens'], H['totalTokens']), [ov_app['totalTokens'], L['totalTokens'], H['totalTokens']])
    missing = sorted(unpriced_for_export(H['unpriced'], ov_app['totalCost']))
    check('概览 · 总费用和没单价的模型', within(ov_app['totalCost']['usd'], L['totalCost'], H['totalCost']) and ov_app['totalCost']['unpricedModels'] == missing,
          [ov_app['totalCost'], L['totalCost'], H['totalCost'], missing])
    for k in ('messages', 'activeDays', 'currentStreakDays'):
        check(f'概览 · {k}', within(ov_app[k], L[k], H[k]), [ov_app[k], L[k], H[k]])
    check('概览 · 活跃时长（分钟，允许差 1）', min(L['activeMinutes'], H['activeMinutes']) - 1 <= ov_app['activeMinutes'] <= max(L['activeMinutes'], H['activeMinutes']) + 1, [ov_app['activeMinutes'], L['activeMinutes'], H['activeMinutes']])
    peak = ov_app['peakDay']
    check('概览 · 峰值日', peak and [peak['date'], peak['tokens']] == list(H['peakDay']), [peak, H['peakDay']])
    check('概览 · 最常用模型', ov_app['topModel']['model'] == H['topModel'], [ov_app['topModel'], H['topModel']])
    heat_bad = [h for h in ov_app['heatmap'] if h['date'] not in H['heatmap']
                or not within(h['tokens'], L['heatmap'][h['date']][0], H['heatmap'][h['date']][0])
                or not within(h['costUsd'], L['heatmap'][h['date']][1], H['heatmap'][h['date']][1])]
    check('概览 · 热力图每一天的 token 和费用（过完的日子一模一样）', not heat_bad and len(ov_app['heatmap']) == len(H['heatmap']), {'天数': [len(ov_app['heatmap']), len(H['heatmap'])], '对不上': heat_bad[:5]})
    compare_tots('概览 · 按工具（token、费用、没单价的模型）', ov_app['byTool'], L['byTool'], H['byTool'])
    compare_tots('概览 · 按模型（token、费用、没单价的模型）', ov_app['byModel'], L['byModel'], H['byModel'])

    # 2b) 新导出可能只含部分范围，旧导出不需要这些字段或数据库。
    if 'share' in data or 'modelTiers' in ov_app:
        if args.data_dir:
            usage = read_usage(os.path.join(args.data_dir, 'tokendock.db'), hi_cut)
            priced = [prices.cost(e) for e in usage]
            early = [e for e in usage if e.ts < lo_cut]
            early_costs = [c for e, c in zip(usage, priced) if e.ts < lo_cut]
            check_share_and_tiers(data, prices, early, early_costs, usage, priced)
        else:
            check_share_and_tiers(data, prices, lo_ev, lo_cs, events, costs)

    # 3) 趋势
    first_day = local(min(e.ts for e in events)).date()
    t_today = local(hi_cut).date()
    for key, t_app in data['trends'].items():
        q = t_app['query']
        TL = trend(lo_ev, lo_cs, q['groupBy'], q['range'], t_today, first_day, model_key)
        TH = trend(events, costs, q['groupBy'], q['range'], t_today, first_day, model_key)
        compare_tots(f'趋势 {key} · 图例（每组 token、费用）', t_app['series'], TL['series'], TH['series'])
        rows = t_app['bars']
        fields = ('totalTokens', 'costUsd')
        bad = []
        starts = [r['start'] for r in rows]
        expected_starts = list(TH['buckets'])
        if starts != expected_starts:
            bad.append({'TokenDock 的分桶': starts[:1] + starts[-1:] + [len(starts)],
                        '核对': expected_starts[:1] + expected_starts[-1:] + [len(expected_starts)]})
        if t_app['granularity'] != TH['granularity']:
            bad.append({'TokenDock 的粒度': t_app['granularity'], '核对': TH['granularity']})
        for r in rows:
            l, h = TL['buckets'].get(r['start']), TH['buckets'].get(r['start'])
            if h is None:
                continue
            wrong = [f for f in fields if not within(r[f], l[f], h[f])]
            ser = r['bySeries'].keys() | l['bySeries'].keys() | h['bySeries'].keys()
            if any(not within(r['bySeries'].get(s, 0), l['bySeries'].get(s, 0), h['bySeries'].get(s, 0)) for s in ser):
                wrong.append('bySeries')
            series_costs = r.get('costBySeries')
            hi_costs, lo_costs = h['costBySeries'], l['costBySeries']
            if series_costs is None or series_costs.keys() != r['bySeries'].keys() or any(
                s not in hi_costs or not series_cost_within(cost, lo_costs.get(s), hi_costs[s])
                for s, cost in series_costs.items()
            ):
                wrong.append('costBySeries')
            if wrong:
                bad.append({'start': r['start'], '字段': wrong, 'TokenDock': {f: r.get(f) for f in wrong}, '核对': {f: h[f] for f in wrong}})
        check(f'趋势 {key} · 每桶的用量和费用总计与分组', not bad, bad[:4] or {'桶数': len(rows)})

    # 4) 手算三个模型，和上面逐次相乘的结果核对
    hand = []
    for model in ('claude-opus-5-5', 'gpt-6.2-sol', 'gemini-3.8-flash-n'):
        app_item = next((i for i in ov_app['byModel'] if i['id'] == model), None)
        usd, parts = hand_cost(prices, events, model)
        keys = sorted({part['配到'] for part in parts if part['配到']})
        lo_usd = sum(c for e, c in zip(lo_ev, lo_cs) if e.model == model and c is not None)
        hand.append({'模型': model, '配到': ', '.join(keys) or None, '分组': parts,
                     '手算费用': round(usd, 6) if usd is not None else None, 'TokenDock': app_item and app_item['costUsd']})
        check(f'手算 {model} 的费用', app_item is not None and within(app_item['costUsd'], lo_usd, usd), hand[-1])

    passed = sum(r['pass'] for r in results)
    with open(args.out, 'w', encoding='utf-8') as f:
        json.dump({'ranAt': dt.datetime.now().isoformat(timespec='seconds'), 'data': os.path.basename(args.data), 'events': len(events),
                   'pass': passed, 'total': len(results), 'results': results, 'hand': hand}, f, ensure_ascii=False, indent=1, default=str)
    print(f'\n{passed}/{len(results)} 通过')
    sys.exit(0 if passed == len(results) else 1)


# ---------- 自测（不碰真实数据） ----------

def self_test():
    sys.stdout.reconfigure(encoding='utf-8')
    failures = []

    def expect(name, got, want):
        if got != want:
            failures.append(f'{name}：算出 {got}，应为 {want}')

    def vint(n):
        out = bytearray()
        while True:
            b = n & 0x7F
            n >>= 7
            out.append(b | (0x80 if n else 0))
            if not n:
                return bytes(out)

    field = lambda f, v: vint(f << 3) + vint(v)
    blob = lambda f, b: vint(f << 3 | 2) + vint(len(b)) + b
    usage = field(1, 1318) + field(2, 1000) + field(3, 300) + field(5, 4000) + field(9, 100) + field(10, 200)
    meta = blob(1, field(1, 1795600000) + field(2, 5)) + blob(4, b'\x01\x02') + field(7, 15) + blob(9, usage)
    gen = blob(1, blob(4, field(1, 1318)) + blob(19, b'gemini-3.8-flash-n') + blob(20, b'skip me'))
    with tempfile.TemporaryDirectory() as tmp:
        con = sqlite3.connect(os.path.join(tmp, 'c1.db'))
        con.execute('CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, metadata BLOB)')
        con.execute('CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB, size INTEGER)')
        con.executemany('INSERT INTO steps (step_type, metadata) VALUES (?, ?)', [(15, meta), (15, blob(1, field(1, 1795600100))), (3, meta)])
        con.execute('INSERT INTO gen_metadata (data, size) VALUES (?, 0)', (gen,))
        con.commit()
        con.close()
        evs = antigravity_events([tmp], 10 ** 15)
    expect('Antigravity：只算带用量的 step 15', len(evs), 1)
    e = evs[0]
    expect('Antigravity：字段（时间、模型、未缓存、缓存读、输出）', (e.ts, e.model, e.unc, e.rd, e.out), (1795600000000, 'gemini-3.8-flash-n', 1000, 4000, 300))
    expect('Antigravity：总 token = 2 + 5 + 3', e.tokens, 5300)

    # ACP：用量没有模型编号，按 last_step_index + 1 配名字；两个目录都读
    kv = lambda k, v: blob(20, blob(1, k) + blob(2, v))
    acp_usage = field(2, 10) + field(3, 1)
    acp_gen = lambda step, name: blob(1, blob(4, field(2, 1)) + blob(19, name) + kv(b'model_enum', b'MODEL_X') + kv(b'last_step_index', step))
    with tempfile.TemporaryDirectory() as tmp:
        for sub in ('a', 'b'):
            os.mkdir(os.path.join(tmp, sub))
        con = sqlite3.connect(os.path.join(tmp, 'b', 'acp.db'))
        con.execute('CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, metadata BLOB)')
        con.execute('CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB, size INTEGER)')
        con.executemany('INSERT INTO steps (idx, step_type, metadata) VALUES (?, 15, ?)',
                        [(i, blob(1, field(1, 1795600000 + i)) + blob(9, acp_usage)) for i in (1, 3, 5)])
        con.executemany('INSERT INTO gen_metadata (data, size) VALUES (?, 0)', [(acp_gen(b'0', b'gemini-4-neon'),), (acp_gen(b'2', b'gemini-4-carbon'),)])
        con.commit()
        con.close()
        shutil.copy(os.path.join(tmp, 'b', 'acp.db'), os.path.join(tmp, 'a', 'acp.db'))  # 同一会话在两个目录
        shutil.copy(os.path.join(tmp, 'b', 'acp.db'), os.path.join(tmp, 'b', 'only-b.db'))  # 只在第二个目录的会话，步骤序号相同
        open(os.path.join(tmp, 'a', 'empty.db'), 'wb').close()  # 刚建的空库
        evs = antigravity_events([os.path.join(tmp, 'a'), os.path.join(tmp, 'b'), os.path.join(tmp, 'missing')], 10 ** 15)
    expect('Antigravity ACP：按步骤序号配模型名，两个目录的同一会话只算一次，空库跳过', sorted((e.ts, e.model) for e in evs),
           sorted([(1795600001000, 'gemini-4-neon'), (1795600003000, 'gemini-4-carbon'), (1795600005000, 'gemini-model-0')] * 2))

    # Zed：累计用量优先，没有时取各轮之和；时间截到毫秒；模型名带提供方（zed.dev 除外）
    with tempfile.TemporaryDirectory() as tmp:
        path = os.path.join(tmp, 'threads.db')
        con = sqlite3.connect(path)
        con.execute('CREATE TABLE threads (id TEXT PRIMARY KEY, summary TEXT, updated_at TEXT, data_type TEXT, data BLOB)')
        rows = [
            ('a', '2026-08-16T11:25:39.361290900+00:00', {'model': {'provider': 'deepseek', 'model': 'deepseek-v4-flash'},
                                                         'cumulative_token_usage': {'input_tokens': 400, 'output_tokens': 20, 'cache_read_input_tokens': 5}}),
            ('b', '2026-03-18T13:28:26Z', {'model': {'provider': 'zed.dev', 'model': 'claude-sonnet-4-6'}, 'cumulative_token_usage': {},
                                           'request_token_usage': {'x': {'input_tokens': 100, 'output_tokens': 5, 'cache_creation_input_tokens': 7}, 'y': {'input_tokens': 200}}}),
            ('c', '2026-03-18T13:28:26Z', {'model': {'provider': 'zed.dev', 'model': 'gpt-5.5'}}),
        ]
        con.executemany("INSERT INTO threads VALUES (?, '', ?, 'json', ?)", [(i, t, json.dumps(j).encode()) for i, t, j in rows])
        con.execute("INSERT INTO threads VALUES ('bad', '', '2026-03-18T13:28:26Z', 'json', X'00')")
        con.commit()
        con.close()
        evs = zed_events(path, 10 ** 15)
    expect('Zed：每个对话一笔（没用量和解不开的跳过）', sorted((e.ts, e.model, e.unc, e.w5, e.rd, e.out) for e in evs), [
        (1773840506000, 'claude-sonnet-4-6', 300, 7, 0, 5),
        (1786879539361, 'deepseek/deepseek-v4-flash', 400, 0, 5, 20),
    ])
    expect('Zed：没有对话库', zed_events(os.path.join(tempfile.gettempdir(), 'no-such-zed', 'threads.db'), 10 ** 15), [])

    with tempfile.TemporaryDirectory() as d:
        sdir = os.path.join(d, '--ws--', 'session-1')
        os.makedirs(sdir)
        with open(os.path.join(sdir, 'session.v4.jsonl'), 'w', encoding='utf-8') as f:
            f.write(json.dumps({'type': 'session', 'id': 'session-1', 'createdAt': 1798283983000}) + '\n')
            f.write(json.dumps({'type': 'assistant/message', 'seq': 10, 'time': 1798284373241, 'data': {
                'message': {'id': 'm1', 'source': {'model': 'deepseek/deepseek-v4.1-flash'}},
                'usage': {'inputTokens': 300, 'cacheReadTokens': 2000, 'outputTokens': 50},
            }}) + '\n')
        fork = os.path.join(d, '--ws--', 'session-2')
        os.makedirs(fork)
        with open(os.path.join(sdir, 'session.v4.jsonl'), encoding='utf-8') as f:
            copied = f.read().splitlines()[1]
        with open(os.path.join(fork, 'session.v4.jsonl'), 'w', encoding='utf-8') as f:
            f.write(json.dumps({'type': 'session', 'id': 'session-2', 'isSeeded': True}) + '\n' + copied + '\n')
        devs = dsh_events(d, 10 ** 15)
    expect('DSH：读出模型和各项 token 并归 DeepSeek，分叉会话的历史副本不重复算', ([(e.ts, e.model, e.unc, e.rd, e.out) for e in devs], tool_id(devs[0])),
           ([(1798284373241, 'deepseek/deepseek-v4.1-flash', 300, 2000, 50)], 'deepseek'))

    with tempfile.TemporaryDirectory() as d:
        def write(path, text):
            os.makedirs(os.path.dirname(os.path.join(d, path)), exist_ok=True)
            with open(os.path.join(d, path), 'w', encoding='utf-8') as f:
                f.write(text)
        t = lambda tid, end, n: {'turnId': tid, 'endedAt': end, 'modelUsage': {'default': {'inputTokens': n, 'cachedReadTokens': 10, 'cacheCreationTokens': 0, 'outputTokens': 1}}}
        first, child = t('t1', '2026-12-28T05:00:00.123456789+00:00', 100), t('usage:s2:0', '2026-12-28T05:01:00Z', 50)
        write('agent-host/sessions/s1/usage.json', json.dumps({'turns': [first, child]}))
        write('agent-host/sessions/s1/meta.json', '{"createdAtMs": 0}')
        write('agent-host/sessions/s2/usage.json', json.dumps({'turns': [first, t('t2', '2026-12-28T05:00:59Z', 50)]}))
        write('agent-host/sessions/s3/usage.json', json.dumps({'turns': [t('usage:s4:0', '2026-12-28T05:02:00Z', 60), {'turnId': 't3', 'endedAt': '2026-12-28T05:02:00Z'}]}))
        write('agent-host/sessions/s4/usage.json', '')
        write('agent-host/sessions/s5/usage.json', json.dumps({'turns': [t('usage:s6:0', '2026-12-28T05:03:00Z', 70), t('usage:s6:1', '2026-12-28T05:04:00Z', 80)]}))
        write('agent-host/sessions/s6/usage.json', json.dumps({'turns': [t('t6', '2026-12-28T05:02:59Z', 70)]}))
        write('agent-host-daemon/daemon.log', '2026-12-28T06:00:00.250Z DEBUG Setting token details for client token ring meta={modelName: "grok-4.7", usedTokens: 33, maxTokens: 9, inputTokens: 30, outputTokens: 3, cacheReadTokens: 20, cacheWriteTokens: 0}\n')
        gevs = grok_events(d, 10 ** 15)
    expect('Grok Build：命令行版按轮次去重、子代理不重复算，桌面版读日志', sorted((e.ts % 86400000, e.model, e.unc, e.rd, e.out) for e in gevs),
           [(18000123, 'grok-default', 90, 10, 1), (18059000, 'grok-default', 40, 10, 1), (18120000, 'grok-default', 50, 10, 1),
            (18180000, 'grok-default', 60, 10, 1), (18240000, 'grok-default', 70, 10, 1), (21600250, 'grok-4.7', 10, 20, 3)])

    expect('Claude Code 里的 DeepSeek 用量归 DeepSeek', tool_id(Ev('claude', 'deepseek-v4-flash', 0, 10, 0, 0, 0, 0)), 'deepseek')

    raw = {
        'vertex_ai/gemini-3-pro-preview': {'input_cost_per_token': 2e-6, 'output_cost_per_token': 12e-6},
        'vertex_ai/claude-3-5-sonnet': {'input_cost_per_token': 3e-6, 'output_cost_per_token': 15e-6},
        'vertex_ai/meta/llama-3.1-405b-instruct-maas': {'input_cost_per_token': 5e-6, 'output_cost_per_token': 16e-6},
        'vertex_ai/deepseek-ai/deepseek-v4.1-flash-maas': {'input_cost_per_token': 3e-7, 'output_cost_per_token': 1.2e-6},
        'gemini/nano-banana-pro-preview': {'input_cost_per_token': 2e-6, 'output_cost_per_token': 12e-6},
        'gemini/genie-4': {'input_cost_per_token': 1.5e-6, 'output_cost_per_token': 9e-6},
        'claude-fable-5-2': {'input_cost_per_token': 8e-6, 'output_cost_per_token': 40e-6},
        'openrouter/anthropic/claude-fable-5.2': {'input_cost_per_token': 9e-6, 'output_cost_per_token': 45e-6},
        'gemini/gemini-exp-1206': {'input_cost_per_token': 0, 'output_cost_per_token': 0},
        'gemini-exp-1206': {'input_cost_per_token': 3e-7, 'output_cost_per_token': 2.5e-6},
        'mistral/codestral-latest': {'input_cost_per_token': 3e-7, 'output_cost_per_token': 9e-7},
        'reseller/gpt-reserve': {'input_cost_per_token': 5e-7, 'output_cost_per_token': 1.5e-6},
        'claude-x': {'input_cost_per_token': 4e-6, 'output_cost_per_token': 2e-5, 'cache_read_input_token_cost': 2e-7, 'cache_creation_input_token_cost': 5e-6, 'cache_creation_input_token_cost_above_1hr': 8e-6},
        'gpt-x': {'input_cost_per_token': 2e-6, 'output_cost_per_token': 1e-5, 'cache_read_input_token_cost': 1e-7,
                  'input_cost_per_token_above_272k_tokens': 4e-6, 'output_cost_per_token_above_272k_tokens': 1.5e-5},
        'gemini/gemini-y': {'input_cost_per_token': 1e-6, 'output_cost_per_token': 4e-6},
        'openai/gemini-y': {'input_cost_per_token': 3e-6, 'output_cost_per_token': 5e-6},
        'deepseek/deepseek-r1': {'input_cost_per_token': 2e-6, 'output_cost_per_token': 4e-6,
                                 'input_cost_per_token_above_1k_tokens': 3e-6, 'output_cost_per_token_above_1k_tokens': 6e-6},
        'anthropic/glm-5': {'input_cost_per_token': 1e-6, 'output_cost_per_token': 2e-6},
        'gemini/gemini-helium': {'input_cost_per_token': 1.5e-6, 'output_cost_per_token': 7.5e-6, 'cache_read_input_token_cost': 7.5e-8},
        'gemini/gemini-4-helium': {'alias_of': 'gemini/gemini-helium'},
        'gpt-5.6-luna': {'input_cost_per_token': 2e-7, 'output_cost_per_token': 1.2e-6, 'cache_read_input_token_cost': 2e-8},
        'deepseek/deepseek-v4-flash': {'input_cost_per_token': 3e-7, 'output_cost_per_token': 1.2e-6, 'cache_read_input_token_cost': 6e-9},
        'dashscope/deepseek-v4.1-flash': {'input_cost_per_token': 3e-7, 'output_cost_per_token': 1.2e-6},
        'tencent/deepseek-v4.1-flash-1017': {'input_cost_per_token': 3e-7, 'output_cost_per_token': 1.2e-6},
        'tencent/deepseek-v4-pro-202606': {'input_cost_per_token': 1.32e-6, 'output_cost_per_token': 3.96e-6},
        'deepseek-proxy/deepseek-v4-pro-202606': {'input_cost_per_token': 1.32e-6, 'output_cost_per_token': 3.96e-6},
        'alias-cycle-a': {'alias_of': 'alias-cycle-b'},
        'alias-cycle-b': {'alias_of': 'alias-cycle-a'},
        'alias-missing': {'alias_of': 'no-such-model'},
        'alias-sample': {'alias_of': 'sample_spec'},
        'sample_spec': {'input_cost_per_token': 1, 'output_cost_per_token': 1},
    }
    p = Prices(Prices.from_raw(raw))
    for name, key, inp, out in [
        ('vertex_ai/gemini-3-pro-preview', 'vertex_ai/gemini-3-pro-preview', 2e-6, 12e-6),
        ('vertex_ai/gemini-3-pro-preview-high', 'vertex_ai/gemini-3-pro-preview', 2e-6, 12e-6),
        ('vertex_ai/claude-3-5-sonnet', 'vertex_ai/claude-3-5-sonnet', 3e-6, 15e-6),
        ('vertex_ai/claude-3-5-sonnet-20241022', 'vertex_ai/claude-3-5-sonnet', 3e-6, 15e-6),
        ('vertex_ai/meta/llama-3.1-405b-instruct-maas', 'vertex_ai/meta/llama-3.1-405b-instruct-maas', 5e-6, 16e-6),
        ('vertex_ai/deepseek-ai/deepseek-v4.1-flash-maas', 'vertex_ai/deepseek-ai/deepseek-v4.1-flash-maas', 3e-7, 1.2e-6),
        ('nano-banana-pro-preview', 'gemini/nano-banana-pro-preview', 2e-6, 12e-6),
        ('genie-4', 'gemini/genie-4', 1.5e-6, 9e-6),
        ('openrouter/anthropic/claude-fable-5.2', 'claude-fable-5-2', 8e-6, 40e-6),
        ('gemini/gemini-exp-1206', 'gemini/gemini-exp-1206', 0, 0),
        ('codestral-latest', 'mistral/codestral-latest', 3e-7, 9e-7),
    ]:
        rates = p.rates(name, False)
        expect('查价 ' + name, (p.key(name), rates and rates[:2]), (key, (inp, out)))
    expect('去后缀和别名都先于第三方完整名',
           [p.key(m) for m in ('openai/gemini-y', 'Claude-Fable-5.2-preview', 'RESELLER/GPT-RESERVE')],
           ['gemini/gemini-y', 'claude-fable-5-2', 'gpt-5.6-luna'])
    for model in ('openai/google/genie-4', 'deepseek/google/genie-4'):
        expect(model + ' 按模型名归 Gemini', (model_vendor(model), p.key(model)), ('gemini', 'gemini/genie-4'))
    expect('只有模型名里的 deepseek 优先，提供方按厂商表顺序匹配',
           [model_vendor(m) for m in ('google/gemini-deepseek', 'deepseek/google/some-model', 'openai/google/some-model')],
           ['deepseek', 'gemini', 'codex'])
    expect('LiteLLM alias_of 继承目标单价，循环/悬空/sample_spec 别名被跳过',
           (p.key('gemini-4-helium'), round(p.cost(Ev('antigravity', 'gemini-4-helium', 0, 1000, 0, 0, 1000, 1000)), 12),
            'alias-cycle-a' in p.cat, 'alias-missing' in p.cat, 'alias-sample' in p.cat),
           ('gemini/gemini-4-helium', round(1000 * 1.5e-6 + 1000 * 7.5e-8 + 1000 * 7.5e-6, 12), False, False, False))
    expect('gpt-reserve 兜底匹配到 gpt-5.6-luna 单价',
           (p.key('gpt-reserve'), round(p.cost(Ev('codex', 'gpt-reserve', 0, 1000, 0, 0, 1000, 1000)), 12)),
           ('gpt-5.6-luna', round(1000 * 2e-7 + 1000 * 2e-8 + 1000 * 1.2e-6, 12)))
    expect('deepseek-v4.1-flash-fast 按 Flash 估算', p.key('deepseek/deepseek-v4.1-flash-fast'), 'deepseek/deepseek-v4-flash')
    expect('deepseek-v4.1-flash 兜底匹配到 deepseek/deepseek-v4-flash 单价',
           (p.key('deepseek/deepseek-v4.1-flash'), p.key('deepseek-v4.1-flash')),
           ('deepseek/deepseek-v4-flash', 'deepseek/deepseek-v4-flash'))
    expect('Claude Code 和 Zed 的 DeepSeek 都按厂商查阶梯价',
           [p.cost(Ev(tool, 'deepseek-r1', 0, 2000, 0, 0, 0, 0)) for tool in ('claude', 'zed')], [2000 * 3e-6] * 2)
    mixed = [Ev(tool, 'gemini-y', 0, tokens, 0, 0, 0, 0) for tool, tokens in (('claude', 10), ('antigravity', 20), ('codex', 40))]
    expect('同一个模型不管从哪个客户端来都是同一个单价', hand_cost(p, mixed, 'gemini-y')[0], 70 * 1e-6)

    # 和 main() 的价格页核对共用同一入口。两条 DeepSeek 用量只对应一行，GLM 不补 anthropic/。
    model = 'deepseek-v4.9-unpriced'
    used = [Ev('claude', model, 0, 20, 0, 0, 0, 0), Ev('zed', model, 0, 30, 0, 0, 0, 0),
            Ev('claude', 'glm-5', 0, 10, 0, 0, 0, 0), Ev('claude', 'gemini-y', 0, 100, 0, 0, 0, 0)]
    missing = {'source': 'missing', 'matchedKey': None, 'per1M': None, 'longContext': None}
    merged = dict(missing, tool='deepseek', model=model, tokens=50)
    other = dict(missing, tool='glm', model='glm-5', tokens=10)
    gemini = {'tool': 'gemini', 'model': 'gemini-y', 'tokens': 100, 'source': 'litellm', 'matchedKey': 'gemini/gemini-y',
              'per1M': {'input': 1, 'output': 4}, 'longContext': None}

    def row_errors(rows):
        return price_row_errors({'source': 'litellm', 'rows': rows}, p, used, 1)

    expect('价格页：合并后的 DeepSeek 和 GLM 缺价，Gemini 按 gemini/ 匹配', row_errors([merged, other, gemini]), [])
    expect('价格页：同厂商同名模型不能重复', bool(row_errors([merged, merged, other, gemini])), True)
    expect('价格页：合并行不能漏算 Zed 的用量', bool(row_errors([dict(merged, tokens=20), other, gemini])), True)
    expect('价格页：Gemini 不能漏掉前缀价', bool(row_errors([merged, other, {**gemini, **missing}])), True)

    part = lambda lo, hi, inp, out: {'range': [lo, hi], 'input_cost_per_token': inp, 'output_cost_per_token': out}
    pt = Prices(Prices.from_raw({'search-x': {'tiered_pricing': [{'input_cost_per_query': 1}]}, 'dashscope/qwen-t': {'tiered_pricing': [part(0, 32000.0, 1e-6, 2e-6), part(32000.0, 128000.0, 2e-6, 4e-6), part(128000.0, 256000.0, 4e-6, 8e-6)]},
                                 'minimax/MiniMax-A': {'input_cost_per_token': 1e-6, 'output_cost_per_token': 1e-6}}))
    pt.add_extra({k: dict(input=9e-6, output=9e-6, cacheRead=None, cacheWrite=None, cacheWrite1h=None, long=None) for k in ('minimax/minimax-a', 'minimax/MiniMax-B')})
    expect('分段单价：第一段是基础价，超过 32K 按第二段', [round(pt.cost(Ev('zed', 'qwen-t', 0, n, 0, 0, 0, 0)), 9) for n in (32_000, 40_000)], [0.032, 0.08])
    expect('补充表只补缺的，价格表有的不动', [pt.key('minimax-a'), pt.key('minimax/minimax-b')], ['minimax/MiniMax-A', 'models.dev/minimax/MiniMax-B'])
    mini = Prices(Prices.from_raw({'MiniMax-M4': {'input_cost_per_token': 2e-6, 'output_cost_per_token': 4e-6}}))
    mini.add_extra({'minimax/MiniMax-M4': dict(input=8e-7, output=3.1e-6, cacheRead=None, cacheWrite=None, cacheWrite1h=None, long=None)})
    expect('LiteLLM 裸名优先于带官方前缀的补充价',
           (mini.key('minimax/MiniMax-M4'), mini.rates('minimax/MiniMax-M4', False)[0]), ('MiniMax-M4', 2e-6))
    base = {'input_cost_per_token': 1e-6, 'output_cost_per_token': 2e-6}
    exact = Prices(Prices.from_raw({'dashscope/qwen3-max': base, 'claude-test-5.2': base, 'claude-test-5-2-preview': base}))
    exact.add_extra({k: dict(input=5e-6, output=9e-6, cacheRead=None, cacheWrite=None, cacheWrite1h=None, long=None)
                     for k in ('dashscope/qwen3-max-thinking', 'anthropic/claude-test-5.2-preview')})
    for model in ('dashscope/qwen3-max-thinking', 'qwen3-max-thinking', 'openrouter/qwen/qwen3-max-thinking'):
        expect(model + ' 精确补充价优先于去后缀后的基础价',
               (exact.key(model), exact.rates(model, False)[0]), ('models.dev/dashscope/qwen3-max-thinking', 5e-6))
    expect('Claude 版本号换横线后的同名裸名仍优先于补充价', exact.key('anthropic/claude-test-5.2-preview'), 'claude-test-5-2-preview')

    # 高峰低谷：2026-12-21 是周一
    def ds(*when):
        ts = int(dt.datetime(*when, tzinfo=dt.timezone.utc).timestamp() * 1000)
        return Ev('dsh', 'deepseek/deepseek-v4.1-flash', ts, 1_000_000, 0, 0, 0, 0)
    peak_times = [(2026, 12, 21, 1), (2026, 12, 21, 3, 59), (2026, 12, 21, 4), (2026, 12, 21, 6), (2026, 12, 21, 10), (2026, 12, 26, 6), (2026, 8, 16, 15, 59)]
    expect('DeepSeek 高峰按价格表、低谷减半，分时段以前都按价格表', [round(p.cost(ds(*t)), 9) for t in peak_times], [0.3, 0.3, 0.15, 0.3, 0.15, 0.15, 0.3])
    peak, low = ds(2026, 12, 21, 1).ts, ds(2026, 12, 21, 4).ts
    for relay in ('dashscope/deepseek-v4.1-flash', 'tencent/deepseek-v4.1-flash-1017',
                  'dashscope/deepseek-v4.1-flash-high', 'dashscope/deepseek-v4.1-flash-thinking',
                  'tencent/deepseek-v4.1-flash-1017-high', 'deepseek-v4.1-flash-high'):
        expect(relay + ' 优先按别名配到官方 Flash，低谷减半',
               (p.key(relay), p.rates(relay, False, low)[0]), ('deepseek/deepseek-v4-flash', 1.5e-7))
    for model, low_rate in [
        ('deepseek/deepseek-prover-v2', 1e-6), ('deepseek-flashlight', 1e-6),
        ('deepseek-flash', 5e-7), ('deepseek/deepseek-flash-latest', 5e-7),
        ('deepseek-pro.1', 5e-7), ('deepseek-v4-pro', 5e-7),
    ]:
        single = Prices(Prices.from_raw({model: base}))
        expect(model + ' 的高峰和低谷单价',
               (single.key(model), single.rates(model, False, peak)[0], single.rates(model, False, low)[0]), (model, 1e-6, low_rate))
    for hosted in ('tencent/deepseek-v4-pro-202606', 'deepseek-proxy/deepseek-v4-pro-202606'):
        expect(hosted + ' 只有第三方托管价时使用完整条目，高峰和低谷单价相同',
               (p.key(hosted), p.rates(hosted, False, peak)[0], p.rates(hosted, False, low)[0]), (hosted, 1.32e-6, 1.32e-6))
    expect('厂商只看模型名，认不出才看提供方和客户端', [tool_id(Ev(t, m, 0, 0, 0, 0, 0, 0)) for t, m in (
        ('codex', 'claude-x'), ('zed', 'openai-compatible/Qwen3-Max'), ('zed', 'x-ai/some'), ('codex', 'internal'), ('antigravity', 'internal'), ('claude', 'internal'))],
        ['claude', 'qwen', 'grok', 'codex', 'gemini', 'other'])

    # 手填单价优先，没有长上下文阶梯（审查第 2 轮第 6 条）
    po = Prices(Prices.from_raw(raw), {'gpt-x': {'input': 4e-6, 'output': 2e-5, 'cacheRead': None, 'cacheWrite': None, 'cacheWrite1h': None}})
    expect('手填单价优先、没有阶梯', (round(po.cost(Ev('codex', 'gpt-x', 0, 300_000, 0, 0, 0, 10)), 12), po.tier('gpt-x')), (round(300_000 * 4e-6 + 10 * 2e-5, 12), None))
    # TokenDock 自己的价格缓存和原始表归一后一样
    cache = {'schemaVersion': 1, 'fetchedAt': 0, 'models': {'gpt-x': {'input': 2e-6, 'output': 1e-5, 'cacheRead': 1e-7, 'cacheWrite': None, 'cacheWrite1h': None, 'maxInputTokens': None,
             'longContext': {'threshold': 272_000, 'input': 4e-6, 'output': 1.5e-5, 'cacheRead': None, 'cacheWrite': None, 'cacheWrite1h': None}}}}
    expect('价格缓存和原始表归一后一样', Prices.from_cache(cache)['gpt-x'], Prices.from_raw(raw)['gpt-x'])
    zero_raw = {'free-x': {'input_cost_per_token': 0.0, 'output_cost_per_token': 0.0, 'cache_read_input_token_cost': 0.0}}
    zero_cache = {'models': {'free-x': {'input': 0, 'output': 0, 'cacheRead': 0, 'cacheWrite': None, 'cacheWrite1h': None, 'longContext': None}}}
    expect('单价 0 和 0.0 算一样', Prices.from_cache(zero_cache)['free-x'] == Prices.from_raw(zero_raw)['free-x'], True)
    expect('配单价：加前缀、去后缀', [p.key('gemini-y-tiered-high'), p.key('gpt-x-2026-01-01'), p.key('gpt-z')], ['gemini/gemini-y', 'gpt-x', None])
    c = p.cost(Ev('claude', 'claude-x', 0, 1000, 100, 10, 10000, 50))
    expect('Claude 费用（1 小时写有单价）', round(c, 12), round(1000 * 4e-6 + 100 * 5e-6 + 10 * 8e-6 + 10000 * 2e-7 + 50 * 2e-5, 12))
    short = p.cost(Ev('codex', 'gpt-x', 0, 200_000, 0, 0, 72_000, 10))
    long = p.cost(Ev('codex', 'gpt-x', 0, 200_000, 0, 0, 72_001, 10))
    expect('GPT 门槛以下用基础价（缓存写缺 → 输入价）', round(short, 12), round(200_000 * 2e-6 + 72_000 * 1e-7 + 10 * 1e-5, 12))
    expect('GPT 超过 272K 整次用阶梯价（阶梯缺缓存读 → 阶梯输入价）', round(long, 12), round(200_000 * 4e-6 + 72_001 * 4e-6 + 10 * 1.5e-5, 12))

    t0 = int(dt.datetime(2026, 11, 23, 9, 0).timestamp() * 1000)
    hour = 3_600_000
    evs = [Ev('claude', 'claude-x', t0, 10, 0, 0, 0, 0), Ev('claude', 'claude-x', t0 + hour, 30, 0, 0, 0, 0), Ev('codex', 'gpt-z', t0 + hour + 60_000, 5, 0, 0, 0, 0),
           Ev('claude', 'claude-x', t0 + 3 * hour, 20, 0, 0, 0, 0), Ev('claude', 'claude-x', t0 + 2 * 24 * hour, 7, 0, 0, 0, 0)]
    cs = [p.cost(x) for x in evs]
    today, first_day = dt.date(2026, 11, 25), dt.date(2026, 11, 23)
    tr = trend(evs, cs, 'tool', '90d', today, first_day)
    expect('90 天按日分桶', (tr['granularity'], len(tr['buckets']), next(iter(tr['buckets']))), ('day', 90, '2026-08-28'))
    row = tr['buckets']['2026-11-23']
    expect('同一天按工具汇总', (row['totalTokens'], row['bySeries']), (65, {'claude': 60, 'codex': 5}))
    expect('一部分没单价时只加有单价的', round(row['costUsd'], 12), round(60 * 4e-6, 12))
    expect('按工具分组保留未定价费用', row['costBySeries'], {'claude': row['costUsd'], 'codex': None})
    models = trend(evs, cs, 'model', '7d', today, first_day)
    expect('图例保留所有模型', sorted(models['series']), ['claude-x', 'gpt-z'])
    expect('按模型分桶保留所有用量和费用', models['buckets']['2026-11-23'], {
        'totalTokens': 65, 'costUsd': row['costUsd'], 'bySeries': {'claude-x': 60, 'gpt-z': 5},
        'costBySeries': {'claude-x': row['costUsd'], 'gpt-z': None},
    })
    expect('空桶费用为零且没有分组', models['buckets']['2026-11-24'], {
        'totalTokens': 0, 'costUsd': 0, 'bySeries': {}, 'costBySeries': {},
    })
    expect('系列费用区间允许 null -> 11 -> 24', series_cost_within(11, None, 24), True)
    expect('系列费用数值必须落在区间内',
           (series_cost_within(-1, None, 24), series_cost_within(25, None, 24)), (False, False))
    expect('系列费用在首笔定价前允许 null',
           (series_cost_within(None, None, 24), series_cost_within(None, 11, 24)), (True, False))
    expect('系列费用始终未定价时只能为 null',
           (series_cost_within(None, None, None), series_cost_within(0, None, None)), (True, False))
    # 一年：只算最近 365 个本地日，第一周里范围外的那几天不算
    old = Ev('claude', 'claude-x', int(dt.datetime(2025, 11, 24, 12).timestamp() * 1000), 99, 0, 0, 0, 0)
    year = trend([old] + evs, [p.cost(old)] + cs, 'tool', '1y', dt.date(2026, 11, 26), dt.date(2025, 11, 24))
    expect('一年按周，首周只计范围内的用量',
           (year['granularity'], next(iter(year['buckets'])), year['buckets']['2025-11-24']['totalTokens'], len(year['buckets'])),
           ('week', '2025-11-24', 0, 53))
    history = trend(evs, cs, 'tool', 'all', today, first_day)
    expect('全部按周，从最早一笔用量所在周开始',
           (history['granularity'], list(history['buckets']), history['buckets']['2026-11-23']['bySeries']),
           ('week', ['2026-11-23'], {'claude': 67, 'codex': 5}))
    midnight = int(dt.datetime(2026, 11, 25).timestamp() * 1000)
    boundary = [Ev('claude', 'claude-x', midnight - 1, 10, 0, 0, 0, 0),
                Ev('claude', 'claude-x', midnight, 20, 0, 0, 0, 0)]
    daily = trend(boundary, [p.cost(x) for x in boundary], 'tool', '30d', today, first_day)['buckets']
    expect('本地午夜两侧归入各自的日期',
           (daily['2026-11-24']['bySeries'], daily['2026-11-25']['bySeries']), ({'claude': 10}, {'claude': 20}))
    ov = overview(evs, cs, dt.date(2026, 11, 26))
    expect('概览：没单价的模型名单、连续天数（今天没用量从昨天数起）', (ov['unpriced'], ov['currentStreakDays'], ov['activeDays']), (['gpt-z'], 1, 2))

    # 百分比只读计费字段。昨天、今天零点和截止点各放一条，GPT 里混合定价和未定价模型。
    cutoff = midnight + hour
    with tempfile.TemporaryDirectory() as tmp:
        path = os.path.join(tmp, 'tokendock.db')
        con = sqlite3.connect(path)
        con.execute('CREATE TABLE usage_events (tool, model, ts, uncachedInput, cacheWrite5m, cacheWrite1h, cacheRead, output)')
        con.executemany('INSERT INTO usage_events VALUES (?, ?, ?, ?, 0, 0, 0, 0)', [
            ('claude', 'claude-x', midnight - 1, 10), ('claude', 'claude-x', midnight, 20),
            ('codex', 'gpt-x', midnight + 1, 40), ('zed', 'gpt-x-low', midnight + 2, 10),
            ('codex', 'gpt-z', midnight + 3, 30), ('codex', 'gpt-z', cutoff, 1000),
        ])
        con.commit()
        con.close()
        usage = read_usage(path, cutoff)
    costs = [p.cost(e) for e in usage]
    daily = share(usage, costs, '1d', today, True)
    expect('百分比从今天零点算起', (daily['from'], daily['totalTokens'], round(daily['totalCost'], 12)), ('2026-11-25', 100, 180e-6))
    expect('百分比全部从第一天算起', share(usage, costs, 'all', today, True)['from'], '2026-11-24')
    for name, key, t, c in [('byTool', 'codex', 80, 100), ('byModel', 'gpt-x', 40, 80)]:
        item = daily[name][key]
        expect(f'{name} 用量、费用和两种占比', (item['tokens'], round(item['costUsd'], 12), item['sharePercent'], round(item['costSharePercent'], 9)),
               (t, c / 1e6, t, round(100 * c / 180, 9)))
    expect('缺价模型无费用占比', daily['byModel']['gpt-z']['costSharePercent'], None)
    expect('合计免费无费用占比', share_rows({'free-x': (1, 0)})['free-x']['costSharePercent'], None)
    unnamed = [Ev('antigravity', 'gemini-model-0', midnight, 20, 0, 0, 0, 0)]
    expect('排除 Antigravity 后只剩空桶', share(unnamed, [None], 'all', today, False)['byTool'], {})
    expect('未写模型名的用量合到 unknown', share(unnamed, [None], '1d', today, True)['byModel']['unknown']['tokens'], 20)
    expect('排除 Antigravity 后无模型级别', model_tiers(unnamed, p, today, False), {})
    unknowns = {'unknown', 'gemini-model-0', 'gpt-z'}
    expect('新导出不把占位名列为缺价，旧格式保留原名单',
           (unpriced_for_export(unknowns, {'unknownTokens': 20}), unpriced_for_export(unknowns, {})), ({'gpt-z'}, unknowns))

    tiers = model_tiers(usage, p, today, True)
    expect('同价按用量排，只走 0.35 步', tiers['gpt-x-low'],
           {'tool': 'codex', 'rank': 1, 'count': 3, 'priced': True, 'pos': 35 / 135, 'steps': 1.35})
    expect('缺价排最后', tiers['gpt-z'], {'tool': 'codex', 'rank': 2, 'count': 3, 'priced': False, 'pos': 1, 'steps': 1.35})
    expect('厂商只有一个模型', (tiers['claude-x']['pos'], tiers['claude-x']['steps']), (0, 0))
    expect('手填后两项不同价', model_tiers(usage, po, today, True)['gpt-x']['steps'], 2)
    expect('级别核对能发现错误步数', bool(tier_errors({**tiers, 'gpt-x': dict(tiers['gpt-x'], steps=1)}, tiers)), True)

    stamp = dt.datetime.fromtimestamp(cutoff / 1000, dt.timezone.utc).isoformat()
    report = {'generatedAt': stamp, 'gemini': {'included': True}}
    check_share_and_tiers({'overview': {}}, p, usage, costs, usage, costs)
    expect('旧导出跳过新字段', len(results), 0)
    one = {**report, 'range': '1d', 'from': '2026-11-25', 'totalTokens': 100, 'totalCost': {'usd': 180e-6}}
    for name in ('byTool', 'byModel'):
        rows = [dict(row, id=k) for k, row in daily[name].items()]
        one[name] = rows
        wrong = [dict(rows[0], sharePercent=0), *rows[1:]]
        expect(f'{name} 错占比与错误合计都要报出', len(share_group_errors(wrong, daily[name], daily[name], 100, 180e-6)), 2)
        wrong = [dict(row, costSharePercent=None) for row in rows]
        expect(f'{name} 不能漏掉费用占比', bool(share_group_errors(wrong, {}, daily[name], 100, 180e-6)), True)
    check_share_and_tiers({'overview': dict(report, modelTiers=tiers), 'share': {'1d': one}}, p, usage, costs, usage, costs)
    expect('只导出 1 天也核对两种分组和级别', [r['pass'] for r in results], [True] * 4)
    if failures:
        print('自测没通过：\n' + '\n'.join(failures))
        sys.exit(1)
    print('自测通过：protobuf 白名单字段、Antigravity 跳过没带用量的行、Claude Code 按模型名归厂商、价格页按厂商和模型合并、配单价的前缀和后缀、手填单价、价格缓存格式、缺单价的补法、长上下文阶梯、趋势日周分桶、系列费用区间 null -> 11 -> 24、本地午夜、没单价的合计、百分比和模型级别、旧导出兼容')


if __name__ == '__main__':
    if '--self-test' in sys.argv:
        self_test()
    else:
        main()
