// 设置 ·「模型价格」页（R-010、R-011；设计稿 design/draft-8 的 p1–p7）。
// 价格表状态和「立即更新」、用过的模型（没单价的在前）、每行单价和来源、内联填写 / 修改 / 删掉手填。
import { useEffect, useRef, useState } from 'react';
import { CircleAlert } from 'lucide-react';
import type { ModelPriceRow, PricingState } from '@shared/contracts';
import { formatTokens } from '@shared/format';
import { updatedText } from '@shared/time-text';
import { VENDOR_STYLES } from '@shared/vendors';
import { api } from './state';

type Per1M = NonNullable<ModelPriceRow['per1M']>;
const FIELDS: Array<{ key: keyof Per1M; label: string; required: boolean }> = [
  { key: 'input', label: '输入', required: true },
  { key: 'output', label: '输出', required: true },
  { key: 'cacheRead', label: '缓存读', required: false },
  { key: 'cacheWrite', label: '缓存写', required: false },
];

const SAVE_FAILED = '保存失败：后台统计服务无响应，请稍后重试。';

const money = (v: number) => '$' + (v >= 0.01 ? v.toFixed(2) : String(Number(v.toPrecision(3))));

function priceLine(p: Per1M): string {
  return `输入 ${money(p.input)} · 输出 ${money(p.output)}`
    + (p.cacheRead !== null ? ` · 缓存读 ${money(p.cacheRead)}` : '')
    + (p.cacheWrite !== null ? ` · 缓存写 ${money(p.cacheWrite)}` : '');
}

function sourceText(r: ModelPriceRow): string {
  if (r.source === 'override') return '自定义';
  const name = r.source === 'bundled' ? '内置价格表' : 'LiteLLM';
  return r.matchedKey && r.matchedKey !== r.model ? `${name}（匹配 ${r.matchedKey}）` : name;
}

function changeText(change: NonNullable<ModelPriceRow['priceChange']>): string {
  const day = new Date(change.until);
  return `${day.getFullYear()}年${day.getMonth() + 1}月${day.getDate()}日前的用量按旧价计算：${priceLine(change.per1M)}`;
}

const OFF_PEAK_TIP = '所列为高峰价。高峰时段为北京时间周一至周五 9:00–12:00、14:00–18:00，其余时段减半';

function statusText(s: PricingState, now: number): string {
  if (s.syncing) return '正在更新…';
  const when = s.lastSyncedAt ? new Date(s.lastSyncedAt) : null;
  const date = when ? `${when.getMonth() + 1}月${when.getDate()}日 ${String(when.getHours()).padStart(2, '0')}:${String(when.getMinutes()).padStart(2, '0')}` : '';
  if (s.lastError) {
    return s.source === 'bundled' && !when
      ? `同步失败（${s.lastError}），当前使用内置价格表。1 小时后将自动重试，也可检查网络或代理后手动更新。`
      : `同步失败（${s.lastError}），沿用 ${date} 的价格表。1 小时后将自动重试，也可检查网络或代理后手动更新。`;
  }
  if (s.source === 'bundled') return '当前使用内置价格表，尚未在线同步。联网后可点击「立即更新」。';
  return `${when ? updatedText(when.getTime(), now) + ' · ' : ''}共 ${s.catalogSize} 个模型`;
}

function parseField(v: string, required: boolean): { ok: true; value: number | null } | { ok: false } {
  const t = v.trim();
  if (t === '') return required ? { ok: false } : { ok: true, value: null };
  if (!/^\d+(\.\d+)?$/.test(t)) return { ok: false };
  const n = Number(t);
  return n >= 0 && n < 10000 ? { ok: true, value: n } : { ok: false };
}

