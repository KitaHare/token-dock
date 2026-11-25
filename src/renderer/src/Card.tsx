// 悬停卡（R-003）：单独的不抢焦点的窗口，显示某一家的详情。
import { CircleAlert, X } from 'lucide-react';
import type { DockSnapshot, HoverState, ProviderCard, Settings } from '@shared/contracts';
import { formatMoney, formatPercent, formatTokens } from '@shared/format';
import { barColor, Logo } from './components';
import { api, useNow, useReportSize } from './state';
import { LOADING_TEXT, NAMES, freqText, resetLine, updatedLine } from './text';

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
  if (card.status === 'never') return notice;
  return (
    <>
      {notice}
      <WinBlock card={card} kind="fiveHour" now={now} />
      <WinBlock card={card} kind="week" now={now} />
      {card.today.tokens !== null && (
        <div className="totals">
          <div><div className="label">今日</div><div className="value num">{formatTokens(card.today.tokens)} <span className="label">token</span></div></div>
          <div><div className="label">本月</div><div className="value num">{formatTokens(card.month.tokens ?? 0)} <span className="label">token</span></div></div>
        </div>
      )}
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
