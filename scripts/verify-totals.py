"""独立核对（第 01 轮 PLAN.md 2.5；R-009）：不用 TokenDock 的代码，直接扫本机日志算今日 token、会话数、每秒 token，
再和 TokenDock 库（~/.token-dock/tokendock.db）在同一时刻的结果比，token 和会话数都要 0 误差。

口径（自己按日志的意思重写一遍，不照抄 TypeScript；规则见派活单 01、03）：
- Claude：<CLAUDE_CONFIG_DIR 或 ~/.claude>/projects/<项目>/*.jsonl，以及子代理目录 <项目>/<父会话>/subagents/*.jsonl。
  只看 type=assistant 且带 message.usage 的行；模型 <synthetic> 不算；同一条回复（message.id + requestId）写了几行、
  出现在几个文件里，都只算一次、每项取最大值。总数 = input + cache_creation + cache_read + output。
  根会话 = 行里的 sessionId；子代理行没有 sessionId 时用上两级文件夹名（父会话 id）。
- Codex：<CODEX_HOME 或 ~/.codex>/sessions/**/rollout-*.jsonl 和 archived_sessions/，压缩过的 rollout-*.jsonl.zst 也读（要 Python 3.14+），
  和同名的 .jsonl 算同一份。根会话 = session_meta 的 parent_thread_id，
  没有就是这个文件自己的 id。文件里有 token_usage_record 就只用它（按 response_id 去重），总数 = input_tokens（已含缓存读）
  + cache_write_input_tokens + output_tokens。没有记录的老文件按 token_count：同一线程同一累计数只算一次（归档副本也是），
  子代理文件的第一条是照抄父线程的累计数（重放），只当起点不算。
- 今天 = 本机时区 0 点到核对时刻；每秒 token = 最近 60 秒输出 ÷ 60。
- 会话数 = 核对时刻往前 2 分钟以来有用量的根会话；和小条的口径（sessions 表最近 2 分钟有动静的根会话）比，对不上也算不一致。
用法：python -I scripts/verify-totals.py [--db 路径] [--lag 秒] [--out 文件]；python -I scripts/verify-totals.py --self-test
只读；不打印对话内容，只打印数字。
"""
import argparse
import datetime as dt
import glob
import json
import os
import sqlite3
import sys
import tempfile

HOME = os.path.expanduser('~')


def parse_ts(s):
    if not isinstance(s, str):
        return None
    try:
        return int(dt.datetime.fromisoformat(s.replace('Z', '+00:00')).timestamp() * 1000)
    except ValueError:
        return None


def num(v):
    return v if isinstance(v, int) and v >= 0 else 0


def open_log(path):
    """按行读的文本流。Codex 压缩过的旧会话（.jsonl.zst）用 Python 3.14 起自带的 compression.zstd 流式解压。"""
    if path.endswith('.zst'):
        try:
            from compression import zstd
        except ImportError:
            sys.exit(f'读 Codex 压缩日志（.jsonl.zst）要 Python 3.14 或更新的版本，当前是 {sys.version.split()[0]}')
        return zstd.open(path, 'rt', encoding='utf-8', errors='replace')
    return open(path, encoding='utf-8', errors='replace')


def codex_files(root):
    """Codex 的会话日志：sessions/年/月/日/ 和平铺的 archived_sessions/，普通的和压缩过的都算。"""
    found = []
    for pattern in ('rollout-*.jsonl', 'rollout-*.jsonl.zst'):
        found += glob.glob(os.path.join(root, 'sessions', '*', '*', '*', pattern)) + glob.glob(os.path.join(root, 'archived_sessions', pattern))
    return found


def rollout_name(path):
    """压缩前后算同一份日志：rollout-x.jsonl.zst 和 rollout-x.jsonl 同名。"""
    name = os.path.basename(path)
    return name[:-4] if name.endswith('.zst') else name