export function PricingPage({ onLive }: { onLive: (text: string) => void }) {
  const [state, setState] = useState<PricingState | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [draft, setDraft] = useState<Record<string, string>>({});
  const [bad, setBad] = useState<keyof Per1M | null>(null);
  /** 数据核心没响应：第一次就没读到（整页改显示出错），或者这次保存没成功 */
  const [loadFailed, setLoadFailed] = useState(false);
  const [saveFailed, setSaveFailed] = useState(false);
  const focusAfter = useRef<string | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);

  const alive = useRef(true);
  const load = () => {
    setLoadFailed(false);
    void api.getPricing().then((s) => { if (alive.current) setState(s); }, () => { if (alive.current) setLoadFailed(true); });
  };
  useEffect(() => {
    alive.current = true;
    load();
    const off = api.onPricingChanged(load);
    return () => { alive.current = false; off(); };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // 后台正在下载时每 2 秒看一次，下载结束（包括失败、沿用缓存）后按钮恢复（审查第 1 轮第 11 条：失败时没有变化通知）
  const syncing = state?.syncing ?? false;
  useEffect(() => {
    if (!syncing) return;
    let alive = true;
    const t = setInterval(() => void api.getPricing().then((s) => { if (alive && !s.syncing) setState(s); }, () => undefined), 2000);
    return () => { alive = false; clearInterval(t); };
  }, [syncing]);

  // 列表重画后把焦点放回刚才那一行
  useEffect(() => {
    const sel = focusAfter.current;
    if (!sel) return;
    focusAfter.current = null;
    rootRef.current?.querySelector<HTMLElement>(sel)?.focus();
  });

  function startEdit(r: ModelPriceRow) {
    const p = r.per1M;
    setDraft({
      input: p ? String(p.input) : '', output: p ? String(p.output) : '',
      cacheRead: p?.cacheRead != null ? String(p.cacheRead) : '', cacheWrite: p?.cacheWrite != null ? String(p.cacheWrite) : '',
    });
    setBad(null);
    setSaveFailed(false);
    setEditing(`${r.tool}:${r.model}`); // 同一模型可能在两个厂商下各一行（如 Codex 和 Claude Code 都用 claude-…），按行区分
    focusAfter.current = '.edit input';
  }
  function endEdit(model: string, live?: string) {
    setEditing(null);
    setBad(null);
    focusAfter.current = `[data-pedit="${CSS.escape(model)}"]`;
    if (live) onLive(live);
  }
  async function override(model: string, per1M: Per1M | null): Promise<boolean> {
    setSaveFailed(false);
    try {
      setState(await api.setPriceOverride(model, per1M));
      return true;
    } catch {
      setSaveFailed(true);
      onLive(SAVE_FAILED);
      return false;
    }
  }
  async function save(r: ModelPriceRow) {
    const out: Partial<Record<keyof Per1M, number | null>> = {};
    for (const f of FIELDS) {
      const v = parseField(draft[f.key] ?? '', f.required);
      if (!v.ok) {
        setBad(f.key);
        focusAfter.current = `[data-pf="${f.key}"]`;
        return;
      }
      out[f.key] = v.value;
    }
    // 1 小时缓存写价界面上不改，保存时沿用原来的（审查第 1 轮第 10 条：写成 null 会让 Claude 的 1 小时写改按 5 分钟写的价算）
    const per1M: Per1M = { input: out.input!, output: out.output!, cacheRead: out.cacheRead ?? null, cacheWrite: out.cacheWrite ?? null, cacheWrite1h: r.per1M?.cacheWrite1h ?? null };
    if (await override(r.model, per1M)) endEdit(r.model, '已保存，费用已按新单价重算');
  }
  async function reset(r: ModelPriceRow) {
    if (await override(r.model, null)) endEdit(r.model, r.hasCatalogPrice ? '已恢复默认单价，费用已重算' : '已清除自定义单价，费用已重算');
  }
  async function useCurrentPrice(r: ModelPriceRow) {
    setSaveFailed(false);
    try {
      setState(await api.clearPriceChanges(r.model));
      onLive('已全部按现价计算，费用已重算');
    } catch {
      onLive(SAVE_FAILED);
    }
    focusAfter.current = `[data-pedit="${CSS.escape(r.model)}"]`;
  }
  async function sync() {
    if (!state || state.syncing) return;
    setState({ ...state, syncing: true });
    let next: PricingState;
    try {
      next = await api.syncPricing();
    } catch {
      next = { ...state, syncing: false, lastError: '后台统计服务无响应' };
    }
    setState(next);
    onLive(next.lastError ? `价格表同步失败：${next.lastError}` : '价格表已更新');
    focusAfter.current = '#priceSync';
  }

  if (!state) {
    return (
      <div className="pricing">
        {loadFailed && (
          <section role="alert">
            <div className="line">
              <span className="grow"><b className="ptitle">无法获取模型价格</b><span className="hint">后台统计服务无响应，请点击重新读取；若仍异常，可从托盘菜单退出 TokenDock 后重新启动。</span></span>
              <button className="btn small" onClick={load}>重新读取</button>
            </div>
          </section>
        )}
      </div>
    );
  }
  const now = Date.now();
  const badText = bad ? `请输入 0 以上、小于 10000 的有效${FIELDS.find((f) => f.key === bad)!.label}单价` : '';

  return (
    <div className="pricing" ref={rootRef}>
      <section>
        <div className="line">
          <span className="grow"><b className="ptitle">价格表</b><span className="hint">{statusText(state, now)}</span></span>
          <button className="btn small" id="priceSync" disabled={state.syncing} onClick={() => void sync()}>{state.syncing ? '更新中…' : '立即更新'}</button>
        </div>
        <div className="hint pnote">每日自动从 LiteLLM 公开价格表同步。费用按 API 单价折算，不代表订阅实际支出；GPT 单次输入超过 27.2 万 token 时按长上下文单价计费；DeepSeek 低谷时段按半价计费。模型调价后，之前的用量仍按旧价计算。</div>
      </section>
      <section>
        <h2>已使用模型（{state.rows.length}） <span className="hint">单位：美元 / 百万 token</span></h2>
        <ul className="mlist">
          {state.rows.length === 0 && <li className="mempty">暂无用量记录。使用 Claude Code、Codex、Antigravity 或 DSH 后将在此显示。</li>}
          {state.rows.map((r) => {
            const isEditing = editing === `${r.tool}:${r.model}`;
            const longTip = r.longContext && r.source !== 'override'
              ? `超过 ${(r.longContext.threshold / 10000).toFixed(1).replace(/\.0$/, '')} 万 token 时：输入 ${money(r.longContext.per1M.input)} · 输出 ${money(r.longContext.per1M.output)}${r.longContext.per1M.cacheRead !== null ? ` · 缓存读 ${money(r.longContext.per1M.cacheRead)}` : ''}`
              : null;
            const btn = isEditing ? null : (
              <button className="btn small" data-pedit={r.model} aria-label={`${r.per1M ? '编辑' : '设置'} ${r.model} 的单价`} onClick={() => startEdit(r)}>
                {r.per1M ? '编辑单价' : '设置单价'}
              </button>
            );
            return (
              <li key={`${r.tool}:${r.model}`}>
                <div className="r1">
                  <span>{r.model}</span><span className="tool">{VENDOR_STYLES[r.tool].name}</span>
                  {r.per1M && <span className="src">· {sourceText(r)}</span>}
                  {r.channels && r.channels.length > 0 && (
                    <span className="chtag" title={`接入通道：${r.channels.join('、')}`}>通道 {r.channels.join(' / ')}</span>
                  )}
                  <span className="used num">累计 {formatTokens(r.tokens)}</span>
                </div>
                <div className="r2">
                  {r.per1M
                    ? <span className="pl" title={longTip ?? (r.offPeak ? OFF_PEAK_TIP : undefined)}>{priceLine(r.per1M)}{longTip ? ' · 含长上下文计费' : ''}{r.offPeak ? ' · 低谷时段半价' : ''}</span>
                    : <span className="warn"><CircleAlert className="icon" aria-hidden="true" />缺少单价，未计入费用</span>}
                  {btn}
                </div>
                {r.priceChange && !isEditing && (
                  <div className="r2">
                    <span className="pl">{changeText(r.priceChange)}</span>
                    <button className="btn small" aria-label={`${r.model} 的全部用量按现价计算`} title="价格表更正错误单价时使用：不再保留旧价，全部用量按现价计算" onClick={() => void useCurrentPrice(r)}>全部按现价</button>
                  </div>
                )}
                {isEditing && (
                  <div
                    className="edit"
                    role="group"
                    aria-label={`${r.model} 的单价`}
                    onKeyDown={(e) => {
                      // Esc 只取消这一行，不关设置窗口；Enter 保存
                      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); endEdit(r.model); }
                      if (e.key === 'Enter' && (e.target as HTMLElement).tagName === 'INPUT') { e.preventDefault(); void save(r); }
                    }}
                  >
                    {FIELDS.map((f) => (
                      <label key={f.key}>
                        {f.label}{f.required ? '' : '（选填）'}
                        <input
                          inputMode="decimal"
                          data-pf={f.key}
                          value={draft[f.key] ?? ''}
                          aria-required={f.required || undefined}
                          aria-invalid={bad === f.key || undefined}
                          aria-describedby={bad === f.key ? 'perr' : undefined}
                          onChange={(e) => setDraft({ ...draft, [f.key]: e.target.value })}
                        />
                      </label>
                    ))}
                    <div className="acts">
                      {bad
                        ? <span className="hint err" id="perr">{badText}</span>
                        : saveFailed ? <span className="hint err">{SAVE_FAILED}</span>
                        : <span className="hint">单位：美元 / 百万 token；缓存单价留空时按输入价计算{r.longContext ? '。自定义后将统一按此单价计费，不再区分长上下文' : r.offPeak ? '。自定义后将统一按此单价计费，不再区分高峰和低谷' : ''}</span>}
                    </div>
                    <div className="acts">
                      {r.source === 'override' && (
                        <button className="btn small" onClick={() => void reset(r)}>{r.hasCatalogPrice ? '恢复默认单价' : '清除自定义单价'}</button>
                      )}
                      <span className="grow" />
                      <button className="btn small" onClick={() => endEdit(r.model)}>取消</button>
                      <button className="btn small primary" onClick={() => void save(r)}>保存</button>
                    </div>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      </section>
    </div>
  );
}
