// 设置 ·「模型价格」页（R-010、R-011；设计稿 design/draft-8 的 p1–p7）。
// 价格表状态和「立即更新」、用过的模型（没单价的在前）、每行单价和来源、内联填写 / 修改 / 删掉手填。
import { useEffect, useRef, useState } from 'react';
import { CircleAlert } from 'lucide-react';
import type { ModelPriceRow, PricingState } from '@shared/contracts';
import { formatTokens } from '@shared/format';
import { updatedText } from '@shared/time-text';
import { api } from './state';

const TOOL_LABEL = { claude: 'Claude', codex: 'GPT', gemini: 'Gemini', deepseek: 'DeepSeek', other: '其他' } as const;
type Per1M = NonNullable<ModelPriceRow['per1M']>;
const FIELDS: Array<{ key: keyof Per1M; label: string; required: boolean }> = [
  { key: 'input', label: '输入', required: true },
  { key: 'output', label: '输出', required: true },
  { key: 'cacheRead', label: '缓存读', required: false },
  { key: 'cacheWrite', label: '缓存写', required: false },
];

const money = (v: number) => '$' + (v >= 0.01 ? v.toFixed(2) : String(Number(v.toPrecision(3))));

function priceLine(p: Per1M): string {
  return `输入 ${money(p.input)} · 输出 ${money(p.output)}`
    + (p.cacheRead !== null ? ` · 缓存读 ${money(p.cacheRead)}` : '')
    + (p.cacheWrite !== null ? ` · 缓存写 ${money(p.cacheWrite)}` : '');
}

function sourceText(r: ModelPriceRow): string {
  if (r.source === 'override') return '手填';
  const name = r.source === 'bundled' ? '内置价格表' : 'LiteLLM';
  return r.matchedKey && r.matchedKey !== r.model ? `${name}（按 ${r.matchedKey}）` : name;
}

function statusText(s: PricingState, now: number): string {
  if (s.syncing) return '正在更新…';
  const when = s.lastSyncedAt ? new Date(s.lastSyncedAt) : null;
  const date = when ? `${when.getMonth() + 1}月${when.getDate()}日 ${String(when.getHours()).padStart(2, '0')}:${String(when.getMinutes()).padStart(2, '0')}` : '';
  if (s.lastError) {
    return s.source === 'bundled' && !when
      ? `这次没更新成功（${s.lastError}），现在用的是安装包里带的价格表。1 小时后会自动再试，也可以检查网络或系统代理后点「立即更新」。`
      : `这次没更新成功（${s.lastError}），沿用 ${date} 的价格表。1 小时后会自动再试，也可以检查网络或系统代理后点「立即更新」。`;
  }
  if (s.source === 'bundled') return '现在用的是安装包里带的价格表，还没联网更新过。连上网后点「立即更新」。';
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
  const focusAfter = useRef<string | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    let alive = true;
    const load = () => void api.getPricing().then((s) => { if (alive) setState(s); });
    load();
    const off = api.onPricingChanged(load);
    return () => { alive = false; off(); };
  }, []);

  // 后台正在下载时每 2 秒看一次，下载结束（包括失败、沿用缓存）后按钮恢复（审查第 1 轮第 11 条：失败时没有变化通知）
  const syncing = state?.syncing ?? false;
  useEffect(() => {
    if (!syncing) return;
    let alive = true;
    const t = setInterval(() => void api.getPricing().then((s) => { if (alive && !s.syncing) setState(s); }), 2000);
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
    setEditing(r.model);
    focusAfter.current = '.edit input';
  }
  function endEdit(model: string, live?: string) {
    setEditing(null);
    setBad(null);
    focusAfter.current = `[data-pedit="${CSS.escape(model)}"]`;
    if (live) onLive(live);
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
    setState(await api.setPriceOverride(r.model, per1M));
    endEdit(r.model, '已保存，费用已按新单价重算');
  }
  async function reset(r: ModelPriceRow) {
    setState(await api.setPriceOverride(r.model, null));
    endEdit(r.model, r.hasCatalogPrice ? '已恢复 LiteLLM 的单价，费用已重算' : '已删掉手填的单价，费用已重算');
  }
  async function sync() {
    if (!state || state.syncing) return;
    setState({ ...state, syncing: true });
    const next = await api.syncPricing();
    setState(next);
    onLive(next.lastError ? `价格表这次没更新成功：${next.lastError}` : '价格表已更新');
    focusAfter.current = '#priceSync';
  }

  if (!state) return <div className="pricing" />;
  const now = Date.now();
  const badText = bad ? `${FIELDS.find((f) => f.key === bad)!.label}单价${FIELDS.find((f) => f.key === bad)!.required ? '必填，要' : '要么空着，要么'}填 0 以上、小于 10000 的数字` : '';

  return (
    <div className="pricing" ref={rootRef}>
      <section>
        <div className="line">
          <span className="grow"><b className="ptitle">价格表</b><span className="hint">{statusText(state, now)}</span></span>
          <button className="btn small" id="priceSync" disabled={state.syncing} onClick={() => void sync()}>{state.syncing ? '更新中…' : '立即更新'}</button>
        </div>
        <div className="hint pnote">从 LiteLLM 公开价格表每天自动更新一次。费用按这里的 API 单价折算（美元），不是订阅的实际花费。GPT 单次请求输入超过 27.2 万 token 时按长上下文单价算。</div>
      </section>
      <section>
        <h2>用过的模型（{state.rows.length}） <span className="hint">单价是美元 / 百万 token</span></h2>
        <ul className="mlist">
          {state.rows.length === 0 && <li className="mempty">还没有用量记录。用过 Claude Code、Codex 或 Antigravity 以后，用过的模型会列在这里。</li>}
          {state.rows.map((r) => {
            const isEditing = editing === r.model;
            const longTip = r.longContext && r.source !== 'override'
              ? `超过 ${(r.longContext.threshold / 10000).toFixed(1).replace(/\.0$/, '')} 万 token 时：输入 ${money(r.longContext.per1M.input)} · 输出 ${money(r.longContext.per1M.output)}${r.longContext.per1M.cacheRead !== null ? ` · 缓存读 ${money(r.longContext.per1M.cacheRead)}` : ''}`
              : null;
            const btn = isEditing ? null : (
              <button className="btn small" data-pedit={r.model} aria-label={`${r.per1M ? '改' : '填'} ${r.model} 的单价`} onClick={() => startEdit(r)}>
                {r.per1M ? '改单价' : '填单价'}
              </button>
            );
            return (
              <li key={`${r.tool}:${r.model}`}>
                <div className="r1">
                  <span>{r.model}</span><span className="tool">{TOOL_LABEL[r.tool]}</span>
                  {r.per1M && <span className="src">· {sourceText(r)}</span>}
                  <span className="used num">用了 {formatTokens(r.tokens)}</span>
                </div>
                <div className="r2">
                  {r.per1M
                    ? <span className="pl" title={longTip ?? undefined}>{priceLine(r.per1M)}{longTip ? ' · 长上下文另计' : ''}</span>
                    : <span className="warn"><CircleAlert className="icon" aria-hidden="true" />没有单价，未计入费用</span>}
                  {btn}
                </div>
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
                        : <span className="hint">美元 / 百万 token；缓存价空着就按输入价算{r.longContext ? '。手填后都按这里的单价算，不再按长上下文加价' : ''}</span>}
                    </div>
                    <div className="acts">
                      {r.source === 'override' && (
                        <button className="btn small" onClick={() => void reset(r)}>{r.hasCatalogPrice ? '恢复 LiteLLM 的单价' : '删掉手填的单价'}</button>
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