def read_rows(path, markers):
    """逐行读：只解析含有关心字段的行，不把整份日志留在内存（修 bug 分支审查第 1 轮第 11 条）。"""
    with open_log(path) as f:
        for line in f:
            if not any(m in line for m in markers):
                continue
            try:
                o = json.loads(line)
            except ValueError:
                continue
            if isinstance(o, dict):
                yield o


def claude_events(root):
    """返回 ([(时间, 根会话, 总数, 输出)], [(时间, 根会话)])。第二个是每一行用量的活动时间（重复写的行也算活动）。"""
    best = {}
    activity = []
    main_files = [(p, None) for p in glob.glob(os.path.join(root, 'projects', '*', '*.jsonl'))]
    agent_files = [(p, os.path.basename(os.path.dirname(os.path.dirname(p))))
                   for p in glob.glob(os.path.join(root, 'projects', '*', '*', 'subagents', '*.jsonl'))]
    for path, folder_session in main_files + agent_files:
        for o in read_rows(path, ('"assistant"',)):
            if o.get('type') != 'assistant':
                continue
            m = o.get('message') or {}
            u = m.get('usage') if isinstance(m, dict) else None
            if not isinstance(u, dict) or not m.get('id') or m.get('model') == '<synthetic>':
                continue
            ts = parse_ts(o.get('timestamp'))
            session = o.get('sessionId') or folder_session
            if ts is None or not session:
                continue
            cc = u.get('cache_creation')
            write = (num(cc.get('ephemeral_5m_input_tokens')) + num(cc.get('ephemeral_1h_input_tokens'))) if isinstance(cc, dict) else num(u.get('cache_creation_input_tokens'))
            parts = (num(u.get('input_tokens')), write, num(u.get('cache_read_input_tokens')), num(u.get('output_tokens')))
            key = (m['id'], o.get('requestId') or '')
            activity.append((ts, session))
            prev = best.get(key)
            if prev is None:
                best[key] = [ts, session, *parts]
            else:
                prev[0] = min(prev[0], ts)
                for i, v in enumerate(parts):
                    prev[2 + i] = max(prev[2 + i], v)
    return [(e[0], e[1], e[2] + e[3] + e[4] + e[5], e[5]) for e in best.values()], activity


def codex_events(root):
    """返回 (有记录的 [(时间, 根会话, 总数, 输出)], 老格式的同样结构)。"""
    files = codex_files(root)
    markers = ('"session_meta"', '"token_usage_record"', '"token_count"')

    def has_records(path):
        with open_log(path) as f:
            return any('"token_usage_record"' in line for line in f)

    # 同一个 rollout 文件（活动目录和归档里各一份）只要有一份带记录，就全部只用记录（修 bug 分支审查第 1 轮第 5 条）
    by_name = {}
    for path in sorted(files):
        by_name.setdefault(rollout_name(path), []).append(path)
    rollout_has_records = {name: any(has_records(p) for p in paths) for name, paths in by_name.items()}

    records = {}
    fallback = {}
    activity = []
    for name, paths in by_name.items():
        for path in paths:
            thread = parent = None
            baseline = None
            last = None
            first = True
            for o in read_rows(path, markers):
                kind = o.get('type')
                p = o.get('payload') or {}
                if kind == 'session_meta':
                    thread = p.get('id')
                    parent = p.get('parent_thread_id')
                    continue
                root_session = parent or thread
                if rollout_has_records[name]:
                    if kind != 'token_usage_record':
                        continue
                    u = p.get('usage') or {}
                    rid = p.get('response_id')
                    ts = parse_ts(o.get('timestamp'))
                    session = root_session or p.get('thread_id') or p.get('session_id')
                    if not rid or ts is None or not session:
                        continue
                    activity.append((ts, session))
                    total = num(u.get('input_tokens')) + num(u.get('cache_write_input_tokens')) + num(u.get('output_tokens'))
                    records.setdefault(rid, (ts, session, total, num(u.get('output_tokens'))))
                    continue
                if kind != 'event_msg' or p.get('type') != 'token_count' or not thread:
                    continue
                info = p.get('info') or {}
                tot = (info.get('total_token_usage') or {}).get('total_tokens')
                if not isinstance(tot, int) or tot == last or tot == baseline:
                    continue
                if parent and first:
                    # 子代理文件的第一条累计数是照抄父线程的（重放），只当起点；之后再出现这个数也不算
                    first = False
                    baseline = tot
                    continue
                first = False
                last = tot
                lu = info.get('last_token_usage') or {}
                ts = parse_ts(o.get('timestamp'))
                if ts is None or not lu:
                    continue
                activity.append((ts, root_session))
                fallback.setdefault((thread, tot), (ts, root_session, num(lu.get('input_tokens')) + num(lu.get('cache_write_input_tokens')) + num(lu.get('output_tokens')), num(lu.get('output_tokens'))))
    return list(records.values()), list(fallback.values()), activity


