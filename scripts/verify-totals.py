"""独立核对（第 01 轮 PLAN.md 2.5；R-009）：不用 TokenDock 的代码，直接扫本机日志算今日 token、会话数、每秒 token，
再和 TokenDock 库（~/.token-dock/tokendock.db）在同一时刻的结果比，token 要 0 误差。

口径（自己按日志的意思重写一遍，不照抄 TypeScript）：
- Claude：~/.claude/projects/<项目>/*.jsonl 里 type=assistant 且带 message.usage 的行；模型 <synthetic> 不算；
  同一条回复（message.id + requestId）写了几行时每项取最大值。总数 = input + cache_creation + cache_read + output。
- Codex：~/.codex/sessions/**/rollout-*.jsonl 和 archived_sessions/；文件里有 token_usage_record 就只用它（按 response_id 去重），
  总数 = input_tokens（已含缓存读）+ cache_write_input_tokens + output_tokens；没有的老文件按 token_count 的累计数差值算。
- 今天 = 本机时区 0 点到核对时刻；每秒 token = 最近 60 秒输出 ÷ 60。
- 会话数 = 核对时刻往前 2 分钟以来有用量的根会话；和小条的口径（sessions 表最近 2 分钟有动静的根会话）比，对不上也算不一致。
用法：python -I scripts/verify-totals.py [--db 路径] [--lag 秒]。只读；不打印对话内容、路径以外的任何东西。
"""
import argparse
import datetime as dt
import glob
import json
import os
import sqlite3
import sys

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


def claude_events():
    root = os.environ.get('CLAUDE_CONFIG_DIR') or os.path.join(HOME, '.claude')
    best = {}
    # 主会话文件 + 子代理目录 <项目>/<父会话>/subagents/*.jsonl（行里的 sessionId 是父会话）
    paths = glob.glob(os.path.join(root, 'projects', '*', '*.jsonl')) + glob.glob(os.path.join(root, 'projects', '*', '*', 'subagents', '*.jsonl'))
    for path in paths:
        with open(path, encoding='utf-8', errors='replace') as f:
            for line in f:
                try:
                    o = json.loads(line)
                except ValueError:
                    continue
                if not isinstance(o, dict) or o.get('type') != 'assistant':
                    continue
                m = o.get('message') or {}
                u = m.get('usage') if isinstance(m, dict) else None
                if not isinstance(u, dict) or not m.get('id') or m.get('model') == '<synthetic>':
                    continue
                ts = parse_ts(o.get('timestamp'))
                if ts is None or not o.get('sessionId'):
                    continue
                cc = u.get('cache_creation')
                write = (num(cc.get('ephemeral_5m_input_tokens')) + num(cc.get('ephemeral_1h_input_tokens'))) if isinstance(cc, dict) else num(u.get('cache_creation_input_tokens'))
                parts = (num(u.get('input_tokens')), write, num(u.get('cache_read_input_tokens')), num(u.get('output_tokens')))
                key = (m['id'], o.get('requestId') or '')
                prev = best.get(key)
                if prev is None:
                    best[key] = [ts, o['sessionId'], *parts]
                else:
                    prev[0] = min(prev[0], ts)
                    for i, v in enumerate(parts):
                        prev[2 + i] = max(prev[2 + i], v)
    # (ts, 根会话, 总数, 输出)
    return [(e[0], e[1], e[2] + e[3] + e[4] + e[5], e[5]) for e in best.values()]


def codex_events():
    root = os.environ.get('CODEX_HOME') or os.path.join(HOME, '.codex')
    files = glob.glob(os.path.join(root, 'sessions', '*', '*', '*', 'rollout-*.jsonl')) + glob.glob(os.path.join(root, 'archived_sessions', 'rollout-*.jsonl'))
    records = {}
    fallback = []
    for path in files:
        rows = []
        with open(path, encoding='utf-8', errors='replace') as f:
            for line in f:
                try:
                    o = json.loads(line)
                except ValueError:
                    continue
                if isinstance(o, dict):
                    rows.append(o)
        has_records = any(o.get('type') == 'token_usage_record' for o in rows)
        meta_id = next((((o.get('payload') or {}).get('id')) for o in rows if o.get('type') == 'session_meta'), None)
        if has_records:
            for o in rows:
                if o.get('type') != 'token_usage_record':
                    continue
                p = o.get('payload') or {}
                u = p.get('usage') or {}
                rid = p.get('response_id')
                ts = parse_ts(o.get('timestamp'))
                if not rid or ts is None:
                    continue
                total = num(u.get('input_tokens')) + num(u.get('cache_write_input_tokens')) + num(u.get('output_tokens'))
                sid = p.get('session_id') or p.get('thread_id') or meta_id
                records.setdefault(rid, (ts, sid, total, num(u.get('output_tokens'))))
        else:
            last = None
            for o in rows:
                p = o.get('payload') or {}
                if o.get('type') != 'event_msg' or p.get('type') != 'token_count':
                    continue
                info = p.get('info') or {}
                tot = (info.get('total_token_usage') or {}).get('total_tokens')
                lu = info.get('last_token_usage') or {}
                ts = parse_ts(o.get('timestamp'))
                if not isinstance(tot, int) or ts is None or tot == last:
                    continue
                last = tot
                fallback.append((ts, meta_id, num(lu.get('input_tokens')) + num(lu.get('cache_write_input_tokens')) + num(lu.get('output_tokens')), num(lu.get('output_tokens'))))
    return list(records.values()), fallback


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


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--db', default=os.path.join(os.environ.get('TOKENDOCK_DATA_DIR') or os.path.join(HOME, '.token-dock'), 'tokendock.db'))
    ap.add_argument('--lag', type=int, default=30, help='核对时刻 = 现在往前多少秒（给 TokenDock 留出读新日志的时间）')
    ap.add_argument('--out', help='结果另存成 UTF-8 的 JSON 文件')
    a = ap.parse_args()
    now = int(dt.datetime.now().timestamp() * 1000)
    end = now - a.lag * 1000
    midnight = dt.datetime.combine(dt.date.today(), dt.time()).timestamp() * 1000
    start = int(midnight)

    claude = claude_events()
    codex, fallback = codex_events()
    fb_today = sum(e[2] for e in fallback if start <= e[0] <= end)
    db = sqlite3.connect(f'file:{a.db}?mode=ro', uri=True)
    report = {'核对时刻': dt.datetime.fromtimestamp(end / 1000).strftime('%Y-%m-%d %H:%M:%S'), '家': {}}
    ok = True
    for tool, events in (('claude', claude), ('codex', codex + [e for e in fallback])):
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
