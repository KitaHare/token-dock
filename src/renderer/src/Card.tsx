// 悬停卡（R-003）：单独的不抢焦点的窗口，显示某一家的详情。
// 第二期：今日 / 本月下面加费用（比 token 小、灰色，DESIGN.md 第 2 节）、reset（R-021）、运行中的会话（R-012）。
import { CircleAlert, X } from 'lucide-react';
import type { ActiveSession, DockSnapshot, HoverState, ProviderCard, ResetCredits, Settings } from '@shared/contracts';
import { formatMoney, formatPercent, formatRemaining, formatTokens, formatUsd } from '@shared/format';
import { barColor, Logo } from './components';
import { api, useNow, useReportSize } from './state';
import { LOADING_TEXT, NAMES, costTip, freqText, liveResets, resetLine, sessionMeta, sessionTitle, updatedLine } from './text';

function WinBlock({ card, kind, now }: { card: ProviderCard; kind: 'fiveHour' | 'week'; now: number }) {
  const w = card[kind];
  const pct = w?.remainingPercent ?? null;
  const low = Boolean(w?.isLow);
  return (
    <div className="win">
      <div className="row1">
        <span className="title">{kind === 'fiveHour' ? '5 小时（内圈）' : '一周（外圈）'}</span>
        <span className={`pct num${low ? ' low' : ''}`}>
          {formatPercent(pct)}
          <small>剩余{w?.isReset ? ' · 已重置' : ''}</small>
        </span>
      </div>
      <div className="bar"><i style={{ width: `${pct ?? 0}%`, background: barColor(card.id, low) }} /></div>
      <div className="reset">{resetLine(card, kind, now)}</div>
    </div>
  );
}

/** reset 张数，右边是每张卡还剩多久过期（早的在前）；没有卡写「reset 0」；resets 为 null（读不到、这一家还没有来源）不显示（R-021）。 */
function ResetRow({ resets, now }: { resets: ResetCredits | null; now: number }) {
  if (!resets) return null;
  const { count, left } = liveResets(resets, now);
  const tip = count ? `${count} 张重置卡，用一张可以把 5 小时和一周的额度都重置；右边是每张卡还剩多久过期` : '现在没有重置卡';
  return (
    <div className="reset-row" title={tip}>
      <span className="rl">reset<b className="num">{count}</b></span>
      <span className="rx num">{left.map(formatRemaining).join(' · ')}</span>
    </div>
  );
}

/** 运行中的会话，最多 5 个，多了写「另有 N 个运行中」（R-012）。 */
function Sessions({ list, total, now }: { list: ActiveSession[]; total: number; now: number }) {
  if (!list.length) return null;
  return (
    <div className="sess">
      <h4><span>运行中的会话</span><span className="num">{total}</span></h4>
      {list.map((s) => {
        const meta = sessionMeta(s, now);
        return (
          <div className="srow2" key={s.sessionId}>
            <div className="r1">
              <span className={`t${s.title ? '' : ' untitled'}`} title={s.title ?? undefined}>{sessionTitle(s)}</span>
              <span className="tok num">{formatTokens(s.totalTokens)}</span>
            </div>
            <div className="r2">
              <span className="m" title={meta}>{meta}</span>
              {s.contextPercent !== null && <span className="ctx num" title="最近一次请求占模型上下文窗口的比例">上下文 {formatPercent(s.contextPercent)}</span>}
            </div>
          </div>
        );
      })}
      {total > list.length && <div className="more">另有 {total - list.length} 个运行中</div>}
    </div>
  );
}

function Body({ card, settings, now }: { card: ProviderCard; settings: Settings; now: number }) {
  if (card.status === 'loading') {
    return <div className="notice"><span>{LOADING_TEXT[card.id]}</span></div>;
  }
  const notice = card.notice && (
    <div className="notice">
      <CircleAlert className="icon" aria-hidden="true" />
      <span><b>{card.notice.title}</b><br />{card.notice.text}</span>
    </div>
  );
  if (card.id === 'deepseek') {
    const b = card.balance;
    if (!b) return notice;
    const money = (v: number | null) => (v === null ? '—' : formatMoney(v, b.currency));
    return (
      <>
        {notice}
        <div className="balance">
          <div className={`big num${b.isLow ? ' low' : ''}`}>{money(b.amount)}</div>
          <div className="sub">
            赠送 {money(b.granted)} · 充值 {money(b.toppedUp)}
            {b.isLow && <><br />余额低于 ¥5</>}
            <br />{freqText(settings.deepseekIntervalMinutes)}
          </div>
        </div>
      </>
    );
  }
  // 额度从没读到时只是不画额度那两块；用量、reset、会话来源不同，照样显示（审查第 1 轮第 7 条）
  const quota = card.status !== 'never';
  return (
    <>
      {notice}
      {quota && <WinBlock card={card} kind="fiveHour" now={now} />}
      {quota && <WinBlock card={card} kind="week" now={now} />}
      {card.today.tokens !== null && (
        <div className="totals">
          <div>
            <div className="label">今日</div>
            <div className="value num">{formatTokens(card.today.tokens)} <span className="label">token</span></div>
            <div className="cost num" title={costTip(card.today.costUsd, card.today.unpricedModels)}>{formatUsd(card.today.costUsd)}</div>
          </div>
          <div>
            <div className="label">本月</div>
            <div className="value num">{formatTokens(card.month.tokens ?? 0)} <span className="label">token</span></div>
            <div className="cost num" title={costTip(card.month.costUsd, card.month.unpricedModels)}>{formatUsd(card.month.costUsd)}</div>
          </div>
        </div>
      )}
      <ResetRow resets={card.resets} now={now} />
      <Sessions list={card.sessions} total={card.activeSessions} now={now} />
    </>
  );
}

export function Card({ snapshot, settings, hover }: { snapshot: DockSnapshot | null; settings: Settings; hover: HoverState }) {
  const now = useNow();
  const card = hover ? snapshot?.providers.find((p) => p.id === hover.id) ?? null : null;
  const ref = useReportSize<HTMLDivElement>(hover?.id ?? '', [card, hover?.pinned, settings.deepseekIntervalMinutes, now]);
  return (
    <div className="card glass" onMouseEnter={() => api.cardPointer(true)} onMouseLeave={() => api.cardPointer(false)}>
      <div className="card-inner" ref={ref}>
        {card && (
          <>
            <div className="head">
              <Logo id={card.id} />
              <span className="name">{NAMES[card.id]}</span>
              {card.plan && <span className="plan">{card.plan}</span>}
              <span className="updated">{card.status === 'loading' ? '' : updatedLine(card, now)}</span>
              {hover?.pinned && (
                <button className="icon-btn" aria-label="收起详情" title="收起" onClick={() => api.unpin()}>
                  <X className="icon" aria-hidden="true" />
                </button>
              )}
            </div>
            <Body card={card} settings={settings} now={now} />
          </>
        )}
      </div>
    </div>
  );
}