def summarize(events, activity, start, end):
    today = sum(e[2] for e in events if start <= e[0] <= end)
    # 和 sessions.lastTs >= 核对时刻 − 2 分钟 同一口径：按每一行用量的活动时间算（重复写的行也算），之后又有用量的也算在跑
    sessions = {s for ts, s in activity if ts >= end - 120_000}
    out60 = sum(e[3] for e in events if end - 60_000 <= e[0] <= end)
    return today, sessions, out60


def from_db(db, tool, start, end):
    total = 'uncachedInput + cacheWrite5m + cacheWrite1h + cacheRead + output'
    today = db.execute(f'SELECT COALESCE(SUM({total}), 0) FROM usage_events WHERE tool = ? AND ts >= ? AND ts <= ?', (tool, start, end)).fetchone()[0]
    out60 = db.execute('SELECT COALESCE(SUM(output), 0) FROM usage_events WHERE tool = ? AND ts >= ? AND ts <= ?', (tool, end - 60_000, end)).fetchone()[0]
    # 小条的口径（core/analytics/dock-metrics.ts）：sessions 表里最近 2 分钟有动静的会话，子代理归到根会话
    sessions = {r[0] for r in db.execute('SELECT DISTINCT COALESCE(parentSessionId, sessionId) FROM sessions WHERE tool = ? AND lastTs >= ?', (tool, end - 120_000))}
    return today, sessions, out60


# ---------- 自测：用答案固定的合成日志测这个脚本自己的口径（审查第 2 轮第 6 条） ----------

