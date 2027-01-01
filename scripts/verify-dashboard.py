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
  同会话同一步取最早时间、各项 token 最大值，保留首份模型。仅有编号的占位名可用同会话任一库的编号表补齐，按步骤配名不跨库。
  neon 的 control/b/s 和 argon 的 trial 并到基础模型。跳过截断的 protobuf 记录，非空库缺表时跳过并报告数量。
- DSH：先读创建较早的文件。取 time，缺失或无效时再取 timestamp，接受毫秒数或日期时间字符串。
  时间须在 2000-01-01 UTC 至 8640000000000000 毫秒之间，截到整毫秒后按截止点筛选。
  按消息 ID 和时间去重，没有 ID 时按会话和序号（缺序号用时间）。
  重复记录取最早时间、各项 token 最大值、首份模型和首个非空通道。
- Zed 自带 Agent：Zed 数据目录下 threads/threads.db 只读打开，每个对话一笔（见 zed_events），读 zstd 压缩的行要 Python 3.14+。
- 总 token = 未缓存输入 + 缓存写 + 缓存读 + 输出（推理已含在输出里，不另加）。
- 厂商先看去掉提供方的模型名，再看提供方，都不分大小写。都认不出时按客户端归类，Claude Code、Zed、DSH 算其他，Antigravity 算 Gemini。
  客户端取事件来源。通道取 DSH、Zed 日志里的提供方，没写或不合法时按 direct:<客户端> 汇总。
  unknown、dsh-unknown 和 gemini-model-<编号> 的用量都计入，按模型时合成 unknown，不计费、不列入可填单价的模型。
- 全部用量按最新单价重算，和客户端、通道无关。手填单价优先，不分长上下文或时段。
  查表时，带本厂官方前缀的先试完整名。再试去掉提供方的名字、加官方前缀的名字，依次去掉 -tiered-*、-n/-low/-high/…、日期后缀再试。
  Claude 还会把版本号里的点改成横线重试。官方完整名命中补充表时，只让位给 LiteLLM 中未去后缀的同名裸名（含 Claude 换横线的写法）。
  仍无则用裸名及依次去后缀的名字查别名，按同样顺序查别名指向的模型。最后保留提供方试小写完整原名及依次去后缀的名字。认不出厂商时不补前缀。
- LiteLLM 没有这个名字的条目时，用仓库里的补充表 extra-prices.json（取自 models.dev），条目名前加 models.dev/，来源算内置表。
- LiteLLM 条目自带数字输入、输出价时不继承 alias_of。每 token 美元单价须在 [0, 1) 内，基础或选中阶梯的单价越界则丢弃整条。
  只在缺普通输入价时取 tiered_pricing 第一段为基础价。只要第一段从 0 到正整数，第二段就参与报价合并。和 *_above_<N>_tokens（原数）、
  *_above_<N>k_tokens（千倍）一起取最小门槛，同档按第二段、原数、千倍的顺序逐项补齐，输入侧超过门槛的请求整次用阶梯价。
- 只有配到 DeepSeek 现役模型官方条目（deepseek/ 或不带提供方，不分大小写）才从 UTC 2026-08-16 16:00 起分时段，
  UTC 周一到周五 1–4 点、6–10 点按价格表，其余时间减半（中国法定节假日没另算）。
  缺的单价：缓存读 → 输入；缓存写 → 输入；1 小时缓存写 → 缓存写。
- 柱状和折线共用分桶：7 / 30 / 90 天按本机时区的日历日，1 年和全部按周，周一开头。
- 概览四组和趋势图例必须列出早截止点有正用量的项，只能列到晚截止点出现过的项。日志中的零用量行费用、占比均为 0。
  概览每组核对同一份总用量、已定价费用和未知用量。趋势按桶核对图例合计，未知用量对照同范围、各桶总量相同的模型趋势，
  全部历史也可对照同总量的概览。没有对应总数时按各项的可行范围核对。
  零用量费用为 0，有用量但全缺价为 null。按模型独立查价，免费也算有价，按同一份导出的模型用量约束各组的缺价用量。
  概览、百分比、趋势的厂商行如有 tool，必须与 id 相同。
  概览和百分比的正用量模型行如有 tool，在模型合计、厂商合计和该范围的日志用量上下限内，该厂商须能排第一，并列取 ID 较小者。
- 峰值日按全部历史取用量最高的第一天，按该日上下界核对；热力图覆盖的日期还须与导出当天的格子一致。零用量无峰值。
- 选填的 share 和 overview.modelTiers：指定 --data-dir 时从该目录的库只读提取用量，否则复用独立读出的日志。百分比按本地日截断，级别按全部历史和生效基础单价算。
  百分比按模型汇总的用量和费用须能分给各厂商，对每个厂商组合核对可分到的上下限。级别表按同一份概览中的正用量模型重排。
  概览和百分比的未知用量须等于各自模型分组中 unknown 行的 token，没有该行为 0。
  概览的客户端和通道只缺一个，或概览有客户端而百分比缺失，均报错。
  旧导出没有模型列表时，级别表匹配任一截止点即可。缺模型列表、概览两组都没有、概览和百分比都没有客户端分组时，分别提示跳过。
- 导出时日志还在写：每项都在「概览生成前 3 分钟」和「导出时刻」两个截止点各算一次，TokenDock 的数要落在两者之间；已经过完的日子两者相等，必须一模一样。
用法：python -I scripts/verify-dashboard.py [--data 导出文件] [--data-dir TokenDock 数据目录] [--prices LiteLLM 原始 JSON] [--out 结果文件]；--self-test 只跑自测
- 单价读 TokenDock 这次实际用的那份价格表（数据目录里的价格缓存，或内置表）和库里的手填单价；给了 --prices 时用同批原始表独立查非手填的已用模型，比较缺价、命中条目和单价。
只读；不打印对话内容，只打印数字、日期和模型、客户端、通道等分组信息。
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
from email.utils import parsedate_to_datetime
from itertools import combinations

HERE = os.path.dirname(os.path.abspath(__file__))
_spec = importlib.util.spec_from_file_location('verify_totals', os.path.join(HERE, 'verify-totals.py'))
vt = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(vt)
num, parse_ts, read_rows, open_log, codex_files, rollout_name = vt.num, vt.parse_ts, vt.read_rows, vt.open_log, vt.codex_files, vt.rollout_name

HOME = os.path.expanduser('~')
FALLBACK = {'codex': 'codex', 'antigravity': 'gemini', 'grok': 'grok', 'kimi': 'kimi', 'glm': 'glm', 'minimax': 'minimax'}
ANTIGRAVITY_ALIASES = {
    'gemini-4-neon-control': 'gemini-4-neon',
    'gemini-4-neon-b': 'gemini-4-neon',
    'gemini-4-neon-s': 'gemini-4-neon',
    'gemini-4-argon-trial': 'gemini-4-argon',
}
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
    return model in ('unknown', 'dsh-unknown') or re.fullmatch(r'gemini-model-\d+', model) is not None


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
    """tool 是产生用量的客户端，按厂商分组另用 tool_id。"""
    __slots__ = ('tool', 'model', 'ts', 'unc', 'w5', 'w1', 'rd', 'out', 'channel')

    def __init__(self, tool, model, ts, unc, w5, w1, rd, out, channel=None):
        if tool == 'antigravity':
            model = ANTIGRAVITY_ALIASES.get(model, model)
        self.tool, self.model, self.ts, self.unc, self.w5, self.w1, self.rd, self.out = tool, model, ts, unc, w5, w1, rd, out
        self.channel = channel

    @property
    def tokens(self):
        return self.unc + self.w5 + self.w1 + self.rd + self.out

    @property
    def input_side(self):
        return self.unc + self.w5 + self.w1 + self.rd

    def merge(self, other):
        """同一笔用量的副本只补时间、各项 token 和通道，模型沿用首份。"""
        self.ts = min(self.ts, other.ts)
        self.unc = max(self.unc, other.unc)
        self.w5 = max(self.w5, other.w5)
        self.w1 = max(self.w1, other.w1)
        self.rd = max(self.rd, other.rd)
        self.out = max(self.out, other.out)
        self.channel = self.channel or other.channel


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
        if i >= len(b):
            raise ValueError('varint 被截断')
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
    steps, session_names, pending = {}, {}, []
    skipped = 0
    # 保留应用、ACP、CLI 的目录顺序。同一步以首份记录决定用哪个模型编号或步骤名。
    for path in (p for folder in folders for p in sorted(glob.glob(os.path.join(folder, '*.db')))):
        # 和主程序一样：刚建、还没写进东西的空库跳过
        if not any(os.path.exists(p) and os.path.getsize(p) for p in (path, path + '-wal')):
            continue
        con = sqlite3.connect('file:' + urllib.request.pathname2url(path) + '?mode=ro', uri=True)
        try:
            con.execute('PRAGMA busy_timeout = 2000')
            tables = {name for (name,) in con.execute("SELECT name FROM sqlite_master WHERE type = 'table'")}
            if not {'gen_metadata', 'steps'} <= tables:
                skipped += 1
                continue
            session = os.path.basename(path)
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
            for mid, name in names.items():
                session_names.setdefault((session, mid), name)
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
                if sec is None or 2 not in u or sec * 1000 >= cutoff:
                    continue
                mid = u.get(1)
                model = by_step.get(idx, 'gemini-model-0') if mid is None else names.get(mid, f'gemini-model-{mid}')
                ev = Ev('antigravity', model, sec * 1000, u[2], 0, 0, u.get(5, 0), u.get(3, 0))
                key = (session, idx)
                prev = steps.get(key)
                if prev is None:
                    steps[key] = ev
                    if mid is not None and mid not in names:
                        pending.append((ev, (session, mid)))
                else:
                    prev.merge(ev)
        finally:
            con.close()
    # 编号表可能只在没有这一步的副本里。无编号的 gemini-model-0 不参与回填。
    for ev, key in pending:
        name = session_names.get(key)
        if name is not None:
            ev.model = ANTIGRAVITY_ALIASES.get(name, name)
    if skipped:
        print(f'跳过：Antigravity 有 {skipped} 个非空库缺少 gen_metadata 或 steps 表')
    return list(steps.values())


def valid_name(value):
    text = value.strip() if isinstance(value, str) else ''
    return text if MODEL_NAME.fullmatch(text) else None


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
            provider = m['provider'] if isinstance(m.get('provider'), str) else ''
            name = m['model'] if isinstance(m.get('model'), str) else ''
            model = name if provider in ('', 'zed.dev') else f'{provider}/{name}'
            events.append(Ev('zed', model if MODEL_NAME.fullmatch(model) else 'zed-unknown', ts, unc, w5, 0, rd, out, valid_name(provider)))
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


