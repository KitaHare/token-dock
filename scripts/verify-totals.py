"""独立核对（第 01 轮 PLAN.md 2.5；R-009）：不用 TokenDock 的代码，直接扫本机日志算今日 token、会话数、每秒 token，
再和 TokenDock 库（~/.token-dock/tokendock.db）在同一时刻的结果比，token 和会话数都要 0 误差。

口径（自己按日志的意思重写一遍，不照抄 TypeScript；规则见派活单 01、03）：
- Claude：<CLAUDE_CONFIG_DIR 或 ~/.claude>/projects/<项目>/*.jsonl，以及子代理目录 <项目>/<父会话>/subagents/*.jsonl。
  只看 type=assistant 且带 message.usage 的行；模型 <synthetic> 不算；同一条回复（message.id + requestId）写了几行、
  出现在几个文件里，都只算一次、每项取最大值。总数 = input + cache_creation + cache_read + output。
  根会话 = 行里的 sessionId；子代理行没有 sessionId 时用上两级文件夹名（父会话 id）。
- Codex：<CODEX_HOME 或 ~/.codex>/sessions/**/rollout-*.jsonl 和 archived_sessions/。根会话 = session_meta 的 parent_thread_id，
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


def read_rows(path):
    rows = []
    with open(path, encoding='utf-8', errors='replace') as f:
        for line in f:
            try:
                o = json.loads(line)
            except ValueError:
                continue
            if isinstance(o, dict):
                rows.append(o)
    return rows


def claude_events(root):
    """返回 [(时间, 根会话, 总数, 输出)]。"""
    best = {}
    main_files = [(p, None) for p in glob.glob(os.path.join(root, 'projects', '*', '*.jsonl'))]
    agent_files = [(p, os.path.basename(os.path.dirname(os.path.dirname(p))))
                   for p in glob.glob(os.path.join(root, 'projects', '*', '*', 'subagents', '*.jsonl'))]
    for path, folder_session in main_files + agent_files:
        for o in read_rows(path):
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
            prev = best.get(key)
            if prev is None:
                best[key] = [ts, session, *parts]
            else:
                prev[0] = min(prev[0], ts)
                for i, v in enumerate(parts):
                    prev[2 + i] = max(prev[2 + i], v)
    return [(e[0], e[1], e[2] + e[3] + e[4] + e[5], e[5]) for e in best.values()]


def codex_events(root):
    """返回 (有记录的 [(时间, 根会话, 总数, 输出)], 老格式的同样结构)。"""
    files = glob.glob(os.path.join(root, 'sessions', '*', '*', '*', 'rollout-*.jsonl')) + glob.glob(os.path.join(root, 'archived_sessions', 'rollout-*.jsonl'))
    records = {}
    fallback = {}
    for path in sorted(files):
        rows = read_rows(path)
        meta = next(((o.get('payload') or {}) for o in rows if o.get('type') == 'session_meta'), {})
        thread = meta.get('id')
        parent = meta.get('parent_thread_id')
        root_session = parent or thread
        if any(o.get('type') == 'token_usage_record' for o in rows):
            for o in rows:
                if o.get('type') != 'token_usage_record':
                    continue
                p = o.get('payload') or {}
                u = p.get('usage') or {}
                rid = p.get('response_id')
                ts = parse_ts(o.get('timestamp'))
                session = root_session or p.get('thread_id') or p.get('session_id')
                if not rid or ts is None or not session:
                    continue
                total = num(u.get('input_tokens')) + num(u.get('cache_write_input_tokens')) + num(u.get('output_tokens'))
                records.setdefault(rid, (ts, session, total, num(u.get('output_tokens'))))
            continue
        if not thread:
            continue
        seen_first = False
        last = None
        for o in rows:
            p = o.get('payload') or {}
            if o.get('type') != 'event_msg' or p.get('type') != 'token_count':
                continue
            info = p.get('info') or {}
            tot = (info.get('total_token_usage') or {}).get('total_tokens')
            if not isinstance(tot, int) or tot == last:
                continue
            if parent and not seen_first:
                # 子代理文件的第一条累计数是照抄父线程的（重放），只当起点
                seen_first = True
                last = tot
                continue
            seen_first = True
            last = tot
            lu = info.get('last_token_usage') or {}
            ts = parse_ts(o.get('timestamp'))
            if ts is None or not lu:
                continue
            fallback.setdefault((thread, tot), (ts, root_session, num(lu.get('input_tokens')) + num(lu.get('cache_write_input_tokens')) + num(lu.get('output_tokens')), num(lu.get('output_tokens'))))
    return list(records.values()), list(fallback.values())


def summarize(events, start, end):
    today = sum(e[2] for e in events if start <= e[0] <= end)
    # 和 sessions.lastTs >= 核对时刻 − 2 分钟 同一口径：之后又有用量的也算在跑
    sessions = {e[1] for e in events if e[0] >= end - 120_000}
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
        c_today, c_sessions, _ = summarize(claude_events(claude), start, end)
        expect('Claude 今日（主文件 110 + 子代理 120，重复的那条不算）', c_today, 230)
        expect('Claude 会话（子代理归到父会话）', sorted(c_sessions), ['parent-1'])

        codex = os.path.join(tmp, 'codex')
        meta = lambda tid, parent=None: {'type': 'session_meta', 'timestamp': iso(0), 'payload': dict({'id': tid}, **({'parent_thread_id': parent} if parent else {}))}
        rec = lambda s, rid, inp, out: {'type': 'token_usage_record', 'timestamp': iso(s), 'payload': {'response_id': rid, 'usage': {'input_tokens': inp, 'output_tokens': out}}}
        write(os.path.join(codex, 'sessions', '2026', '11', '25', 'rollout-a.jsonl'), [meta('root-a'), rec(1, 'resp-1', 90, 10)])
        write(os.path.join(codex, 'sessions', '2026', '11', '25', 'rollout-a-sub.jsonl'), [meta('sub-a', 'root-a'), rec(2, 'resp-2', 70, 30)])
        count = lambda s, total, inp, out: {'type': 'event_msg', 'timestamp': iso(s), 'payload': {'type': 'token_count', 'info': {
            'total_token_usage': {'total_tokens': total}, 'last_token_usage': {'input_tokens': inp, 'output_tokens': out}}}}
        old_parent = [meta('root-b'), count(3, 100, 90, 10)]
        old_sub = [meta('sub-b', 'root-b'), count(4, 100, 90, 10), count(5, 130, 20, 10)]
        write(os.path.join(codex, 'sessions', '2026', '11', '25', 'rollout-b.jsonl'), old_parent)
        write(os.path.join(codex, 'sessions', '2026', '11', '25', 'rollout-b-sub.jsonl'), old_sub)
        write(os.path.join(codex, 'archived_sessions', 'rollout-b-sub.jsonl'), old_sub)
        recs, fb = codex_events(codex)
        x_today, x_sessions, _ = summarize(recs + fb, start, end)
        expect('Codex 今日（记录 100 + 100，老格式 100 + 30；重放和归档副本不算）', x_today, 330)
        expect('Codex 会话（子线程归到根会话）', sorted(x_sessions), ['root-a', 'root-b'])

    sys.stdout.reconfigure(encoding='utf-8')
    if failures:
        print('自测没通过：\n' + '\n'.join(failures))
        sys.exit(1)
    print('自测通过：子代理归并、跨文件去重、老格式重放和归档副本、缺 sessionId 的子代理行')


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

    claude = claude_events(os.environ.get('CLAUDE_CONFIG_DIR') or os.path.join(HOME, '.claude'))
    codex, fallback = codex_events(os.environ.get('CODEX_HOME') or os.path.join(HOME, '.codex'))
    fb_today = sum(e[2] for e in fallback if start <= e[0] <= end)
    db = sqlite3.connect(f'file:{a.db}?mode=ro', uri=True)
    report = {'核对时刻': dt.datetime.fromtimestamp(end / 1000).strftime('%Y-%m-%d %H:%M:%S'), '家': {}}
    ok = True
    for tool, events in (('claude', claude), ('codex', codex + fallback)):
        mine = summarize(events, start, end)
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