def self_test():
    T = dt.datetime(2026, 11, 25, 10, 0, tzinfo=dt.timezone.utc)
    iso = lambda s: (T + dt.timedelta(seconds=s)).isoformat().replace('+00:00', 'Z')
    end = int(T.timestamp() * 1000) + 60_000
    start = end - 3_600_000
    failures = []

    def expect(name, got, want):
        if got != want:
            failures.append(f'{name}：算出 {got}，应为 {want}')

    with tempfile.TemporaryDirectory() as tmp:
        def write(path, rows):
            os.makedirs(os.path.dirname(path), exist_ok=True)
            with open(path, 'w', encoding='utf-8') as f:
                f.write(''.join(json.dumps(r) + '\n' for r in rows))

        claude = os.path.join(tmp, 'claude')
        reply = lambda s, mid, inp, out, session=None: dict(
            {'type': 'assistant', 'timestamp': iso(s), 'requestId': 'r-' + mid,
             'message': {'id': mid, 'model': 'claude-fake', 'usage': {'input_tokens': inp, 'output_tokens': out}}},
            **({'sessionId': session} if session else {}))
        write(os.path.join(claude, 'projects', 'p', 'parent-1.jsonl'), [reply(0, 'm1', 100, 10, 'parent-1'), reply(1, 'm1', 100, 10, 'parent-1')])
        # 子代理行没有 sessionId，归到文件夹名；同一条回复两边都有只算一次
        write(os.path.join(claude, 'projects', 'p', 'parent-1', 'subagents', 'agent-a.jsonl'), [reply(2, 'm2', 100, 20), reply(0, 'm1', 100, 10)])
        # 同一条回复：主文件里是 130 秒前写的，子代理文件里 110 秒前又写了一次 → 用量只算一次，但会话算最近 2 分钟有活动
        write(os.path.join(claude, 'projects', 'q', 'parent-2.jsonl'), [reply(-70, 'm3', 50, 5, 'parent-2')])
        write(os.path.join(claude, 'projects', 'q', 'parent-2', 'subagents', 'agent-b.jsonl'), [reply(-50, 'm3', 50, 5)])
        c_events, c_activity = claude_events(claude)
        c_today, c_sessions, _ = summarize(c_events, c_activity, start, end)
        expect('Claude 今日（主文件 110 + 子代理 120 + 另一会话 55，重复的不算）', c_today, 285)
        expect('Claude 会话（子代理归到父会话；重复写的那行也算活动）', sorted(c_sessions), ['parent-1', 'parent-2'])

        codex = os.path.join(tmp, 'codex')
        meta = lambda tid, parent=None: {'type': 'session_meta', 'timestamp': iso(0), 'payload': dict({'id': tid}, **({'parent_thread_id': parent} if parent else {}))}
        rec = lambda s, rid, inp, out: {'type': 'token_usage_record', 'timestamp': iso(s), 'payload': {'response_id': rid, 'usage': {'input_tokens': inp, 'output_tokens': out}}}
        write(os.path.join(codex, 'sessions', '2026', '11', '25', 'rollout-a.jsonl'), [meta('root-a'), rec(1, 'resp-1', 90, 10)])
        write(os.path.join(codex, 'sessions', '2026', '11', '25', 'rollout-a-sub.jsonl'), [meta('sub-a', 'root-a'), rec(2, 'resp-2', 70, 30)])
        count = lambda s, total, inp, out: {'type': 'event_msg', 'timestamp': iso(s), 'payload': {'type': 'token_count', 'info': {
            'total_token_usage': {'total_tokens': total}, 'last_token_usage': {'input_tokens': inp, 'output_tokens': out}}}}
        old_parent = [meta('root-b'), count(3, 100, 90, 10)]
        # 子代理：开头重放 100（不算），130 算 30；后面又出现一次 100（重放的数，不算）
        old_sub = [meta('sub-b', 'root-b'), count(4, 100, 90, 10), count(5, 130, 20, 10), count(6, 100, 90, 10)]
        write(os.path.join(codex, 'sessions', '2026', '11', '25', 'rollout-b.jsonl'), old_parent)
        write(os.path.join(codex, 'sessions', '2026', '11', '25', 'rollout-b-sub.jsonl'), old_sub)
        write(os.path.join(codex, 'archived_sessions', 'rollout-b-sub.jsonl'), old_sub)
        # 同一个 rollout：活动目录里的版本已有记录，归档里的旧副本只有 token_count → 只用记录
        write(os.path.join(codex, 'sessions', '2026', '11', '25', 'rollout-c.jsonl'), [meta('root-c'), count(7, 100, 90, 10), rec(7, 'resp-3', 90, 10)])
        write(os.path.join(codex, 'archived_sessions', 'rollout-c.jsonl'), [meta('root-c'), count(7, 100, 90, 10)])
        zstd_note = '、Codex 压缩日志'
        try:
            from compression import zstd
        except ImportError:
            zstd = None
            zstd_note = '（没测 Codex 压缩日志：要 Python 3.14+）'
        if zstd:
            def write_zst(path, rows):
                os.makedirs(os.path.dirname(path), exist_ok=True)
                with zstd.open(path, 'wt', encoding='utf-8') as f:
                    f.write(''.join(json.dumps(r) + '\n' for r in rows))
            # 压缩过的旧会话照样算。归档里压缩过的 rollout-c 只有 token_count，但和活动目录里带记录的 rollout-c.jsonl
            # 是同一份 → 只用记录，它的 token_count 不算
            write_zst(os.path.join(codex, 'sessions', '2026', '11', '25', 'rollout-d.jsonl.zst'), [meta('root-d'), rec(8, 'resp-4', 40, 10)])
            write_zst(os.path.join(codex, 'archived_sessions', 'rollout-c.jsonl.zst'), [meta('root-c'), count(9, 160, 50, 10)])
        recs, fb, x_activity = codex_events(codex)
        x_today, x_sessions, _ = summarize(recs + fb, x_activity, start, end)
        expect('Codex 今日（记录 100 + 100 + 100，老格式 100 + 30；重放、归档副本、有记录的那份的旧格式都不算；压缩的 rollout-d 50）',
               x_today, 480 if zstd else 430)
        expect('Codex 会话（子线程归到根会话）', sorted(x_sessions), ['root-a', 'root-b', 'root-c'] + (['root-d'] if zstd else []))

    sys.stdout.reconfigure(encoding='utf-8')
    if failures:
        print('自测没通过：\n' + '\n'.join(failures))
        sys.exit(1)
    print('自测通过：子代理归并、跨文件去重、老格式重放和归档副本、有记录的 rollout 只用记录、缺 sessionId 的子代理行、重复写的行算活动' + zstd_note)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--db', default=os.path.join(os.environ.get('TOKENDOCK_DATA_DIR') or os.path.join(HOME, '.token-dock'), 'tokendock.db'))
    ap.add_argument('--lag', type=int, default=30, help='核对时刻 = 现在往前多少秒（给 TokenDock 留出读新日志的时间）')
    ap.add_argument('--out', help='结果另存成 UTF-8 的 JSON 文件')
    ap.add_argument('--self-test', action='store_true', help='用合成日志测脚本自己的口径')
    a = ap.parse_args()
    if a.self_test:
        return self_test()
    now = int(dt.datetime.now().timestamp() * 1000)
    end = now - a.lag * 1000
    start = int(dt.datetime.combine(dt.date.today(), dt.time()).timestamp() * 1000)

    claude, claude_activity = claude_events(os.environ.get('CLAUDE_CONFIG_DIR') or os.path.join(HOME, '.claude'))
    codex, fallback, codex_activity = codex_events(os.environ.get('CODEX_HOME') or os.path.join(HOME, '.codex'))
    fb_today = sum(e[2] for e in fallback if start <= e[0] <= end)
    db = sqlite3.connect(f'file:{a.db}?mode=ro', uri=True)
    report = {'核对时刻': dt.datetime.fromtimestamp(end / 1000).strftime('%Y-%m-%d %H:%M:%S'), '家': {}}
    ok = True
    for tool, events, activity in (('claude', claude, claude_activity), ('codex', codex + fallback, codex_activity)):
        mine = summarize(events, activity, start, end)
        theirs = from_db(db, tool, start, end)
        same = mine[0] == theirs[0] and mine[2] == theirs[2] and mine[1] == theirs[1]
        ok &= same
        report['家'][tool] = {
            '今日 token（日志）': mine[0], '今日 token（TokenDock）': theirs[0], '差': theirs[0] - mine[0],
            '最近 60 秒输出（日志 / TokenDock）': [mine[2], theirs[2]],
            '最近 2 分钟在跑的会话数（日志 / TokenDock）': [len(mine[1]), len(theirs[1])],
        }
    report['Codex 老格式（token_count）今日 token'] = fb_today
    total_mine = sum(report['家'][t]['今日 token（日志）'] for t in report['家'])
    total_theirs = sum(report['家'][t]['今日 token（TokenDock）'] for t in report['家'])
    report['今日合计（日志 / TokenDock）'] = [total_mine, total_theirs]
    report['每秒 token（日志）'] = round(sum(report['家'][t]['最近 60 秒输出（日志 / TokenDock）'][0] for t in report['家']) / 60)
    report['结论'] = '一致' if ok else '不一致'
    text = json.dumps(report, ensure_ascii=False, indent=2)
    if a.out:
        with open(a.out, 'w', encoding='utf-8') as f:
            f.write(text + chr(10))
    sys.stdout.reconfigure(encoding='utf-8')
    print(text)
    sys.exit(0 if ok else 1)


if __name__ == '__main__':
    main()