def dsh_date_ms(text):
    """仅写 ISO 日期取 UTC，写了时分但没给时区则取本地时间。"""
    text = text.strip()
    if re.match(r'^\d{4}[-/]', text):
        text = re.sub(r' (?:GMT|UTC)$', 'Z', text, flags=re.I)
    extra_days = 0
    iso = re.fullmatch(r'(\d{4}|\+\d{6})(?:-(\d\d)(?:-(\d\d))?)?'
                       r'(?:[Tt ](\d\d:\d\d(?::\d\d(?:\.\d+)?)?))?([Zz]|[+-]\d\d:?[0-5]\d)?', text)
    if iso:
        year, month, day, clock, zone = iso.groups()
        if clock is None and zone not in (None, 'Z', 'z'):
            return None
        # Date 允许的扩展年份超出 datetime 上限。公历每 400 年重复一次。
        year = int(year)
        cycles = max(0, (year - 2000) // 400)
        extra_days = cycles * 146097
        first = dt.date(year - 400 * cycles, int(month or 1), 1)
        day = int(day or 1)
        if not 1 <= day <= 31:
            return None
        if clock is None or zone in ('Z', 'z'):
            zone = '+00:00'
        if clock and re.fullmatch(r'24:00(?::00(?:\.0+)?)?', clock):
            day += 1
            clock = '00:00'
        time = dt.time.fromisoformat((clock or '00:00') + (zone or ''))
        when = dt.datetime.combine(first + dt.timedelta(days=day - 1), time)
    elif re.match(r'^\d+/', text):
        # 斜线日期按本地时间解析。
        date, _, clock = text.partition(' ')
        fmt = '%Y/%m/%d' if date.index('/') == 4 else '%m/%d/%Y'
        when = dt.datetime.combine(dt.datetime.strptime(date, fmt).date(), dt.time.fromisoformat(clock or '00:00'))
    else:
        when = parsedate_to_datetime(text)
    # 整秒和小数部分分开，避免浮点秒乘 1000 后少一毫秒而无法去重。
    return (extra_days * 86400 + int(when.replace(microsecond=0).timestamp())) * 1000 + when.microsecond // 1000


def dsh_ms(value):
    if isinstance(value, str):
        try:
            value = dsh_date_ms(value)
        except (ValueError, OverflowError, OSError):
            return None
    if isnum(value) and 946_684_800_000 <= value <= 8_640_000_000_000_000:
        return int(value)
    return None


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
    # 分叉副本可能来自不同的目录。先读创建较早的文件，同一时刻或没有创建时间时按路径。
    files = []
    for dirpath, _, filenames in os.walk(root):
        for fname in filenames:
            if not file_re.fullmatch(fname):
                continue
            path = os.path.join(dirpath, fname)
            try:
                created = getattr(os.stat(path), 'st_birthtime', 0)
            except OSError:
                continue
            files.append((created, path))

    events = {}
    for _, path in sorted(files):
        try:
            with open(path, 'rb') as f:
                raw = f.read()
            if path.endswith(('.zstd', '.zst')):
                if zstd is None:
                    continue
                raw = zstd.decompress(raw)
            text = raw.decode('utf-8', 'replace')
        except Exception:  # noqa: BLE001 解不开的文件跳过
            continue
        sid = os.path.basename(os.path.dirname(path)) or os.path.basename(path)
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
            if t == 'model/selection':
                last_model = valid_name(data.get('model')) or last_model
                continue
            if t != 'assistant/message':
                continue
            u = data.get('usage') if isinstance(data.get('usage'), dict) else None
            ts = dsh_ms(obj.get('time'))
            if ts is None:
                ts = dsh_ms(obj.get('timestamp'))
            if u is None or ts is None or ts >= cutoff:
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
            model = valid_name(src.get('model')) or valid_name(data.get('model')) or last_model or 'dsh-unknown'
            channel = valid_name(src.get('provider')) or valid_name(data.get('provider'))
            last_model = model
            seq = obj.get('seq')
            # 分叉的会话带着原会话历史的副本，消息 id 和时间不变：按消息去重
            mid = msg.get('id')
            key = f'dsh:{mid}:{ts}' if isinstance(mid, str) and mid \
                else f'dsh:{sid}:{seq if isinstance(seq, int) and not isinstance(seq, bool) else ts}'
            ev = Ev('dsh', model, ts, unc, w5, w1, rd, out, channel)
            if key in events:
                events[key].merge(ev)
            else:
                events[key] = ev
    return list(events.values())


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
        seen, merged, cur = set(), {}, key
        for _ in range(8):
            if cur == 'sample_spec' or cur in seen:
                return None
            e = raw.get(cur)
            if not isinstance(e, dict):
                return None
            seen.add(cur)
            # 离原名更近的字段优先。碰到完整报价就停，不从 alias_of 继承缓存价或阶梯。
            merged = {**e, **merged}
            target = e.get('alias_of')
            complete = isnum(e.get('input_cost_per_token')) and isnum(e.get('output_cost_per_token'))
            if complete or not isinstance(target, str) or not target:
                return merged
            cur = target
        return None

    @staticmethod
    def from_raw(raw):
        """LiteLLM 原始价格表：解析别名，把分段表的第二段和显式阶梯统一按 token 数比较。
        取有数字输入价的最小门槛，同档要有输出价。"""
        def rates(row, base=False):
            # 非数字视作缺项，缺输入或输出则整档不存在；缓存单价可以缺。
            def read(name):
                value = row.get(name)
                return value if isnum(value) else None

            inp, out = read('input_cost_per_token'), read('output_cost_per_token')
            if inp is None or out is None:
                return None
            result = dict(input=inp, output=out, cacheRead=read('cache_read_input_token_cost'),
                          cacheWrite=read('cache_creation_input_token_cost'))
            if base:
                result['cacheWrite1h'] = read('cache_creation_input_token_cost_above_1hr')
            return result

        out = {}
        for k in raw:
            e = Prices._resolve_raw_entry(raw, k)
            if e is None:
                continue
            parts = e.get('tiered_pricing')
            second = None
            first = parts[0] if isinstance(parts, list) and parts else None
            bounds = first.get('range') if isinstance(first, dict) else None
            if isinstance(bounds, list) and bounds and isnum(bounds[0]) and bounds[0] == 0:
                if not isnum(e.get('input_cost_per_token')):
                    e = {**e, **first}
                limit = bounds[1] if len(bounds) > 1 else None
                if (len(parts) > 1 and isinstance(parts[1], dict) and isnum(limit)
                        and 0 < limit < 2**53 and limit == int(limit)):
                    second = (int(limit), parts[1])

            # 显式报价按门槛收集，原数写法优先；再用分段表里的数字覆盖对应字段。
            tiers = defaultdict(dict)
            for field, value in e.items():
                name, _, suffix = field.partition('_above_')
                if not isnum(value) or not re.fullmatch(r'[0-9]+k?_tokens', suffix):
                    continue
                size = suffix.removesuffix('_tokens')
                tokens = int(size[:-1]) * 1000 if size.endswith('k') else int(size)
                if tokens >= 2**53:
                    continue
                if size == str(tokens):
                    tiers[tokens][name] = value
                else:
                    tiers[tokens].setdefault(name, value)
            if second is not None:
                limit, row = second
                tiers[limit].update({name: value for name, value in row.items() if isnum(value)})
            threshold = min((n for n, row in tiers.items() if 'input_cost_per_token' in row), default=None)
            long = rates(tiers[threshold]) if threshold is not None else None
            base = rates(e, base=True)
            # 任一保留下来的单价越界，整个条目都不能用（包括指向坏报价的别名）。
            if base is None or any(v is not None and not 0 <= v < 1 for r in (base, long or {}) for v in r.values()):
                continue
            out[k] = dict(base, long=dict(long, threshold=threshold) if long else None)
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
        if is_unknown(model):
            return None
        if model in self.over:
            return dict(self.over[model], long=None)
        return self.cat.get(self.key(model))

    def half(self, model, ts):
        """这次用量是不是按低谷半价。"""
        k = self.key(model)
        if model in self.over or k is None:
            return False
        return re.fullmatch(r'(?:deepseek/)?deepseek-(?:v4[^/]*|(?:flash|pro)(?:[-.][^/]*)?)', k.lower()) is not None and is_off_peak(ts)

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
        columns = {r[1] for r in con.execute('PRAGMA table_info(usage_events)')}
        channel = 'channel' if 'channel' in columns else 'NULL'
        rows = con.execute(f'SELECT tool, model, ts, uncachedInput, cacheWrite5m, cacheWrite1h, cacheRead, output, {channel} '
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
    __slots__ = ('tokens', 'usd', 'unpriced', 'events', 'unknown', 'has_zero', 'models')

    def __init__(self):
        self.tokens, self.usd, self.unpriced, self.events = 0, None, set(), 0
        self.unknown = 0
        self.has_zero = False
        self.models = Counter()

    def add(self, ev, c):
        n = ev.tokens
        self.tokens += n
        self.events += 1
        if n == 0:
            self.has_zero = True
            return
        model = ev.model
        if c is None:
            self.unpriced.add(ev.model)
            if is_unknown(ev.model):
                self.unknown += n
                model = 'unknown'
        else:
            self.usd = (self.usd or 0.0) + c
        self.models[model] += n

    @property
    def cost(self):
        return 0 if self.tokens == 0 else self.usd


def group(events, costs, keyfn):
    out = defaultdict(Tot)
    for ev, c in zip(events, costs):
        k = keyfn(ev)
        if k is None:
            continue
        out[k].add(ev, c)
    return dict(out)


def overview(events, costs, today, model_key=model_id, included=True):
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
    heat = [heat_start + dt.timedelta(days=i) for i in range((today - heat_start).days + 1)]
    heat_usage = {d.isoformat(): days.get(d, Tot()) for d in heat}
    return {
        'totalTokens': total.tokens, 'totalCost': total.cost, 'unknownTokens': total.unknown,
        'unpriced': sorted(total.unpriced), 'messages': total.events,
        'activeDays': len(active), 'peakDay': (peak.isoformat(), days[peak].tokens) if peak else None, 'currentStreakDays': streak,
        'dayTokens': {d.isoformat(): days[d].tokens for d in active},
        'activeMinutes': active_ms // 60_000, 'topModel': top,
        'heatmap': {date: (t.tokens, t.cost) for date, t in heat_usage.items()},
        'usage': {'total': total, 'heatmap': heat_usage},
        'byTool': group(events, costs, tool_id), 'byModel': models,
        'modelVendorTokens': model_vendor_tokens(events, today, included, model_key),
        'byHarness': group(events, costs, lambda e: e.tool),
        'byChannel': group(events, costs, lambda e: e.channel or 'direct:' + e.tool),
    }


def trend(events, costs, group_by, rng, today, first_day, model_key=model_id):
    weekly = rng in ('1y', 'all')
    # 范围 = 最近 7 / 30 / 90 / 365 个本地日（含今天）或从第一条记录那天起；按周分桶时第一周只算落在范围里的天（派活单 06 第 5 条）
    start = range_start(rng, today, first_day)
    bucket_of = (lambda d: monday(d)) if weekly else (lambda d: d)
    series, buckets = defaultdict(Tot), defaultdict(Tot)
    per_series = defaultdict(lambda: defaultdict(Tot))
    for e, cost in zip(events, costs):
        day = local(e.ts).date()
        if not start <= day <= today:
            continue
        if group_by == 'tool':
            sid = tool_id(e)
        elif group_by == 'harness':
            sid = e.tool
        else:
            sid = model_key(e)
        series[sid].add(e, cost)
        b = bucket_of(day)
        buckets[b].add(e, cost)
        per_series[b][sid].add(e, cost)

    out = {'granularity': 'week' if weekly else 'day', 'series': dict(series), 'buckets': {}, 'usage': {}}
    b = bucket_of(start)
    while b <= today:
        t = buckets.get(b, Tot())
        used = {sid: total for sid, total in per_series.get(b, {}).items() if total.tokens > 0}
        out['usage'][b.isoformat()] = (t, used)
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
    groups = {name: defaultdict(Tot) for name in ('byTool', 'byModel', 'byHarness', 'byChannel')}
    vendors = defaultdict(lambda: defaultdict(Tot))
    for e, cost in zip(events, costs):
        if not e.tokens or (not included and e.tool == 'antigravity') or not start <= local(e.ts).date() <= today:
            continue
        total.add(e, cost)
        vendor, model = tool_id(e), model_id(e)
        groups['byTool'][vendor].add(e, cost)
        groups['byModel'][model].add(e, cost)
        groups['byHarness'][e.tool].add(e, cost)
        groups['byChannel'][e.channel or 'direct:' + e.tool].add(e, cost)
        vendors[model][vendor].add(e, cost)
    out = {'from': start.isoformat(), 'totalTokens': total.tokens, 'totalCost': total.cost, 'unknownTokens': total.unknown}
    out['usage'] = {'total': total, **groups}
    out['modelVendors'] = {model: {vendor: (t.tokens, t.cost) for vendor, t in split.items()} for model, split in vendors.items()}
    for name, rows in groups.items():
        out[name] = share_rows({key: (row.tokens, row.cost) for key, row in rows.items()})
        for key, row in rows.items():
            out[name][key]['unknownTokens'] = row.unknown
    return out


def model_vendor_tokens(events, today, included, model_key=model_id):
    """概览生成当天及之前，每个模型按厂商累计的用量。"""
    vendors = defaultdict(Counter)
    for e in events:
        if not e.tokens or (not included and e.tool == 'antigravity') or local(e.ts).date() > today:
            continue
        vendors[model_key(e)][tool_id(e)] += e.tokens
    return vendors


def model_tiers(events, prices, today, included):
    """按厂商分组，按现价排级别。"""
    vendors = model_vendor_tokens(events, today, included)

    def most_used(counts):
        return min(counts, key=lambda key: (-counts[key], key))

    return rank_tiers((dict(id=m, tool=most_used(counts), tokens=sum(counts.values())) for m, counts in vendors.items()), prices)


def rank_tiers(rows, prices):
    families = defaultdict(list)
    for row in rows:
        model, tokens = row['id'], row['tokens']
        if tokens <= 0:
            continue
        tool = row.get('tool') or model_vendor(model) or 'other'
        entry = None if model == 'unknown' else prices.entry(model)
        # 单价非负，缺价排在免费模型之后。只用基础价，手填已在 entry 中优先。
        price = (entry['output'], entry['input']) if entry else (-1, -1)
        families[tool].append((price, tokens, model))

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
    if not isnum(app) or not all(isnum(v) for v in vals):
        return False
    a, b = min(vals), max(vals)
    tol = 1e-9 * max(1.0, abs(b)) if any(isinstance(v, float) for v in (app, a, b)) else 0
    return a - tol <= app <= b + tol


def series_cost_within(app, lo, hi):
    # 首笔有单价用量出现前，费用显示为 None，数值累计从 0 开始。
    if app is None:
        return lo is None
    return hi is not None and within(app, 0 if lo is None else lo, hi)


def cost_within(tokens, usd, t0, c0, t1, c1):
    if not tokens:
        return isnum(usd) and usd == 0
    if usd is not None and (not isnum(usd) or (c1 == 0 and usd != 0)):
        return False
    # 用量达到截止点时，费用也应匹配该点。空桶的 0 不代表已经出现有单价的用量。
    if tokens == t1:
        return within(usd, c1, c1)
    if tokens == t0:
        return within(usd, c0, c0)
    return series_cost_within(usd, c0 if t0 else None, c1)


def model_growth(rows, earlier):
    """同一份导出中，各模型比早截止点新增了多少用量。旧导出没有模型列表时只用日志上下限。"""
    if rows is None:
        return None
    growth = Counter()
    amounts = rows.items() if isinstance(rows, dict) else ((r['id'], r['tokens']) for r in rows)
    for model, n in amounts:
        growth['unknown' if is_unknown(model) else model] += n
    for total in earlier:
        growth.subtract(total.models)
    return growth


def usage_cost_within(tokens, usd, lo, hi, growth):
    if not cost_within(tokens, usd, lo.tokens, lo.cost, hi.tokens, hi.cost):
        return False
    if tokens in (lo.tokens, hi.tokens):
        return True
    # Prices.cost 已经逐笔按模型独立查价，免费也有价。每组能分到的新增缺价用量
    # 不超过同一份导出中这些模型的新增总量，不能重复使用其他组在早截止点已有的用量。
    missing = priced = 0
    for model, n in hi.models.items():
        if growth is not None:
            n = min(n, lo.models[model] + growth[model])
        if model == 'unknown' or model in hi.unpriced:
            missing += n
        else:
            priced += n
    return tokens <= missing if usd is None else priced > 0


def sum_costs(amounts):
    """只加有单价的部分。没有用量、全部缺价、免费三种情况分别返回 0、None、0。"""
    used, usd = False, None
    for tokens, cost in amounts:
        if tokens:
            used = True
            if isnum(cost):
                usd = (usd or 0.0) + cost
    return usd if used else 0


def part_bounds(value, before, after, part_lo, part_hi):
    """一部分的上下限还受其余部分约束：合计减去其余部分的上限 / 下限。"""
    return max(part_lo, value - (after - part_hi)), min(part_hi, value - (before - part_lo))


def unpriced_for_export(names, row):
    # 有 unknownTokens 的导出单列未知模型的用量，缺价名单只列能填单价的模型。
    return {m for m in names if 'unknownTokens' not in row or not is_unknown(m)}


def vendor_tool_errors(rows):
    return [{'id': row['id'], 'tool': row['tool']} for row in rows if 'tool' in row and row['tool'] != row['id']]


def can_be_most_used(tool, tokens, lo, hi):
    """在各厂商上下限内分配这行 token，能否让指定厂商排第一。"""
    if tool not in hi:
        return False
    # 从其他厂商挪给候选厂商只会让它更占优，所以只需试它能分到的最大值。
    lower, best = part_bounds(tokens, sum(lo.values()), sum(hi.values()), lo.get(tool, 0), hi[tool])
    if best < max(1, lower):
        return False
    capacity = best
    for other, upper in hi.items():
        if other == tool:
            continue
        # mostUsedTool 并列时取 ID 较小者，排在候选之前的厂商至少要少一个 token。
        limit = min(upper, best - 1 if other < tool else best)
        if limit < lo.get(other, 0):
            return False
        capacity += limit
    return tokens <= capacity


def model_vendor_errors(app, lo, hi):
    """先按模型合计约束每家份额，再从厂商合计中扣除其他模型可占的份额。"""
    totals = {row['id']: row['tokens'] for row in app['byTool']}
    minimum, maximum = Counter(), Counter()
    bounds = []
    for row in app['byModel']:
        if not row['tokens']:
            continue
        before, after = lo.get(row['id'], {}), hi.get(row['id'], {})
        t0, t1 = sum(before.values()), sum(after.values())
        shares = {}
        for vendor, upper in after.items():
            low, high = part_bounds(row['tokens'], t0, t1, before.get(vendor, 0), upper)
            minimum[vendor] += low
            maximum[vendor] += high
            shares[vendor] = (low, high)
        if 'tool' in row:
            bounds.append((row, shares))

    bad = []
    for row, shares in bounds:
        lower, upper = {}, {}
        for vendor, (low, high) in shares.items():
            lower[vendor], upper[vendor] = part_bounds(totals.get(vendor, 0), minimum[vendor], maximum[vendor], low, high)
        if (any(lower[v] > upper[v] for v in shares)
                or not can_be_most_used(row['tool'], row['tokens'], lower, upper)):
            bad.append({'id': row['id'], 'tool': row['tool'], 'tokens': row['tokens'], '各厂商用量': [lower, upper]})
    return bad


def unknown_model_errors(app):
    if 'unknownTokens' not in app['totalCost'] or 'byModel' not in app:
        return []
    tokens = next((r['tokens'] for r in app['byModel'] if r['id'] == 'unknown'), 0)
    total = app['totalCost']['unknownTokens']
    return [] if tokens == total else [{'未知模型用量': tokens, '导出总计': total}]


def breakdown_errors(app_items, lo, hi, tokens, cost, by_tool, growth=None):
    bad = vendor_tool_errors(app_items) if by_tool else []
    ids = {i['id'] for i in app_items}
    required = {k for k, t in lo.items() if t.tokens > 0}
    allowed = hi.keys()
    if not required <= ids <= allowed or len(ids) != len(app_items):
        bad.append({'多出': sorted(ids - allowed), '缺少': sorted(required - ids), '重复': len(app_items) - len(ids)})
    total = sum(i['tokens'] for i in app_items)
    usd = sum_costs((i['tokens'], i['costUsd']) for i in app_items)
    if total != tokens or not within(usd, cost['usd'], cost['usd']):
        bad.append({'分组合计': [total, usd], '导出总计': [tokens, cost['usd']]})
    if 'unpricedModels' in cost:
        missing = sorted({m for i in app_items for m in i['unpricedModels']})
        if missing != cost['unpricedModels']:
            bad.append({'分组缺价名单': missing, '导出总计': cost['unpricedModels']})
    if 'unknownTokens' in cost:
        unknown = sum(i.get('unknownTokens', 0) for i in app_items)
        if unknown != cost['unknownTokens']:
            bad.append({'未知用量合计': unknown, '导出总计': cost['unknownTokens']})
    for item in app_items:
        L, H = lo.get(item['id'], Tot()), hi.get(item['id'], Tot())
        missing = (unpriced_for_export(L.unpriced, item), unpriced_for_export(H.unpriced, item))
        if (not within(item['tokens'], L.tokens, H.tokens)
                or (item['tokens'] == 0 and (not H.has_zero or item.get('sharePercent') != 0))
                or not usage_cost_within(item['tokens'], item['costUsd'], L, H, growth)
                or not missing[0] <= set(item['unpricedModels']) <= missing[1]):
            bad.append({'id': item['id'], 'TokenDock': [item['tokens'], item['costUsd'], item['unpricedModels']], '核对': [[L.tokens, L.cost], [H.tokens, H.cost], sorted(missing[1])]})
        lower, upper = part_bounds(item['tokens'], L.tokens, H.tokens, L.unknown, H.unknown)
        if 'unknownTokens' in item and not lower <= item['unknownTokens'] <= upper:
            bad.append({'id': item['id'], 'unknownTokens': item['unknownTokens'], '核对': [lower, upper]})
        percent = 100 * item['tokens'] / tokens if tokens else 0
        if 'sharePercent' in item and not within(item['sharePercent'], percent, percent):
            bad.append({'id': item['id'], 'sharePercent': item['sharePercent'], '核对': percent})
    return bad


def peak_ok(peak, lo, hi, heatmap=()):
    """lo、hi 是全部有用量的日期。热力图只覆盖最近约一年，更早的峰值仍参与比较。"""
    heat = {cell['date']: cell['tokens'] for cell in heatmap}
    if peak is None:
        return not lo and not any(heat.values())
    day, tokens = peak['date'], peak['tokens']
    if tokens <= 0 or not lo.get(day, 0) <= tokens <= hi.get(day, 0):
        return False
    if heat and day >= min(heat) and heat.get(day) != tokens:
        return False
    # 主程序按日期升序，只在严格变大时替换峰值。
    return all(n < tokens or (n == tokens and d >= day) for days in (lo, heat) for d, n in days.items())


def check_overview_groups(app, lo, hi):
    legacy = 'byHarness' not in app and 'byChannel' not in app
    growth = model_growth(app.get('byModel'), lo['byModel'].values())
    if legacy:
        print('跳过：概览 · 按客户端和通道分组（旧版导出没有这些字段）')
    for key, label in (('byTool', '厂商'), ('byModel', '模型'), ('byHarness', '客户端'), ('byChannel', '通道')):
        if key == 'byModel' and key not in app:
            print('跳过：概览 · 按模型分组（旧版导出没有 byModel）')
            continue
        if key in ('byHarness', 'byChannel') and key not in app:
            if not legacy:
                check(f'概览 · 按{label}分组', False, f'缺少 {key}')
            continue
        bad = breakdown_errors(app[key], lo[key], hi[key], app['totalTokens'], app['totalCost'], key == 'byTool', growth)
        if key == 'byModel':
            bad.extend(unknown_model_errors(app))
            bad.extend(model_vendor_errors(app, lo['modelVendorTokens'], hi['modelVendorTokens']))
        check(f'概览 · 按{label}（token、费用、未知用量、没单价的模型）', not bad, bad[:5] or {'条数': len(app[key])})


def matching_model_trend(app, data):
    """只在筛选条件和各桶用量相同的快照之间交叉核对。"""
    def scope(chart):
        query = chart['query']
        return (query.get('range'), query.get('from'), query.get('to'), chart.get('gemini', {}).get('included'),
                [(r['start'], r['totalTokens']) for r in chart['bars']])

    if app['query']['groupBy'] == 'model':
        return app
    for chart in data.get('trends', {}).values():
        if chart['query']['groupBy'] == 'model' and scope(chart) == scope(app):
            return chart
    return None


def trend_unknown_total(app, tokens, data):
    """趋势桶没有单列未知用量，优先用同范围按模型分桶的结果。"""
    chart = matching_model_trend(app, data)
    if chart is not None:
        return sum(r['bySeries'].get('unknown', 0) for r in chart['bars'])
    ov = data.get('overview', {})
    if (app['query'].get('range') == 'all' and tokens == ov.get('totalTokens')
            and app.get('gemini', {}).get('included') == ov.get('gemini', {}).get('included')):
        return ov['totalCost'].get('unknownTokens')
    return None


def check_trend_legend(key, app, lo, hi, data=None):
    rows, series = app['bars'], app['series']
    group_by = app['query']['groupBy']
    tokens = sum(r['totalTokens'] for r in rows)
    cost = {'usd': sum_costs((r['totalTokens'], r['costUsd']) for r in rows)}
    if any('unknownTokens' in s for s in series):
        unknown = trend_unknown_total(app, tokens, data or {})
        if unknown is not None:
            cost['unknownTokens'] = unknown
    chart = matching_model_trend(app, data or {})
    growth = model_growth(chart.get('series'), lo.values()) if chart else None
    bad = breakdown_errors(series, lo, hi, tokens, cost, group_by == 'tool', growth)
    amounts = defaultdict(list)
    for row in rows:
        for sid, n in row['bySeries'].items():
            amounts[sid].append((n, (row.get('costBySeries') or {}).get(sid)))
    for item in series:
        parts = amounts.pop(item['id'], [])
        total, usd = sum(n for n, _ in parts), sum_costs(parts)
        if total != item['tokens'] or not within(item['costUsd'], usd, usd):
            bad.append({'id': item['id'], '桶合计': [total, usd], '图例': [item['tokens'], item['costUsd']]})
    if amounts:
        bad.append({'图例缺少': sorted(amounts)})
    check(f'趋势 {key} · 图例（每组 token、费用、未知用量）', not bad, bad[:5] or {'条数': len(series)})


def share_group_errors(rows, lo, hi, tokens, usd, usage=None, growth=None):
    amounts = {r['id']: (r['tokens'], r['costUsd']) for r in rows}
    if len(amounts) != len(rows) or not lo.keys() <= amounts.keys() <= hi.keys():
        return [{'缺少': sorted(lo.keys() - amounts.keys()), '多出': sorted(amounts.keys() - hi.keys()),
                 '重复': len(rows) - len(amounts)}]
    bad = []
    for key, (t, c) in amounts.items():
        lower, upper = lo.get(key, {}), hi[key]
        if usage is None:
            cost_ok = cost_within(t, c, lower.get('tokens', 0), lower.get('costUsd'), upper['tokens'], upper['costUsd'])
        else:
            cost_ok = usage_cost_within(t, c, usage[0].get(key, Tot()), usage[1][key], growth)
        if t <= 0 or not within(t, lower.get('tokens', 0), upper['tokens']) or not cost_ok:
            bad.append({'id': key, 'TokenDock': [t, c], '核对': [lower, upper]})
    cost_sum = sum_costs(amounts.values())
    if sum(t for t, _ in amounts.values()) != tokens or not within(usd, cost_sum, cost_sum):
        bad.append('分组用量或费用之和与总计不符')
    if bad:
        return bad

    # 两个截止点间可能多家同时增长，占比不一定单调。只有在用量变化时才按已逐项核过的当时数重算。
    expected = hi if lo == hi else share_rows(amounts)
    for row in rows:
        key = row['id']
        if 'unknownTokens' in row and not within(row['unknownTokens'], lo.get(key, {}).get('unknownTokens', 0), hi[key].get('unknownTokens', 0)):
            bad.append({'id': key, 'unknownTokens': row['unknownTokens']})
    for field in ('sharePercent', 'costSharePercent'):
        for row in rows:
            want = expected[row['id']][field]
            if field not in row or not within(row[field], want, want):
                bad.append({'id': row['id'], '字段': field, 'TokenDock': row.get(field), '核对': want})
        values = [r[field] for r in rows if r.get(field) is not None]
        if values and not within(sum(values), 100.0, 100.0):
            bad.append({field + ' 之和': sum(values)})
    return bad


def share_vendor_errors(app, lo, hi):
    """逐个组合核对厂商合计，避免一个模型的同一份余额被多家同时占用。"""
    def subtotal(split, subset):
        tokens = usd = 0
        for vendor in subset:
            t, c = split.get(vendor, (0, None))
            tokens += t
            usd += c or 0
        return tokens, usd

    def vendor_tokens(snapshot):
        return {model: {v: t for v, (t, _) in split.items()} for model, split in snapshot['modelVendors'].items()}

    bad = model_vendor_errors(app, vendor_tokens(lo), vendor_tokens(hi))
    shared = set()
    for row in app['byModel']:
        split = hi['modelVendors'][row['id']]
        if len(split) > 1:
            shared.update(split)

    def subsets():
        # 不与任何厂商共享模型的厂商，单独核过后，其固定合计可从任意组合两侧同时减掉。
        yield from combinations(sorted(hi['byTool']), 1)
        for size in range(2, len(shared) + 1):
            yield from combinations(sorted(shared), size)

    vendors = {r['id']: r for r in app['byTool']}
    for subset in subsets():
        t_min = t_max = 0
        c_min = c_max = None
        for row in app['byModel']:
            model = row['id']
            split = hi['modelVendors'][model]
            if split.keys().isdisjoint(subset):
                continue
            earlier, later = lo['byModel'].get(model, {}), hi['byModel'][model]
            t0, c0 = subtotal(lo['modelVendors'].get(model, {}), subset)
            t1, c1 = subtotal(split, subset)
            low, high = part_bounds(row['tokens'], earlier.get('tokens', 0), later['tokens'], t0, t1)
            t_min += low
            t_max += high
            if row['costUsd'] is not None and high > 0:
                cost_low, cost_high = part_bounds(row['costUsd'], earlier.get('costUsd') or 0, later['costUsd'], c0, c1)
                # 免费模型也有单价。只有必然分到定价用量或费用时，才排除 null。
                if low > 0 or not within(cost_low, 0.0, 0.0):
                    c_min = (c_min or 0) + cost_low
                c_max = (c_max or 0) + cost_high
        parts = [(vendors[v]['tokens'], vendors[v]['costUsd']) for v in subset if v in vendors]
        t = sum(n for n, _ in parts)
        c = sum_costs(parts) if t else None
        if not within(t, t_min, t_max) or not series_cost_within(c, c_min, c_max):
            bad.append({'厂商': subset, '按厂商': [t, c], '按模型汇总': [[t_min, c_min], [t_max, c_max]]})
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
        tiers = overview_app['modelTiers']
        if 'byModel' in overview_app:
            # 模型名单和用量已在概览分组中核过。导出时可能只出现了部分新模型。
            bad = tier_errors(tiers, rank_tiers(overview_app['byModel'], prices))
        else:
            # 旧导出没有当时的模型行，仍允许整张表匹配任一截止点。
            today = local(parse_ts(overview_app['generatedAt'])).date()
            included = overview_app.get('gemini', {}).get('included', True)
            bad = tier_errors(tiers, model_tiers(events, prices, today, included))
            if bad and not tier_errors(tiers, model_tiers(lo_ev, prices, today, included)):
                bad = []
        check('概览 · 模型级别（厂商、排名、数量、定价、位置和步数）', not bad, bad[:5] or {'模型数': len(tiers)})

    for rng, app in data.get('share', {}).items():
        today = local(parse_ts(app['generatedAt'])).date()
        included = app.get('gemini', {}).get('included', True)
        lo, hi = share(lo_ev, lo_cs, rng, today, included), share(events, costs, rng, today, included)
        tokens, usd = app['totalTokens'], app['totalCost']['usd']
        before, after = lo['usage']['total'], hi['usage']['total']
        growth = model_growth(app.get('byModel'), [before])
        ok = (app['range'] == rng and app['from'] in (lo['from'], hi['from'])
              and within(tokens, lo['totalTokens'], hi['totalTokens'])
              and usage_cost_within(tokens, usd, before, after, growth))
        if 'unknownTokens' in app['totalCost']:
            ok = ok and within(app['totalCost']['unknownTokens'], lo['unknownTokens'], hi['unknownTokens'])
        check(f'百分比 {rng} · 起点、总用量、总费用和未知用量', ok, {'TokenDock': [app['from'], tokens, usd, app['totalCost'].get('unknownTokens')],
              '核对': [[s['from'], s['totalTokens'], s['totalCost'], s['unknownTokens']] for s in (lo, hi)]})
        for name in ('byTool', 'byModel', 'byHarness', 'byChannel'):
            if name == 'byChannel' and name not in app:
                continue
            if name == 'byModel' and name not in app:
                print(f'跳过：百分比 {rng} · 按模型分组（旧版导出没有 byModel）')
                continue
            if name == 'byHarness' and name not in app:
                if name in overview_app:
                    check(f'百分比 {rng} · 按客户端分组', False, '缺少 byHarness')
                else:
                    print(f'跳过：百分比 {rng} · 按客户端分组（旧版导出没有这些字段）')
                continue
            usage = lo['usage'][name], hi['usage'][name]
            bad = share_group_errors(app[name], lo[name], hi[name], tokens, usd, usage, growth)
            if name == 'byTool':
                bad.extend(vendor_tool_errors(app[name]))
            if name == 'byModel':
                if not bad:
                    bad = share_vendor_errors(app, lo, hi)
                bad.extend(unknown_model_errors(app))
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


def raw_price_errors(prices, raw_prices, models):
    """从用量里的名字重新查两份表。即使价格页没给 matchedKey，也能发现缓存漏项。"""
    bad = []
    for model in sorted(models):
        if model in prices.over or is_unknown(model):
            continue
        cached, expected = prices.key(model), raw_prices.key(model)
        if cached != expected:
            bad.append({'模型': model, '缓存': cached or '缺价', '原始表': expected or '缺价'})
        elif prices.entry(model) != raw_prices.entry(model):
            # 归一后的字典直接比较，0 与 0.0 等价。
            bad.append({'模型': model, '条目': cached, '差异': '单价或长上下文门槛不符'})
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
    ap.add_argument('--prices', help='同批 LiteLLM 原始价格表：可选，独立核对已用模型的缺价、命中条目和单价')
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

    # 1b) 同一份补充表分别补缺，防止缓存漏掉别名后改配到补充价而没被发现。
    if args.prices:
        with open(args.prices, encoding='utf-8') as f:
            raw_prices = Prices(Prices.from_raw(json.load(f))).add_extra(extra)
        used = {e.model for e in events if e.tokens > 0}
        bad = raw_price_errors(prices, raw_prices, used)
        check('已用模型与 LiteLLM 原始表的缺价、命中条目和单价一致（手填除外）', not bad, bad or {'已用模型数': len(used)})

    # 2) 概览
    today = local(gen).date()
    model_key = model_id if 'unknownTokens' in ov_app['totalCost'] else lambda e: e.model
    included = ov_app.get('gemini', {}).get('included', True)
    L, H = overview(lo_ev, lo_cs, today, model_key, included), overview(events, costs, today, model_key, included)
    check('概览 · 总 token', within(ov_app['totalTokens'], L['totalTokens'], H['totalTokens']), [ov_app['totalTokens'], L['totalTokens'], H['totalTokens']])
    cost = ov_app['totalCost']
    growth = model_growth(ov_app.get('byModel'), [L['usage']['total']])
    missing = [unpriced_for_export(s['unpriced'], cost) for s in (L, H)]
    check('概览 · 总费用、没单价的模型和未知用量',
          usage_cost_within(ov_app['totalTokens'], cost['usd'], L['usage']['total'], H['usage']['total'], growth)
          and missing[0] <= set(cost['unpricedModels']) <= missing[1]
          and ('unknownTokens' not in cost or within(cost['unknownTokens'], L['unknownTokens'], H['unknownTokens'])),
          [cost, L['totalCost'], H['totalCost'], list(map(sorted, missing)), [L['unknownTokens'], H['unknownTokens']]])
    for k in ('messages', 'activeDays', 'currentStreakDays'):
        check(f'概览 · {k}', within(ov_app[k], L[k], H[k]), [ov_app[k], L[k], H[k]])
    check('概览 · 活跃时长（分钟，允许差 1）', min(L['activeMinutes'], H['activeMinutes']) - 1 <= ov_app['activeMinutes'] <= max(L['activeMinutes'], H['activeMinutes']) + 1, [ov_app['activeMinutes'], L['activeMinutes'], H['activeMinutes']])
    peak = ov_app['peakDay']
    check('概览 · 峰值日', (peak is None) == (ov_app['totalTokens'] == 0)
          and peak_ok(peak, L['dayTokens'], H['dayTokens'], ov_app['heatmap']), [peak, L['peakDay'], H['peakDay']])
    # 导出后新增的模型可能已超过原来的第一名。按同一份概览中逐项核对的模型用量取第一名。
    if 'byModel' not in ov_app and ov_app['totalTokens'] not in (L['totalTokens'], H['totalTokens']):
        print('跳过：概览 · 最常用模型（旧版导出没有 byModel，用量介于两个截止点之间）')
    else:
        if 'byModel' not in ov_app or (L['totalTokens'] == H['totalTokens'] and H['totalTokens'] > 0):
            top = (H if ov_app['totalTokens'] == H['totalTokens'] else L)['topModel']
        else:
            top = max(ov_app['byModel'], key=lambda row: row['tokens'], default={}).get('id')
        check('概览 · 最常用模型', (ov_app['topModel'] or {}).get('model') == top, [ov_app['topModel'], top])
    heat_bad = []
    for cell in ov_app['heatmap']:
        before, after = (s['usage']['heatmap'].get(cell['date']) for s in (L, H))
        if (after is None or not within(cell['tokens'], before.tokens, after.tokens)
                or not usage_cost_within(cell['tokens'], cell['costUsd'], before, after, growth)):
            heat_bad.append(cell)
    heat_dates = {h['date'] for h in ov_app['heatmap']}
    check('概览 · 热力图每一天的 token 和费用（过完的日子一模一样）',
          not heat_bad and len(ov_app['heatmap']) == len(heat_dates) and heat_dates == H['heatmap'].keys(),
          {'天数': [len(ov_app['heatmap']), len(H['heatmap'])], '对不上': heat_bad[:5]})
    check_overview_groups(ov_app, L, H)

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
    t_today = local(hi_cut).date()
    first_day = local(min((e.ts for e in events), default=hi_cut)).date()
    for key, t_app in data['trends'].items():
        q = t_app['query']
        TL = trend(lo_ev, lo_cs, q['groupBy'], q['range'], t_today, first_day, model_key)
        TH = trend(events, costs, q['groupBy'], q['range'], t_today, first_day, model_key)
        check_trend_legend(key, t_app, TL['series'], TH['series'], data)
        chart = matching_model_trend(t_app, data)
        models_by_bucket = {r['start']: r['bySeries'] for r in chart['bars']} if chart else {}
        rows = t_app['bars']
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
            before, early_series = TL['usage'][r['start']]
            after, series = TH['usage'][r['start']]
            growth = model_growth(models_by_bucket.get(r['start']), [before])
            wrong = []
            if not within(r['totalTokens'], l['totalTokens'], h['totalTokens']):
                wrong.append('totalTokens')
            if not usage_cost_within(r['totalTokens'], r['costUsd'], before, after, growth):
                wrong.append('costUsd')
            ser = r['bySeries'].keys() | l['bySeries'].keys() | h['bySeries'].keys()
            if any(not within(r['bySeries'].get(s, 0), l['bySeries'].get(s, 0), h['bySeries'].get(s, 0)) for s in ser):
                wrong.append('bySeries')
            series_costs = r.get('costBySeries')
            if series_costs is None or series_costs.keys() != r['bySeries'].keys() or any(
                s not in series or not usage_cost_within(r['bySeries'][s], cost, early_series.get(s, Tot()), series[s], growth)
                for s, cost in series_costs.items()
            ):
                wrong.append('costBySeries')
            else:
                subtotal = sum_costs((n, series_costs[s]) for s, n in r['bySeries'].items())
                if sum(r['bySeries'].values()) != r['totalTokens']:
                    wrong.append('totalTokens')
                if not within(r['costUsd'], subtotal, subtotal):
                    wrong.append('costUsd')
            if wrong:
                bad.append({'start': r['start'], '字段': wrong, 'TokenDock': {f: r.get(f) for f in wrong}, '核对': {f: h[f] for f in wrong}})
        check(f'趋势 {key} · 每桶的用量和费用总计与分组', not bad, bad[:4] or {'桶数': len(rows)})

    # 4) 手算三个模型，和上面逐次相乘的结果核对
    hand = []
    hand_models = ('claude-opus-5-5', 'gpt-6.2-sol', 'gemini-3.8-flash-n')
    if 'byModel' not in ov_app:
        print('跳过：手算模型费用（旧版概览没有 byModel）')
        hand_models = ()
    for model in hand_models:
        app_item = next((i for i in ov_app['byModel'] if i['id'] == model), None)
        if app_item is None and not any(e.model == model and e.tokens for e in lo_ev):
            continue  # 空概览或仅在晚截止点出现的模型，没有导出行可供手算核对。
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
    import contextlib
    import io
    from pathlib import Path
    from unittest.mock import Mock, patch

    sys.stdout.reconfigure(encoding='utf-8')
    failures = []
    count = 0

    def expect(name, got, want):
        nonlocal count
        count += 1
        if got != want:
            failures.append(f'{name}：算出 {got}，应为 {want}')

    def outcomes(fn, *args, skips=None):
        # 故意改错的导出走正式核对入口，不把预期内的失败混进自测输出。
        start = len(results)
        with contextlib.redirect_stdout(io.StringIO()) as output:
            fn(*args)
        if skips is not None:
            skips.extend(line for line in output.getvalue().splitlines() if line.startswith('跳过：'))
        passed = [r['pass'] for r in results[start:]]
        del results[start:]
        return passed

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
        a, b = os.path.join(tmp, 'a'), os.path.join(tmp, 'b')
        evs = antigravity_events([a, b, os.path.join(tmp, 'missing')], 10 ** 15)

        # 编号 1318 的两个步骤只在 a 的副本和另一会话里。只有 b 的副本有编号表和第 5 步的名字。
        for path in (os.path.join(a, 'acp.db'), os.path.join(b, 'only-b.db')):
            con = sqlite3.connect(path)
            con.executemany('INSERT INTO steps VALUES (?, 15, ?)', [(6, meta), (7, meta)])
            con.commit()
            con.close()
        con = sqlite3.connect(os.path.join(b, 'acp.db'))
        con.executemany('INSERT INTO gen_metadata (data) VALUES (?)', [(gen,), (acp_gen(b'4', b'gemini-4-argon-trial'),)])
        con.commit()
        con.close()
        for folders, first in (([a, b], 'gemini-model-0'), ([b, a], 'gemini-4-argon')):
            merged = antigravity_events(folders, 10 ** 15)
            expect('Antigravity：同会话的编号表跨库补齐每一步，不影响其他会话',
                   sorted(e.model for e in merged if e.tokens == 5300), ['gemini-3.8-flash-n'] * 2 + ['gemini-model-1318'] * 2)
            expect('Antigravity：没有编号的步骤沿用首份配名结果',
                   sorted(e.model for e in merged if e.ts == 1795600005000), [first, 'gemini-model-0'])
    expect('Antigravity ACP：按步骤序号配模型名，两个目录的同一会话只算一次，空库跳过', sorted((e.ts, e.model) for e in evs),
           sorted([(1795600001000, 'gemini-4-neon'), (1795600003000, 'gemini-4-carbon'), (1795600005000, 'gemini-model-0')] * 2))

    # 同一步的较晚副本缺模型和输出，但未缓存输入更多。两库都混有截断记录。
    def step(sec, mid, unc, rd=0, out=0):
        return blob(1, field(1, sec)) + blob(9, field(1, mid) + field(2, unc) + field(5, rd) + field(3, out))

    with tempfile.TemporaryDirectory() as tmp:
        app, cli = [os.path.join(tmp, d) for d in ('app', 'cli')]
        for folder in (app, cli):
            os.mkdir(folder)
            con = sqlite3.connect(os.path.join(folder, 'same.db'))
            con.execute('CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, metadata BLOB)')
            con.execute('CREATE TABLE gen_metadata (data BLOB)')
            con.execute("INSERT INTO gen_metadata VALUES (X'80')")
            con.execute("INSERT INTO steps VALUES (0, 15, X'80')")
            if folder == app:
                con.execute('INSERT INTO steps VALUES (1, 15, ?)', (step(1795600010, 1, 3000, 100),))
            else:
                names = [b'gemini-4-neon-control', b'gemini-4-neon-b', b'gemini-4-neon-s', b'gemini-4-neon', b'gemini-4-argon-trial']
                for i, name in enumerate(names, 1):
                    con.execute('INSERT INTO gen_metadata VALUES (?)', (blob(1, blob(4, field(1, i)) + blob(19, name)),))
                    data = step(1795600000, i, 2000, 1000, 200) if i == 1 else step(1795600000, i, 10 * i)
                    con.execute('INSERT INTO steps VALUES (?, 15, ?)', (i, data))
            con.commit()
            con.close()
        con = sqlite3.connect(os.path.join(app, 'header.db'))
        con.execute('PRAGMA user_version = 1')
        con.close()
        open(os.path.join(app, 'empty.db'), 'wb').close()
        for table in ('gen_metadata', 'steps'):
            con = sqlite3.connect(os.path.join(cli, table + '.db'))
            con.execute(f'CREATE TABLE {table} (idx INTEGER)')
            con.close()
        for folders in ([app, cli], [cli, app]):
            with contextlib.redirect_stdout(io.StringIO()) as output:
                ag = antigravity_events(folders, 10 ** 15)
            expect('Antigravity：空表头库、坏行跳过，两份副本合并，不依赖读入顺序',
                   [(e.ts, e.model, e.unc, e.rd, e.out) for e in ag if e.tokens >= 1000],
                   [(1795600000000, 'gemini-4-neon', 3000, 1000, 200)])
        expect('Antigravity：只报非空缺表库的总数，不列文件名', output.getvalue().splitlines(),
               ['跳过：Antigravity 有 3 个非空库缺少 gen_metadata 或 steps 表'])
    ag_day = local(ag[0].ts).date()
    ag_prices = Prices(Prices.from_raw({'gemini-4-neon': dict(input_cost_per_token=1e-6, output_cost_per_token=2e-6)}))
    ag_costs = [ag_prices.cost(e) for e in ag]
    ag_ov = overview(ag, ag_costs, ag_day)
    ag_tr = trend(ag, ag_costs, 'model', '7d', ag_day, ag_day)
    ag_share = share(ag, ag_costs, '1d', ag_day, True)
    combined = {'gemini-4-neon': 4290, 'gemini-4-argon': 50}
    expect('四个内部别名在概览、趋势、百分比归入基础模型，按合并后的模型计费',
           ({k: v.tokens for k, v in ag_ov['byModel'].items()}, ag_tr['buckets'][ag_day.isoformat()]['bySeries'],
            {k: v['tokens'] for k, v in ag_share['byModel'].items()}, round(ag_ov['totalCost'], 9)),
           (combined, combined, combined, 0.00449))
    ag_rows = [dict(tool='gemini', model='gemini-4-neon', tokens=4290, source='litellm', matchedKey='gemini-4-neon',
                    per1M=dict(input=1, output=2), longContext=None),
               dict(tool='gemini', model='gemini-4-argon', tokens=50, source='missing', matchedKey=None)]
    expect('价格页的别名也必须合并', price_row_errors(dict(source='litellm', rows=ag_rows), ag_prices, ag, 10 ** 15), [])
    ag_rows[1]['model'] = 'gemini-4-argon-trial'
    expect('价格页漏归并要报错', bool(price_row_errors(dict(source='litellm', rows=ag_rows), ag_prices, ag, 10 ** 15)), True)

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
    expect('Zed：托管和自填提供方都记作通道', sorted(e.channel for e in evs), ['deepseek', 'zed.dev'])
    expect('Zed：没有对话库', zed_events(os.path.join(tempfile.gettempdir(), 'no-such-zed', 'threads.db'), 10 ** 15), [])

    with tempfile.TemporaryDirectory() as d:
        sdir = os.path.join(d, '--ws--', 'session-1')
        os.makedirs(sdir)
        with open(os.path.join(sdir, 'session.v4.jsonl'), 'w', encoding='utf-8') as f:
            f.write(json.dumps({'type': 'session', 'id': 'session-1', 'createdAt': 1798283983000}) + '\n')
            f.write(json.dumps({'type': 'assistant/message', 'seq': 10, 'time': 1798284373241, 'data': {
                'message': {'id': 'm1', 'source': {'model': 'deepseek/deepseek-v4.1-flash', 'provider': ' commandcode '}},
                'provider': 'backup',
                'usage': {'inputTokens': 300, 'cacheReadTokens': 2000, 'outputTokens': 50},
            }}) + '\n')
        fork = os.path.join(d, '--ws--', 'session-2')
        os.makedirs(fork)
        with open(os.path.join(sdir, 'session.v4.jsonl'), encoding='utf-8') as f:
            copied = f.read().splitlines()[1]
        with open(os.path.join(fork, 'session.v4.jsonl'), 'w', encoding='utf-8') as f:
            f.write(json.dumps({'type': 'session', 'id': 'session-2', 'isSeeded': True}) + '\n' + copied + '\n')
        devs = dsh_events(d, 10 ** 15)
        with open(os.path.join(sdir, 'session.v5.jsonl'), 'w', encoding='utf-8') as f:
            f.write(json.dumps({'type': 'assistant/message', 'seq': 11, 'time': 1798284373242, 'data': {
                'provider': 'relay', 'message': {'source': {'provider': 'bad channel'}}, 'usage': {'inputTokens': 9},
            }}) + '\n')
        dsh_unknown = next(e for e in dsh_events(d, 10 ** 15) if e.ts == 1798284373242)
    expect('DSH：消息提供方优先，不合法时回退到 data.provider，无模型名记占位名',
           (devs[0].channel, dsh_unknown.channel, dsh_unknown.model, model_id(dsh_unknown), tool_id(dsh_unknown)),
           ('commandcode', 'relay', 'dsh-unknown', 'unknown', 'other'))
    expect('DSH：读出模型和各项 token 并归 DeepSeek，分叉会话的历史副本不重复算', ([(e.ts, e.model, e.unc, e.rd, e.out) for e in devs], tool_id(devs[0])),
           ([(1798284373241, 'deepseek/deepseek-v4.1-flash', 300, 2000, 50)], 'deepseek'))

    with tempfile.TemporaryDirectory() as d:
        with open(os.path.join(d, 'session.jsonl'), 'w', encoding='utf-8') as f:
            for mid, ts, model, provider, counts in [
                ('m2', 1798284373300, 'first', None, dict(inputTokens=40, cacheWrite1hTokens=9, outputTokens=5)),
                ('m2', 1798284373300, 'second', 'commandcode', dict(inputTokens=10, cacheWrite5mTokens=7, cacheReadTokens=8, outputTokens=500)),
                (None, 1798284373500, 'first', 'relay', dict(cacheWrite5mTokens=10, cacheReadTokens=12, outputTokens=20)),
                (None, 1798284373400, 'second', 'other', dict(inputTokens=35, cacheWrite1hTokens=15, outputTokens=10)),
            ]:
                data = dict(message=dict(id=mid), model=model, provider=provider, usage=counts)
                f.write(json.dumps(dict(type='assistant/message', time=ts, seq=12, data=data)) + '\n')
        duplicates = dsh_events(d, 10 ** 15)
    expect('DSH：按消息或会话序号合并，取首份模型、首个非空通道、最早时间及各项最大值',
           [(e.ts, e.model, e.channel, e.unc, e.w5, e.w1, e.rd, e.out) for e in duplicates],
           [(1798284373300, 'first', 'commandcode', 40, 7, 9, 8, 500), (1798284373400, 'first', 'relay', 35, 10, 15, 12, 20)])

    with tempfile.TemporaryDirectory() as d:
        ts = 1795564800123  # 2026-11-25 00:00:00.123 UTC
        with open(os.path.join(d, 'session.jsonl'), 'w', encoding='utf-8') as f:
            for mid, fields, output, channel in [
                ('repeat', dict(time=ts), 5, None),
                ('repeat', dict(timestamp=ts), 500, 'relay'),
                ('iso', dict(time='2026-11-25T00:00:00.123999Z', timestamp=ts + 1), 7, None),
                ('iso', dict(time=0, timestamp='2026-11-25T08:00:00.123+08:00'), 8, 'backup'),
                ('bad', dict(time='bad', timestamp=True), 99, None),
                ('late', dict(time=ts + 1, timestamp=ts), 99, None),
            ]:
                data = dict(message=dict(id=mid), provider=channel, usage=dict(outputTokens=output))
                f.write(json.dumps(dict(type='assistant/message', data=data, **fields)) + '\n')
        timed = dsh_events(d, ts + 1)
    expect('DSH：time 与 timestamp 指向同一消息，保留更大的输出和后补通道',
           [(e.ts, e.out, e.channel) for e in timed], [(ts, 500, 'relay'), (ts, 8, 'backup')])
    expect('DSH：合法毫秒取整，日期和 UTC、GMT 字符串可解析，上下限均能取到',
           [dsh_ms(v) for v in (ts + 0.9, '2000-01-01', '2026-11-25 00:00:00 UTC',
                                'Wed, 25 Nov 2026 00:00:00 GMT', 8_640_000_000_000_000)],
           [ts, 946_684_800_000, ts - 123, ts - 123, 8_640_000_000_000_000])
    expect('DSH：本地时间、次日零点、扩展年份上限和越界',
           [dsh_ms(v) for v in ('2026-11-25T00:00', '2026/11/25', '2026-11-24T24:00:00Z',
                                '+275760-09-13T00:00:00Z', '+275760-09-13T00:00:00.001Z')],
           [int(dt.datetime(2026, 11, 25).timestamp()) * 1000] * 2 + [ts - 123, 8_640_000_000_000_000, None])
    expect('DSH：拒绝越界、非有限、布尔和坏字符串',
           [dsh_ms(v) for v in (946_684_799_999, 8_640_000_000_000_001, float('nan'), float('inf'),
                                True, '1999-12-31T23:59:59Z', 'bad', str(ts))], [None] * 8)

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
    odd = Prices(Prices.from_raw({'qwen-odd': {'tiered_pricing': [
        part(0, 32768, 1e-6, 2e-6), part(32768, 65536, 4e-6, 8e-6)]}}))
    expect('分段门槛保留 32768，恰好到门槛仍按第一段，超过一个 token 整次换价',
           (odd.tier('qwen-odd'), [odd.cost(Ev('zed', 'qwen-odd', 0, n, 0, 0, 0, 0)) for n in (32768, 32769)]),
           (32768, [32768 * 1e-6, 32769 * 4e-6]))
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
    exact_tier = dict(input_cost_per_token_above_32768_tokens=3e-6, output_cost_per_token_above_32768_tokens=6e-6,
                      cache_read_input_token_cost_above_32768_tokens=1e-7, cache_creation_input_token_cost_above_32768_tokens=4e-6)
    segments = [part(0, 40000, 1e-6, 2e-6), part(40000, 80000, 5e-6, 9e-6)]
    mixed_tiers = Prices(Prices.from_raw({
        'plain': {**base, **exact_tier},
        'small-raw': dict(exact_tier, tiered_pricing=segments, input_cost_per_token_above_33k_tokens=7e-6, output_cost_per_token_above_33k_tokens=8e-6),
        'small-k': dict(exact_tier, tiered_pricing=segments, input_cost_per_token_above_32k_tokens=7e-6, output_cost_per_token_above_32k_tokens=8e-6),
        'small-part': dict(tiered_pricing=segments, input_cost_per_token_above_50k_tokens=7e-6, output_cost_per_token_above_50k_tokens=8e-6),
        'zero-limit': dict(tiered_pricing=[part(0, 0, 1e-6, 2e-6), segments[1]]),
        'negative-limit': dict(tiered_pricing=[part(0, -1, 1e-6, 2e-6), segments[1]]),
    }))
    expect('不带 k 的门槛保留 token 原数，并读取同档缓存价',
           (mixed_tiers.tier('plain'), mixed_tiers.rates('plain', True)), (32768, (3e-6, 6e-6, 1e-7, 4e-6, 4e-6)))
    expect('显式原数、千倍和分段表按最小门槛取同一档的单价',
           [(mixed_tiers.tier(k), mixed_tiers.rates(k, True)[:2]) for k in ('small-raw', 'small-k', 'small-part')],
           [(32768, (3e-6, 6e-6)), (32000, (7e-6, 8e-6)), (40000, (5e-6, 9e-6))])
    expect('分段首段上限非正时保留基础价，不设阶梯',
           [(mixed_tiers.tier(k), mixed_tiers.rates(k, True)[:2]) for k in ('zero-limit', 'negative-limit')], [(None, (1e-6, 2e-6))] * 2)
    first = part(0, 32000, 1e-6, 2e-6)
    explicit = dict(input_cost_per_token_above_32000_tokens=7e-6, output_cost_per_token_above_32k_tokens=8e-6,
                    cache_read_input_token_cost_above_32000_tokens=1e-7, cache_creation_input_token_cost_above_32k_tokens=4e-6)
    same = Prices(Prices.from_raw({
        'qwen-parts': dict(input_cost_per_token_above_32k_tokens=3e-6, tiered_pricing=[first, part(32000, 64000, 3e-6, 6e-6)]),
        'qwen-explicit': {**base, **explicit},
        'qwen-mixed': dict(explicit, output_cost_per_token_above_32000_tokens=9e-6,
                           tiered_pricing=[first, dict(input_cost_per_token=None, output_cost_per_token=6e-6, cache_read_input_token_cost=0)]),
    }))
    expect('分段表与 32k 写法并存，超过门槛一个 token 整次按第二段收费',
           [round(same.cost(Ev('zed', 'qwen-parts', 0, n, 0, 0, 0, 0)), 9) for n in (32000, 32001)], [0.032, 0.096003])
    expect('原数和千倍写法互补，第二段优先且零价有效',
           [same.rates(k, True) for k in ('qwen-explicit', 'qwen-mixed')],
           [(7e-6, 8e-6, 1e-7, 4e-6, 4e-6), (7e-6, 6e-6, 0, 4e-6, 4e-6)])
    second = part(32000, 128000, 3e-6, 6e-6)
    mixed_direct = Prices(Prices.from_raw({
        'qwen-direct': dict(base, input_cost_per_token_above_32k_tokens=3e-6, output_cost_per_token_above_32k_tokens=6e-6,
                            input_cost_per_token_above_32000_tokens=7e-6, tiered_pricing=[part(0, 32000, 9e-6, 18e-6), second]),
        'opencode/gpt-5.5': dict(input_cost_per_token=5e-6, output_cost_per_token=30e-6,
                                tiered_pricing=[part(0, 272000, 5e-6, 30e-6), part(272000, 1050000, 1e-5, 45e-6)]),
        'offset': dict(base, tiered_pricing=[part(1, 32000, 9e-6, 18e-6), second]),
        'fraction': dict(base, tiered_pricing=[part(0, 1.5, 9e-6, 18e-6), second]),
        'incomplete': dict(base, tiered_pricing=[first, {'input_cost_per_token': 3e-6}]),
    }))
    expect('普通价与三种阶梯并存，门槛内用普通价，超过门槛用第二段',
           [round(mixed_direct.cost(Ev('zed', 'qwen-direct', 0, n, 0, 0, 0, 0)), 9) for n in (32000, 32001)], [0.032, 0.096003])
    expect('普通价和分段表并存，无显式阶梯仍取第二段',
           (mixed_direct.tier('opencode/gpt-5.5'), mixed_direct.rates('opencode/gpt-5.5', True)[:2]), (272000, (1e-5, 45e-6)))
    expect('首段起点或上限错误、第二段缺输出价，保留普通价而没有阶梯',
           [(mixed_direct.tier(k), mixed_direct.rates(k, False)[:2]) for k in ('offset', 'fraction', 'incomplete')],
           [(None, (1e-6, 2e-6))] * 3)
    direct = Prices(Prices.from_raw({
        'target': raw['gpt-x'], 'own': dict(base, alias_of='target'), 'via': {'alias_of': 'own'},
        'dangling': dict(base, alias_of='absent'), 'broken': dict(base, input_cost_per_token=-1, alias_of='target'),
    }))
    expect('完整单价在别名链中也不继承缓存价和阶梯，悬空照用，越界不回退',
           [(direct.rates(k, False), direct.tier(k)) for k in ('own', 'via', 'dangling', 'broken')],
           [((1e-6, 2e-6, 1e-6, 1e-6, 1e-6), None)] * 3 + [(None, None)])
    invalid = {
        'negative': dict(base, input_cost_per_token=-1), 'alias-invalid-target': {'alias_of': 'negative'},
        'whole': dict(base, output_cost_per_token=1), 'text': dict(base, input_cost_per_token='0'),
        'boolean': dict(base, output_cost_per_token=False), 'read': dict(base, cache_read_input_token_cost=1.1),
        'write': dict(base, cache_creation_input_token_cost=-1), 'hour': dict(base, cache_creation_input_token_cost_above_1hr=1),
        'long-in': dict(raw['gpt-x'], input_cost_per_token_above_272k_tokens=-1),
        'long-out': dict(raw['gpt-x'], output_cost_per_token_above_272k_tokens=1),
        'long-read': dict(raw['gpt-x'], cache_read_input_token_cost_above_272k_tokens=1),
        'plain-in': {**base, **exact_tier, 'input_cost_per_token_above_32768_tokens': -1},
        'plain-out': {**base, **exact_tier, 'output_cost_per_token_above_32768_tokens': 1},
        'plain-cache': {**base, **exact_tier, 'cache_creation_input_token_cost_above_32768_tokens': 1.5},
        'parts': {'tiered_pricing': [part(0, 12345, 0, 0), dict(part(12345, 23456, 0, 0), cache_creation_input_token_cost=-1)]},
    }
    expect('原始表剔除基础价、缓存价或阶梯价越界的条目和别名，必填价必须是数字', Prices.from_raw(invalid), {})
    partial = Prices.from_raw({'test': dict(raw['gpt-x'], cache_read_input_token_cost='0', output_cost_per_token_above_272k_tokens=True)})
    expect('非数字的可选缓存价和不完整的阶梯视为缺项', (partial['test']['cacheRead'], partial['test']['long']), (None, None))
    alias = 'gemini/gemini-4-helium'
    incomplete = Prices({k: v for k, v in p.cat.items() if k != alias})
    expect('原始表能发现缓存和价格页都没配到的别名',
           raw_price_errors(incomplete, p, {'gemini-4-helium', 'both-missing'}),
           [{'模型': 'gemini-4-helium', '缓存': '缺价', '原始表': alias}])
    incomplete.add_extra({alias: p.cat[alias]})
    expect('补充表同价也不能掩盖缓存漏项', bool(raw_price_errors(incomplete, p, {'gemini-4-helium'})), True)
    same_key = Prices({'gpt-x': dict(p.cat['gpt-x'], cacheRead=0)}, {'gemini-4-helium': p.cat[alias]})
    expect('原始表跳过手填，但命中同名条目仍要逐项比价',
           [r['模型'] for r in raw_price_errors(same_key, p, {'gemini-4-helium', 'gpt-x'})], ['gpt-x'])
    placeholders = Prices({'dsh-unknown': p.cat['gpt-x']})
    expect('DSH 占位名只计用量，不计费，也不列可填单价',
           (placeholders.cost(dsh_unknown), price_row_errors({'rows': []}, placeholders, [dsh_unknown], 10 ** 15)),
           (None, []))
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
        ('DeepSeek/DeepSeek-V4-Flash', 5e-7), ('DEEPSEEK-Pro', 5e-7), ('relay/DeepSeek-V4-Pro', 1e-6),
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
        con = sqlite3.connect(path)
        con.execute('ALTER TABLE usage_events ADD COLUMN channel TEXT')
        con.execute("UPDATE usage_events SET channel = 'zed.dev' WHERE tool = 'zed'")
        con.commit()
        con.close()
        with_channels = read_usage(path, cutoff)
        expect('用量库有通道就读，没有这一列的旧库仍可核对',
               ([e.channel for e in usage if e.tool == 'zed'], [e.channel for e in with_channels if e.tool == 'zed']),
               ([None], ['zed.dev']))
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
    history = unnamed + [Ev('codex', 'unknown', midnight - 1, 30, 0, 0, 0, 0),
                         Ev('dsh', 'dsh-unknown', midnight, 10, 0, 0, 0, 0),
                         Ev('grok', 'unknown', midnight + 24 * hour, 50, 0, 0, 0, 0)]
    expect('概览模型厂商：合并未知模型，按设置排除 Antigravity，不计次日用量',
           overview(history, [None] * len(history), today, included=False)['modelVendorTokens'],
           {'unknown': {'codex': 30, 'other': 10}})
    unknowns = {'unknown', 'gemini-model-0', 'gpt-z'}
    expect('新导出不把占位名列为缺价，旧格式保留原名单',
           (unpriced_for_export(unknowns, {'unknownTokens': 20}), unpriced_for_export(unknowns, {})), ({'gpt-z'}, unknowns))

    # 同一厂商来自三个客户端，同一外接通道跨客户端，DSH 同时有默认和外接通道。
    routed = [Ev('zed', 'gpt-x', midnight, 20, 0, 0, 0, 0, 'bridge'), Ev('dsh', 'gpt-x', midnight, 30, 0, 0, 0, 0, 'bridge'),
              Ev('dsh', 'dsh-unknown', midnight, 10, 0, 0, 0, 0), Ev('claude', 'gpt-z', midnight, 40, 0, 0, 0, 0)]
    routed_costs = [p.cost(e) for e in routed]
    routed_ov = overview(routed, routed_costs, today)

    def breakdown(key, tokens, cost, unknown=0, missing=()):
        return dict(id=key, tokens=tokens, sharePercent=tokens, costUsd=cost, unknownTokens=unknown, unpricedModels=list(missing))

    legacy = {'totalTokens': 100, 'totalCost': dict(usd=100e-6, unknownTokens=10, unpricedModels=['gpt-z']),
              'byTool': [breakdown('codex', 90, 100e-6, missing=['gpt-z']), breakdown('other', 10, None, 10)],
              'byModel': [breakdown('gpt-x', 50, 100e-6), breakdown('unknown', 10, None, 10), breakdown('gpt-z', 40, None, missing=['gpt-z'])]}
    harness = [breakdown('zed', 20, 40e-6), breakdown('dsh', 40, 60e-6, 10), breakdown('claude', 40, None, missing=['gpt-z'])]
    channels = [breakdown('bridge', 50, 100e-6), breakdown('direct:dsh', 10, None, 10), breakdown('direct:claude', 40, None, missing=['gpt-z'])]
    skips = []
    for title, report, expected in [
        ('旧导出缺客户端和通道', legacy, [True, True]),
        ('只缺客户端要报错', dict(legacy, byChannel=channels), [True, True, False, True]),
        ('只缺通道要报错', dict(legacy, byHarness=harness), [True, True, True, False]),
        ('按客户端和通道分别合计', dict(legacy, byHarness=harness, byChannel=channels), [True] * 4),
        ('互换客户端和通道要报错', dict(legacy, byHarness=channels, byChannel=harness), [True, True, False, False]),
    ]:
        expect('概览：' + title, outcomes(check_overview_groups, report, routed_ov, routed_ov, skips=skips), expected)
    expect('概览：仅两组都缺时提示一次跳过', skips, ['跳过：概览 · 按客户端和通道分组（旧版导出没有这些字段）'])
    empty_ov = overview([], [], today)
    expect('概览：各行缺价名单都在范围内，但总计漏列 gpt-z',
           outcomes(check_overview_groups, dict(legacy, totalCost=dict(legacy['totalCost'], unpricedModels=[])),
                    empty_ov, routed_ov), [False, False])
    # 行里没有 unknownTokens 时，分组合计都是 0，仍须核对 unknown 行的 tokens。
    unknown_ov = overview(unnamed, [None], today)
    unknown_row = dict(tokens=20, costUsd=None, unpricedModels=[])
    lost = dict(totalTokens=20, totalCost=dict(usd=None, unknownTokens=0, unpricedModels=[]),
                byTool=[dict(unknown_row, id='gemini')], byModel=[dict(unknown_row, id='unknown')])
    expect('概览：总计的未知用量在上下限内，却漏掉同一份概览的 20 个 unknown token',
           outcomes(check_overview_groups, lost, empty_ov, unknown_ov), [True, False])
    # 早截止点只有通道 A，B 在导出前才出现。两行各占 50% 也不能把概览的 100 变成 200。
    arrivals = [Ev('dsh', 'gpt-x', midnight, 100, 0, 0, 0, 0, 'A'),
                Ev('zed', 'claude-x', cutoff - 1, 100, 0, 0, 0, 0, 'B')]
    early = overview(arrivals[:1], [1], today)
    late = overview(arrivals, [1, 1], today)
    only_a = dict(totalTokens=100, totalCost=dict(usd=1, unknownTokens=0, unpricedModels=[]))
    doubled = dict(only_a)
    for key, a, b in [('byTool', 'codex', 'claude'), ('byModel', 'gpt-x', 'claude-x'),
                      ('byHarness', 'dsh', 'zed'), ('byChannel', 'A', 'B')]:
        only_a[key] = [breakdown(a, 100, 1)]
        doubled[key] = [dict(breakdown(k, 100, 1), sharePercent=50) for k in (a, b)]
    expect('概览：只含 A 时无需列出新增的 B', outcomes(check_overview_groups, only_a, early, late), [True] * 4)
    zero_model = dict(only_a, byModel=only_a['byModel'] + [breakdown('claude-x', 0, 0)])
    expect('概览：两截止点之间才出现的 claude-x 只有正用量，不能列零用量行',
           outcomes(check_overview_groups, zero_model, early, late), [True, False, True, True])
    zero_event = Ev('zed', 'claude-x', cutoff - 2, 0, 0, 0, 0, 0, 'B')
    late_with_zero = overview([arrivals[0], zero_event, arrivals[1]], [1, 0, 1], today)
    expect('概览：claude-x 在正用量之前另有零用量记录，允许同一行',
           outcomes(check_overview_groups, zero_model, early, late_with_zero), [True] * 4)
    wrong = dict(only_a, byModel=[dict(only_a['byModel'][0], tool='claude')])
    expect('概览：gpt-x 的 100 token 全属 codex，不能标为 claude',
           outcomes(check_overview_groups, wrong, early, early), [True, False, True, True])
    expect('概览：A、B 各 100 合计翻倍', outcomes(check_overview_groups, doubled, early, late), [False] * 4)
    for label, rows in [('缺早截止点的 A', [breakdown('B', 100, 1)]), ('多出 C', [breakdown('C', 100, 1)]),
                        ('重复 A', only_a['byChannel'] * 2), ('占比错误', [dict(only_a['byChannel'][0], sharePercent=50)])]:
        expect('概览：' + label, outcomes(check_overview_groups, dict(only_a, byChannel=rows), early, late), [True] * 3 + [False])
    # 总量及每行均在上下限内，单独改费用或未知用量的合计也要报错。
    mixed = [Ev('dsh', m, midnight, 100, 0, 0, 0, 0, 'A') for m in ('gpt-x', 'dsh-unknown')]
    limit = overview(mixed, [1, None], today)['byChannel']
    for usd, unknown, ok in [(0.6, 40, True), (0.7, 40, False), (0.6, 50, False)]:
        errors = breakdown_errors([breakdown('A', 100, 0.6, 40)], {}, limit, 100, dict(usd=usd, unknownTokens=unknown), False)
        expect(f'概览：费用合计 {usd}，未知用量合计 {unknown}', not errors, ok)
    expect('空范围、全缺价、免费和部分缺价的合计',
           [sum_costs(pairs) for pairs in ([], [(0, 0), (1, None)], [(1, 0)], [(1, None), (2, 3)])],
           [0, None, 0, 3])

    # 同名模型由 Zed（other）和 Codex 共用。两个截止点都是 codex 领先，中间也可能是 other 领先。
    def shared_overview(codex, other):
        logs = [Ev(client, 'internal', midnight, n, 0, 0, 0, 0) for client, n in [('zed', other), ('codex', codex)]]
        return overview(logs, [None, None], today)

    def shared_row(key, n):
        return breakdown(key, n, None, missing=['internal'])

    for title, lower, upper, split, tool, ok in [
        ('厂商合计只有 10，即使晚截止点已增至 70 也无法反超', (0, 0), (90, 70), (90, 10), 'other', False),
        ('中途反超', (40, 10), (100, 60), (45, 55), 'other', True),
        ('扣掉另一家下限后无法反超', (55, 10), (100, 60), (55, 45), 'other', False),
        ('达到上限也分不完总量', (40, 10), (100, 49), (51, 49), 'other', False),
        ('最多只能并列', (40, 10), (100, 50), (50, 50), 'other', False),
        ('并列取 ID 靠前的厂商', (50, 50), (50, 50), (50, 50), 'codex', True),
        ('并列不取先读到的厂商', (50, 50), (50, 50), (50, 50), 'other', False),
    ]:
        app = dict(totalTokens=100, totalCost=dict(usd=None, unpricedModels=['internal']),
                   byTool=[shared_row('codex', split[0]), shared_row('other', split[1])],
                   byModel=[dict(shared_row('internal', 100), tool=tool)])
        expect('概览模型厂商：' + title, outcomes(check_overview_groups, app, shared_overview(*lower), shared_overview(*upper)),
               [True, ok])

    bar = dict(totalTokens=100, costUsd=1, bySeries={'codex': 100}, costBySeries={'codex': 1})
    for title, series, expected in [('只含 A', only_a['byTool'], True), ('合计翻倍', doubled['byTool'], False)]:
        chart = dict(query=dict(groupBy='tool'), series=series, bars=[bar])
        expect('趋势：' + title, outcomes(check_trend_legend, '7d', chart, early['byTool'], late['byTool']), [expected])

    chart = dict(query=dict(groupBy='tool'), series=[breakdown(k, 50, 0.5) for k in ('codex', 'claude')],
                 bars=[dict(bar, bySeries={'codex': 40, 'claude': 60}, costBySeries={'codex': 0.4, 'claude': 0.6})])
    expect('趋势：总计相同，分桶的 40 / 60 与图例的 50 / 50 不符',
           outcomes(check_trend_legend, '7d', chart, {}, late['byTool']), [False])
    # 保持图例合计与桶总计一致，只有桶内多出的系列无法和图例配对。
    extra_bar = dict(bar, bySeries={'codex': 100, 'claude': 10}, costBySeries={'codex': 1, 'claude': 0.1})
    expect('趋势：图例漏掉桶里新增的 Claude',
           outcomes(check_trend_legend, '7d', dict(chart, series=only_a['byTool'], bars=[extra_bar]),
                    early['byTool'], late['byTool']), [False])

    limit = overview(mixed, [1, None], today)['byHarness']
    bar = dict(start=today.isoformat(), totalTokens=100, costUsd=0.6, bySeries={'dsh': 100}, costBySeries={'dsh': 0.6})
    model_bar = dict(bar, bySeries={'gpt-x': 60, 'unknown': 40}, costBySeries={'gpt-x': 0.6, 'unknown': None})
    models = dict(query=dict(groupBy='model', range='7d'), bars=[model_bar])
    for n, expected in [(40, True), (50, False)]:
        chart = dict(query=dict(groupBy='harness', range='7d'), series=[breakdown('dsh', 100, 0.6, n)], bars=[bar])
        expect(f'趋势：同一范围内客户端未知用量 {n} 对照模型的 40',
               outcomes(check_trend_legend, '7d', chart, {}, limit, dict(trends={'model': models})), [expected])
    later = dict(models, bars=[dict(model_bar, totalTokens=110, bySeries={'gpt-x': 60, 'unknown': 50})])
    expect('趋势：模型分桶已变化，不拿较晚的未知用量强行核对',
           trend_unknown_total(chart, 100, dict(trends={'model': later})), None)

    routed_tr = trend(routed, routed_costs, 'harness', '7d', today, today)
    bucket = routed_tr['buckets'][today.isoformat()]
    expect('客户端趋势图例、桶内用量和费用同按客户端分组',
           ({k: v.tokens for k, v in routed_tr['series'].items()}, bucket['bySeries'],
            {k: round(c, 9) if c is not None else None for k, c in bucket['costBySeries'].items()}),
           ({'zed': 20, 'dsh': 40, 'claude': 40}, {'zed': 20, 'dsh': 40, 'claude': 40}, {'zed': 40e-6, 'dsh': 60e-6, 'claude': None}))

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
    skips = []
    old_share = {'overview': dict(report, modelTiers=tiers), 'share': {'1d': one}}
    with contextlib.suppress(ValueError):
        failures.append(f'长度超出末尾的截断记录应报错，wire 却读出 {wire(bytes([18, 5, 97, 98]), blobs=(2,))}')
    with contextlib.suppress(ValueError):
        failures.append(f'长度超出末尾的截断记录应报错，repeated_blobs 却读出 {repeated_blobs(bytes([18, 5, 97, 98]), 2)}')
    growing, done = [{'d2': 5}, {'d2': 9}], [{'d1': 9}, {'d1': 9}]
    expect('峰值日：今天还在涨时落在两个截止点之间算对，过完的日子要一模一样',
           [peak_ok({'date': d, 'tokens': n}, *pair, [dict(date=d, tokens=n)])
            for d, n, pair in (('d2', 7, growing), ('d2', 10, growing), ('d1', 9, done), ('d1', 8, done), ('d3', 9, done))],
           [True, False, True, False, False])
    for day, tokens, yesterday_n, today_n, ok in [
        ('d1', 145, 100, 90, False), ('d1', 145, 145, 90, False), ('d2', 120, 100, 125, False),
        ('d1', 100, 100, 125, False), ('d2', 125, 100, 125, True), ('d2', 130, 100, 125, False),
        ('d1', 100, 100, 100, True), ('d2', 100, 100, 100, False),
    ]:
        heat = [dict(date='d1', tokens=yesterday_n), dict(date='d2', tokens=today_n)]
        expect(f'峰值日：{day} {tokens}，热力图 {yesterday_n} / {today_n}，并列取最早',
               peak_ok(dict(date=day, tokens=tokens), {'d1': 100}, {'d1': 100, 'd2': 150}, heat), ok)
    expect('峰值日：无用量可以没有峰值，有用量不能缺峰值',
           (peak_ok(None, None, None), peak_ok(None, {}, {'d2': 50}, [dict(date='d2', tokens=20)])), (True, False))
    expect('峰值日：允许热力图窗口之前的历史峰值',
           peak_ok(dict(date='d1', tokens=100), {'d1': 100}, {'d1': 100, 'd2': 150}, [dict(date='d2', tokens=90)]), True)
    expect('只导出 1 天也核对两种分组和级别',
           outcomes(check_share_and_tiers, old_share, p, usage, costs, usage, costs, skips=skips), [True] * 4)
    expect('概览和百分比都缺客户端时提示跳过', skips, ['跳过：百分比 1d · 按客户端分组（旧版导出没有这些字段）'])

    def items(amounts):
        return [dict(row, id=k) for k, row in share_rows(amounts).items()]

    def share_checks(export, before, after, prices=p):
        return outcomes(check_share_and_tiers, {'overview': {}, 'share': {'1d': export}}, prices,
                        before, [prices.cost(e) for e in before], after, [prices.cost(e) for e in after])

    clients = items({'claude': (20, 80e-6), 'codex': (70, 80e-6), 'zed': (10, 20e-6)})
    expect('概览有客户端分组而百分比缺少时要报错',
           outcomes(check_share_and_tiers, dict(old_share, overview=dict(report, byHarness=clients)), p, usage, costs, usage, costs),
           [True, True, True, False])
    expect('百分比核对客户端用量、费用和两种占比', share_checks(dict(one, byHarness=clients), usage, usage), [True] * 4)
    expect('百分比误用厂商替换客户端要报错', share_checks(dict(one, byHarness=one['byTool']), usage, usage), [True] * 3 + [False])
    bad_vendor = [dict(one['byModel'][0], tool='other'), *one['byModel'][1:]]
    expect('百分比模型行标错厂商要报错', share_checks(dict(one, byModel=bad_vendor), usage, usage), [True, True, False])

    # 历史总量一直由 Codex 领先。只看今天，早晚两个截止点之间 Zed 可以反超。
    history = [Ev('codex', 'internal', midnight - 1, 500, 0, 0, 0, 0)]
    history += [Ev(client, 'internal', midnight + i, n, 0, 0, 0, 0)
                for i, (client, n) in enumerate([('codex', 40), ('zed', 10), ('zed', 50), ('codex', 60)])]
    for codex, tool, ok in [(45, 'other', True), (45, 'codex', False), (50, 'codex', True), (50, 'other', False)]:
        current = dict(one, totalCost=dict(usd=None), byTool=items({'codex': (codex, None), 'other': (100 - codex, None)}),
                       byModel=[dict(items({'internal': (100, None)})[0], tool=tool)])
        expect(f'百分比按当天厂商合计判定反超和并列，Codex {codex}，标为 {tool}',
               share_checks(current, history[:3], history), [True, True, ok])

    # 两个模型共用一家厂商。扣除独占模型的 60 后，internal 的 40 里只能有 10 归 Codex。
    both = [Ev(client, model, midnight, n, 0, 0, 0, 0)
            for client, model, n in [('codex', 'gpt-missing', 60), ('codex', 'internal', 40), ('zed', 'internal', 40)]]
    for tool, ok in [('other', True), ('codex', False)]:
        models = items({'gpt-missing': (60, None), 'internal': (40, None)})
        models[1]['tool'] = tool
        current = dict(one, totalCost=dict(usd=None), byTool=items({'codex': (70, None), 'other': (30, None)}), byModel=models)
        expect('百分比扣除其他模型份额后判定共用模型厂商 ' + tool, share_checks(current, [], both), [True, True, ok])

    # 两家从各 100 增到各 200。两组单独核对都在范围内，合计和各自占比也都正确。
    growing = [Ev(client, model, midnight + i, 100, 0, 0, 0, 0)
               for i in (1, 2) for client, model in (('claude', 'claude-a'), ('codex', 'gpt-a'))]
    equal = Prices(Prices.from_raw({'claude-a': base, 'gpt-a': base}))
    between = dict(one, totalTokens=300, totalCost={'usd': 300e-6},
                   byTool=items({'claude': (200, 200e-6), 'codex': (100, 100e-6)}),
                   byModel=items({'claude-a': (100, 100e-6), 'gpt-a': (200, 200e-6)}))
    expect('截止点之间按模型和按厂商的用量矛盾', share_checks(between, growing[:2], growing, equal), [True, True, False])
    wrong_cost = dict(between, byTool=items({'claude': (150, 140e-6), 'codex': (150, 160e-6)}),
                      byModel=items({'claude-a': (150, 150e-6), 'gpt-a': (150, 150e-6)}))
    expect('截止点之间用量一致但费用矛盾', share_checks(wrong_cost, growing[:2], growing, equal), [True, True, False])
    split = [Ev(client, name, midnight, n, 0, 0, 0, 0) for client, name, n in (
        ('codex', 'unknown', 10), ('antigravity', 'gemini-model-1', 20), ('dsh', 'dsh-unknown', 30),
        ('codex', 'internal', 40), ('zed', 'internal', 50), ('zed', 'internal', 60))]
    multi = dict(one, totalTokens=150, totalCost={'usd': None},
                 byTool=items({'codex': (50, None), 'gemini': (20, None), 'other': (80, None)}),
                 byModel=items({'unknown': (60, None), 'internal': (90, None)}))
    expect('合并的未知模型和厂商不明的同名模型可以各自跨厂商', share_checks(multi, split[:2], split), [True] * 3)
    for n, ok in [(60, True), (30, False)]:
        expect(f'百分比：未知用量 {n} 在上下限内，须等于模型行的 60',
               share_checks(dict(multi, totalCost=dict(usd=None, unknownTokens=n)), split[:2], split), [True, True, ok])
    expect('百分比：未导出 unknown 行时，未知用量须为零',
           share_checks(dict(one, totalCost=dict(usd=180e-6, unknownTokens=10)), usage, usage + unnamed), [True, True, False])
    hidden = [dict(multi['byModel'][0], unknownTokens=30), multi['byModel'][1]]
    expect('百分比漏掉 DSH 未知用量要报错',
           share_checks(dict(multi, totalCost=dict(usd=None, unknownTokens=30), byModel=hidden), split[:-1], split[:-1]),
           [False, True, False])

    # 两个模型各 100，每家可在 10 到 100 之间变化。单家都能取到 80，前两家却不能同时取到。
    pairs = [('codex', 'A'), ('antigravity', 'A'), ('dsh', 'B'), ('grok', 'B')]
    two_models = [Ev(client, model, midnight + i, n, 0, 0, 0, 0)
                  for i, n in enumerate((10, 90)) for client, model in pairs]
    vendor_ids = ['codex', 'gemini', 'other', 'grok']
    for priced in (False, True):
        rates = Prices(Prices.from_raw({'A': base, 'B': base} if priced else {}))
        unit = 1e-6 if priced else None
        half = 100 * unit if priced else None
        quarter = 50 * unit if priced else None
        valid = dict(one, totalTokens=200, totalCost=dict(usd=2 * half if priced else None),
                     byModel=items({'A': (100, half), 'B': (100, half)}),
                     byHarness=items({client: (50, quarter) for client, _ in pairs}),
                     byTool=items({k: (50, quarter) for k in vendor_ids}))
        skew = dict(zip(vendor_ids, (80, 80, 20, 20)))
        wrong = items({k: (50, n * unit) if priced else (n, None) for k, n in skew.items()})
        expect(f'百分比：两组厂商各分 100，定价={priced}', share_checks(valid, two_models[:4], two_models, rates), [True] * 4)
        expect('百分比：GPT 和 Gemini 超出 A 的' + ('费用' if priced else '用量'),
               share_checks(dict(valid, byTool=wrong), two_models[:4], two_models, rates), [True, True, False, True])

    # 厂商数值保持 Claude 80、GPT 20，只交换 tool。模型、客户端的 tool 不要求与 id 相同。
    fixed = [Ev('claude', 'claude-a', midnight, 80, 0, 0, 0, 0), Ev('codex', 'gpt-a', midnight, 20, 0, 0, 0, 0)]
    fixed_ov = overview(fixed, [equal.cost(e) for e in fixed], today)
    models = [dict(breakdown(e.model, e.tokens, equal.cost(e)), tool=e.tool, costSharePercent=e.tokens) for e in fixed]
    tools = [dict(row, id=row['tool']) for row in models]
    bar = dict(totalTokens=100, costUsd=100e-6, bySeries={'claude': 80, 'codex': 20}, costBySeries={'claude': 80e-6, 'codex': 20e-6})
    for title, rows, ok in [('正确', tools, True), ('对调', [dict(a, tool=b['id']) for a, b in zip(tools, reversed(tools))], False),
                            ('旧版无字段', [breakdown(e.tool, e.tokens, equal.cost(e)) | dict(costSharePercent=e.tokens) for e in fixed], True)]:
        app = dict(one, totalCost=dict(usd=100e-6), byModel=models, byTool=rows)
        expect('概览厂商 tool ' + title, outcomes(check_overview_groups, app, fixed_ov, fixed_ov), [ok, True])
        expect('百分比厂商 tool ' + title, share_checks(dict(app, byHarness=tools), fixed, fixed, equal), [True, ok, True, True])
        chart = dict(query=dict(groupBy='tool'), series=rows, bars=[bar])
        expect('趋势图例厂商 tool ' + title, outcomes(check_trend_legend, '7d', chart, fixed_ov['byTool'], fixed_ov['byTool']), [ok])

    # 新增一个厂商唯一的模型，删键后仍恰好匹配早截止点的整张表。
    before = [e for e in usage if e.model != 'claude-x']
    before_costs = [p.cost(e) for e in before]
    earlier = {k: v for k, v in tiers.items() if k != 'claude-x'}
    for label, tokens, table, ok in [('漏掉新模型', 30, earlier, False), ('多出零用量模型', 0, tiers, False), ('跳过零用量', 0, earlier, True)]:
        rows = [dict(id=k, tokens=tokens if k == 'claude-x' else v['tokens']) for k, v in daily['byModel'].items()]
        data = {'overview': dict(report, byModel=rows, modelTiers=table)}
        expect('级别表键集合：' + label, outcomes(check_share_and_tiers, data, p, before, before_costs, usage, costs), [ok])

    # 早截止点只有 gpt-x。概览生成时新增同价的 gpt-x-low，随后 gpt-x 反超且新增 gpt-z。
    growing = [Ev('codex', m, midnight + i, n, 0, 0, 0, 0)
               for i, (m, n) in enumerate([('gpt-x', 10), ('gpt-x-low', 20), ('gpt-x', 30), ('gpt-z', 5)])]
    rows = [dict(id=e.model, tool='codex', tokens=e.tokens) for e in growing[:2]]
    middle = {r['id']: dict(tool='codex', rank=1-i, count=2, priced=True, pos=1-i, steps=0.35) for i, r in enumerate(rows)}

    def tier_check(table):
        data = {'overview': dict(report, byModel=rows, modelTiers=table)}
        return outcomes(check_share_and_tiers, data, p, growing[:1], [p.cost(growing[0])], growing, [p.cost(e) for e in growing])

    expect('级别表：只出现部分新模型，同价按概览当时用量排名', tier_check(middle), [True])
    for key, wrong in dict(tool='other', rank=0, count=3, priced=False, pos=0, steps=1).items():
        changed = {**middle, 'gpt-x': {**middle['gpt-x'], key: wrong}}
        expect('级别表：模型齐全但 ' + key + ' 错误', tier_check(changed), [False])

    # 一次完整核对：三个手算模型共 100 token，所有日志、导出和价格文件都在临时目录里。
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        samples = [('claude-opus-5-5', 'claude', 60), ('gpt-6.2-sol', 'codex', 30), ('gemini-3.8-flash-n', 'gemini', 10)]
        log = root / '.dsh' / 'sessions' / 'session.jsonl'
        log.parent.mkdir(parents=True)

        def sample_log(when, extra=0):
            with log.open('w', encoding='utf-8') as f:
                for seq, (model, _, tokens) in enumerate(samples, 1):
                    data = dict(model=model, usage=dict(inputTokens=tokens))
                    f.write(json.dumps(dict(type='assistant/message', time=when, seq=seq, data=data)) + '\n')
                if extra:
                    data = dict(model=samples[0][0], provider='B', usage=dict(inputTokens=extra))
                    f.write(json.dumps(dict(type='assistant/message', timestamp=cutoff - 1, seq=4, data=data)) + '\n')

        def write_json(path, value):
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(json.dumps(value), encoding='utf-8')
            return str(path)

        (root / 'scripts').mkdir()
        write_json(root / 'src' / 'core' / 'pricing' / 'extra-prices.json', {'models': {}})
        write_json(root / 'cache.json', {'models': {m: dict(input=1e-6, output=2e-6) for m, _, _ in samples}})
        raw_file = write_json(root / 'raw.json', {m: base for m, _, _ in samples})
        rows = [dict(tool=tool, model=m, tokens=n, source='litellm', matchedKey=m, per1M=dict(input=1, output=2),
                     longContext=None) for m, tool, n in samples]
        heat = [dict(date=(today - dt.timedelta(days=i)).isoformat(), tokens=100 if i == 0 else 0, costUsd=100e-6 if i == 0 else 0)
                for i in range(364 + today.weekday(), -1, -1)]
        export = dict(generatedAt=stamp, totalTokens=100, totalCost=dict(usd=100e-6, unpricedModels=[], unknownTokens=0),
                      messages=3, activeDays=1, currentStreakDays=1, activeMinutes=0, heatmap=heat,
                      peakDay=dict(date=today.isoformat(), tokens=100), topModel=dict(model=samples[0][0]),
                      byTool=[breakdown(tool, n, n * 1e-6) for _, tool, n in samples],
                      byModel=[breakdown(m, n, n * 1e-6) for m, _, n in samples],
                      byHarness=[breakdown('dsh', 100, 100e-6)], byChannel=[breakdown('direct:dsh', 100, 100e-6)])
        out_file = root / 'result.json'
        # 两个检查都执行原函数，另记调用次数，防止少做检查却仍然全通过。
        raw_check, groups_check = Mock(wraps=raw_price_errors), Mock(wraps=check_overview_groups)

        def run_export(app, price_rows=rows, trends=None, shares=None, overrides=(), skips=None):
            data = dict(exportedAt=cutoff, overview=app, trends=trends or {}, pricing=dict(source='litellm', rows=price_rows),
                        priceSnapshot=dict(cacheFile='cache.json', overrides=overrides))
            if shares is not None:
                data['share'] = shares
            data_file = write_json(root / 'dashboard.json', data)
            argv = [__file__, '--data', data_file, '--prices', raw_file, '--out', str(out_file)]
            status = None
            with (patch.dict(os.environ, clear=True), patch.object(sys, 'argv', argv),
                  patch.dict(globals(), HOME=tmp, HERE=str(root / 'scripts'), results=[],
                             raw_price_errors=raw_check, check_overview_groups=groups_check),
                  contextlib.redirect_stdout(io.TextIOWrapper(io.BytesIO())) as output):
                try:
                    main()
                except SystemExit as exc:
                    status = exc.code
                if skips is not None:
                    output.flush()
                    skips.extend(line for line in output.buffer.getvalue().decode().splitlines() if line.startswith('跳过：'))
            return status, json.loads(out_file.read_text(encoding='utf-8'))

        sample_log(midnight)
        status, result = run_export(export)
        expect('main() 核对合成导出，须执行 --prices 独立查价和概览分组核对',
               (status, result['events'], result['pass'] == result['total'], raw_check.call_count, groups_check.call_count),
               (0, 3, True, 1, 1))

        # 故意让概览和级别表一起把 GPT 错标为 Claude，两表彼此一致也须由日志检出。
        mislabeled = [dict(row, tool='claude' if tool == 'codex' else tool)
                      for row, (_, tool, _) in zip(export['byModel'], samples)]
        wrong_tiers = rank_tiers(mislabeled, Prices(Prices.from_raw({m: base for m, _, _ in samples})))
        status, result = run_export(dict(export, byModel=mislabeled, modelTiers=wrong_tiers))
        expect('main() 概览与级别表同时标错厂商，模型分组应失败',
               (status, ['按模型' in r['name'] for r in result['results'] if not r['pass']]), (1, [True]))

        sample_log(midnight, 100)
        status, result = run_export(export)
        expect('main() 新通道出现前的正确概览', (status, result['events'], result['pass'] == result['total']), (0, 4, True))
        doubled = [dict(breakdown(k, 100, 100e-6), sharePercent=50) for k in ('direct:dsh', 'B')]
        status, result = run_export(dict(export, byChannel=doubled))
        expect('main() 通道合计翻倍，只有通道分组应失败',
               (status, ['按通道' in r['name'] for r in result['results'] if not r['pass']]), (1, [True]))

        # 省略整个模型列表，手算的三个模型仍在日志中。级别表和其他分组必须继续核对。
        old = {k: v for k, v in export.items() if k != 'byModel'}
        old['modelTiers'] = {model: dict(tool=vendor, rank=0, count=1, priced=True, pos=0, steps=0) for model, vendor, _ in samples}
        for extra in (0, 100):
            sample_log(midnight, extra)
            skips = []
            status, result = run_export(old, skips=skips)
            names = [r['name'] for r in result['results']]
            expect(f'main() 旧概览无 byModel，新增 {extra} token，跳过模型分组和手算，仍核对级别表',
                   (status, any('模型级别' in name for name in names), any('按模型分组' in s for s in skips),
                    any('手算' in s for s in skips)), (0, True, True, True))
            status, result = run_export(dict(old, modelTiers={}, byChannel=[]))
            failed = [r['name'] for r in result['results'] if not r['pass']]
            expect('main() 旧概览不放过错误级别表和通道',
                   (status, any('模型级别' in name for name in failed), any('按通道' in name for name in failed)), (1, True, True))

        sample_log(midnight - 1, 150)
        prev_heat = heat[:-2] + [dict(heat[-2], tokens=100, costUsd=100e-6), dict(heat[-1], tokens=0, costUsd=0)]
        for n, code in [(100, 0), (145, 1)]:
            peak = dict(date=prev_heat[-2]['date'], tokens=n)
            status, result = run_export(dict(export, heatmap=prev_heat, peakDay=peak))
            expect(f'main() 昨天 100、今天增长到 150，导出昨天 {n}',
                   (status, [r['name'] for r in result['results'] if not r['pass']]), (code, ['概览 · 峰值日'] if code else []))

        log.write_text('', encoding='utf-8')
        empty = dict(export, totalTokens=0, totalCost=dict(usd=0, unpricedModels=[], unknownTokens=0),
                     messages=0, activeDays=0, currentStreakDays=0, peakDay=None, topModel=None,
                     heatmap=[dict(cell, tokens=0, costUsd=0) for cell in heat], byTool=[], byModel=[], byHarness=[], byChannel=[])
        blank = dict(query=dict(groupBy='tool', range='all'), granularity='week', series=[],
                     bars=[dict(start=monday(today).isoformat(), totalTokens=0, costUsd=0, bySeries={}, costBySeries={})])
        status, result = run_export(empty, [], {'all': blank})
        expect('main() 无用量、无峰值、无最常用模型，全部趋势为空桶',
               (status, result['events'], result['pass'] == result['total']), (0, 0, True))

        # 同一天的中间快照。用合成 Claude 日志走正式读入和查价，导出中的金额独立给出。
        def iso(ms):
            return dt.datetime.fromtimestamp(ms / 1000, dt.timezone.utc).isoformat()

        def claude_log(*entries):
            path = root / '.claude' / 'projects' / 'test' / 'session.jsonl'
            path.parent.mkdir(parents=True, exist_ok=True)
            with path.open('w', encoding='utf-8') as f:
                for i, (ts, model, n) in enumerate(entries):
                    message = dict(id=str(i), model=model, usage=dict(input_tokens=n, output_tokens=0))
                    f.write(json.dumps(dict(type='assistant', sessionId='test', timestamp=iso(ts), message=message)) + '\n')

        def snapshot(model, n, usd, priced=True):
            missing = [] if priced else [model]
            row = dict(breakdown(model, n, usd, missing=missing), sharePercent=100, tool='codex')
            return dict(export, generatedAt=iso(cutoff - 30000), gemini=dict(included=True), messages=1, totalTokens=n,
                        totalCost=dict(usd=usd, unpricedModels=missing, unknownTokens=0), topModel=dict(model=model),
                        peakDay=dict(date=today.isoformat(), tokens=n), heatmap=heat[:-1] + [dict(heat[-1], tokens=n, costUsd=usd)],
                        byModel=[row], byTool=[dict(row, id='codex')], byHarness=[dict(row, id='claude')],
                        byChannel=[dict(row, id='direct:claude')])

        def daily_share(app):
            result = {k: app[k] for k in ('generatedAt', 'gemini', 'totalTokens', 'totalCost')}
            result.update(range='1d', **{'from': today.isoformat()})
            for name in ('byTool', 'byModel', 'byHarness', 'byChannel'):
                result[name] = [dict(row, costSharePercent=100 if row['costUsd'] else None)
                                for row in app[name] if row['tokens']]
            return {'1d': result}

        def charts(app):
            result = {}
            for group_by, key in [('tool', 'byTool'), ('model', 'byModel'), ('harness', 'byHarness')]:
                used = [row for row in app[key] if row['tokens']]
                bar = dict(start=monday(today).isoformat(), totalTokens=app['totalTokens'], costUsd=app['totalCost']['usd'],
                           bySeries={r['id']: r['tokens'] for r in used}, costBySeries={r['id']: r['costUsd'] for r in used})
                result[group_by] = dict(blank, query=dict(groupBy=group_by, range='all'), bars=[bar], series=app[key])
            return result

        def gpt_price(unit):
            overrides = [dict(model='gpt-x', input=unit * 1e-6, output=0, cacheRead=None, cacheWrite=None, cacheWrite1h=None)]
            price = dict(model='gpt-x', tokens=100, tool='codex', source='override', matchedKey=None,
                         per1M=dict(input=unit, output=0), longContext=None)
            return price, overrides

        middle, later = cutoff - 40000, cutoff - 1
        claude_log((middle, 'gpt-x', 100), (later, 'gpt-x', 100))
        for unit in (0, 1):
            price, overrides = gpt_price(unit)
            app = snapshot('gpt-x', 100, unit * 100e-6)
            status, result = run_export(app, [price], charts(app), daily_share(app), overrides)
            expect(f'main() 首个有价模型在中途出现，单价 {unit} 美元/百万，费用含免费零价', (status, result['events']), (0, 2))
            lost = snapshot('gpt-x', 100, None)
            status, result = run_export(lost, [price], charts(lost), daily_share(lost), overrides)
            failed = [r['name'] for r in result['results'] if not r['pass']]
            expect(f'main() 单价 {unit}，100/200 token 的费用和费用占比全部清空，概览、热力图、分组、百分比、趋势均应报错',
                   (status, [sum(name.startswith(label) for name in failed) for label in ('概览', '百分比', '趋势')]),
                   (1, [6, 5, 6]))

        price, overrides = gpt_price(1)
        app = snapshot('gpt-x', 100, 100e-6)
        old = {k: v for k, v in app.items() if k != 'byModel'}
        old['modelTiers'] = {'gpt-x': dict(tool='codex', rank=0, count=1, priced=True, pos=0, steps=0)}
        old_percent = daily_share(app)
        old_percent['1d'].pop('byModel')
        skips = []
        status, result = run_export(old, [price], charts(app), old_percent, overrides, skips)
        expect('main() 旧导出用量介于两个截止点之间，不猜最常用模型，百分比的其他分组继续核对',
               (status, any('最常用模型' in s for s in skips), any('百分比' in s for s in skips),
                any('百分比 1d · byTool' in r['name'] for r in result['results'])), (0, True, True, True))

        claude_log((middle, 'gpt-missing', 100), (later, 'gpt-x', 100))
        app = snapshot('gpt-missing', 100, None, priced=False)
        absent = dict(tool='codex', model='gpt-missing', tokens=100, source='missing', matchedKey=None)
        status, result = run_export(app, [absent], charts(app), daily_share(app), overrides)
        expect('main() 首笔有价用量之前只有缺价模型，费用应为空', (status, result['events']), (0, 2))

        # 昨天已有的 100 个缺价 token 不能再拿来解释今天消失的费用。
        mixed = [Ev('claude', name, ts, 100, 0, 0, 0, 0) for ts, name in
                 [(midnight - 1, 'gpt-missing'), (middle, 'gpt-x'), (later, 'gpt-missing')]]
        before = overview(mixed[:1], [None], today)
        after = overview(mixed, [None, 100e-6, None], today)
        added = model_growth({'gpt-missing': 100, 'gpt-x': 100}, [before['usage']['total']])
        days = [s['usage']['heatmap'][today.isoformat()] for s in (before, after)]
        expect('热力图按当天可能的缺价用量核对费用', [usage_cost_within(100, c, *days, added) for c in (100e-6, None)],
               [True, False])

        zero = dict(breakdown('claude-zero', 0, 0), tool='claude')
        app = snapshot('gpt-x', 50, 50e-6)
        app['messages'] = 2
        app['byModel'].append(zero)
        app['byTool'].append(dict(zero, id='claude'))
        app['modelTiers'] = {'gpt-x': dict(tool='codex', rank=0, count=1, priced=True, pos=0, steps=0)}
        prices_zero = [dict(price, tokens=50), dict(absent, tool='claude', model='claude-zero', tokens=0)]
        for extra in ([], [(later, 'claude-zero', 60)]):
            claude_log((midnight, 'claude-zero', 0), (midnight, 'gpt-x', 50), *extra)
            status, result = run_export(app, prices_zero, charts(app), daily_share(app), overrides)
            expect('main() 保留日志中的零用量模型、厂商和图例，级别表只列正用量模型',
                   (status, result['events']), (0, 2 + len(extra)))
        for change in (dict(id='phantom'), dict(costUsd=None), dict(costUsd=1), dict(sharePercent=1)):
            wrong = dict(app, byModel=[app['byModel'][0], dict(zero, **change)])
            status, result = run_export(wrong, prices_zero, charts(wrong), overrides=overrides)
            failed = [r['name'] for r in result['results'] if not r['pass']]
            expect(f'main() 拒绝虚构或费用占比有误的零用量行 {change}',
                   (status, any('按模型' in name for name in failed), any('图例' in name for name in failed)), (1, True, True))

        # Codex、Zed 共用 internal。概览里 90 / 10，导出前 Zed 又多 60。
        claude_log()
        codex_file = root / '.codex' / 'archived_sessions' / 'rollout-test.jsonl'
        codex_file.parent.mkdir(parents=True)
        with patch.dict(os.environ, clear=True), patch.dict(globals(), HOME=tmp):
            zed_file = Path(zed_threads_file())
        zed_file.parent.mkdir(parents=True)
        shared = snapshot('internal', 100, None, priced=False)
        shared.update(messages=2, byTool=[shared_row('codex', 90), shared_row('other', 10)],
                      byHarness=[shared_row('codex', 90), shared_row('zed', 10)],
                      byChannel=[shared_row('direct:codex', 90), shared_row('direct:zed', 10)],
                      modelTiers={'internal': dict(tool='codex', rank=0, count=1, priced=False, pos=0, steps=0)})
        shared_prices = [dict(absent, model='internal', tool=r['id'], tokens=r['tokens']) for r in shared['byTool']]
        for growing in (False, True):
            when = iso(middle if growing else midnight)
            records = [dict(type='turn_context', payload=dict(model='internal')),
                       dict(type='token_usage_record', timestamp=when,
                            payload=dict(thread_id='test', response_id='1', usage=dict(input_tokens=90)))]
            codex_file.write_text(''.join(json.dumps(row) + '\n' for row in records), encoding='utf-8')
            with contextlib.closing(sqlite3.connect(zed_file)) as db:
                db.execute('CREATE TABLE IF NOT EXISTS threads (id INTEGER PRIMARY KEY, updated_at TEXT, data_type TEXT, data BLOB)')
                for i, (ts, n) in enumerate([(when, 10)] + ([(iso(later), 60)] if growing else [])):
                    thread = dict(model=dict(model='internal'), cumulative_token_usage=dict(input_tokens=n))
                    db.execute("INSERT OR REPLACE INTO threads VALUES (?, ?, 'json', ?)", (i, ts, json.dumps(thread).encode()))
                db.commit()
            status, result = run_export(shared, shared_prices, shares=daily_share(shared))
            expect(f'main() 共用模型以当时的 90 / 10 为准，随后增长={growing}', (status, result['events']), (0, 2 + growing))
            wrong = dict(shared, byModel=[dict(shared['byModel'][0], tool='other')],
                         modelTiers={'internal': dict(shared['modelTiers']['internal'], tool='other')})
            status, result = run_export(wrong, shared_prices, shares=daily_share(shared))
            expect('main() 共用模型的概览行和级别表同时错标 other，独立按厂商合计检出',
                   (status, ['按模型' in r['name'] for r in result['results'] if not r['pass']]), (1, [True]))
            status, result = run_export(shared, shared_prices, shares=daily_share(wrong))
            expect('main() 只错标百分比的共用模型厂商也应检出',
                   (status, ['百分比 1d · byModel' in r['name'] for r in result['results'] if not r['pass']]), (1, [True]))

    if failures:
        print(f'自测通过 {count - len(failures)}，失败 {len(failures)}：\n' + '\n'.join(failures))
        sys.exit(1)
    print(f'自测通过 {count}，失败 0：日志解析和归并、未知模型、原始表和缓存查价、阶梯和低谷价、概览、趋势、百分比交叉核对、客户端和通道、模型级别、旧导出兼容、完整核对流程')


if __name__ == '__main__':
    if '--self-test' in sys.argv:
        self_test()
    else:
        main()
