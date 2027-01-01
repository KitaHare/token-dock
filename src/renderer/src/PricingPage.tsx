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
const FIELD_1H: (typeof FIELDS)[number] = { key: 'cacheWrite1h', label: '1 小时缓存写', required: false };
/** 1 小时缓存写只有 Claude 有；别家价格表里带了这个单价的也给改，免得有一项算进费用却看不到。 */
export function fieldsOf(r: ModelPriceRow): typeof FIELDS {
  return r.tool === 'claude' || r.per1M?.cacheWrite1h != null ? [...FIELDS, FIELD_1H] : FIELDS;
}
export function invalidText(key: keyof Per1M): string {
  return `请输入 0 以上、小于 10000 的有效${[...FIELDS, FIELD_1H].find((f) => f.key === key)!.label}单价`;
}
/** 编辑框里预填的数：每 token 单价乘一百万会带出浮点误差（0.09999999999999999），去掉；误差只在第 16 位，前 15 位照原样。去掉后到了 10000 的不去，不然预填的数存不回去。 */
export function draftText(v: number | null | undefined): string {
  if (v == null) return '';
  const rounded = Number(v.toPrecision(15));
  return String(v < 10000 && rounded >= 10000 ? v : rounded);
}

const SAVE_FAILED = '保存失败：后台统计服务无响应，请稍后重试。';

const money = (v: number) => '$' + (v === 0 || v >= 0.01 ? v.toFixed(2) : String(Number(v.toPrecision(3))));

function priceLine(p: Per1M): string {
  return `输入 ${money(p.input)} · 输出 ${money(p.output)}`
    + (p.cacheRead !== null ? ` · 缓存读 ${money(p.cacheRead)}` : '')
    + (p.cacheWrite !== null ? ` · 缓存写 ${money(p.cacheWrite)}` : '');
}

export function sourceText(r: ModelPriceRow): string {
  if (r.source === 'override') return '自定义';
  // 补充表的条目名带内部前缀（core/pricing/catalog.ts 的 EXTRA_KEY_PREFIX），不给用户看
  const key = r.matchedKey?.replace(/^models\.dev\//, '');
  const name = r.source === 'bundled' ? '内置价格表' : 'LiteLLM';
  return key && key !== r.model ? `${name}（匹配 ${key}）` : name;
}

/** 长上下文门槛：整千的写成「27.2 万」，其他的写原数（32768 写成 3.3 万会差出两百多）。 */
export function thresholdText(n: number): string {
  return n % 1000 === 0 ? `${String(n / 10000)} 万` : n.toLocaleString('en-US');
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

const rowKey = (r: ModelPriceRow) => `${r.tool}:${r.model}`;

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
    setDraft(Object.fromEntries(fieldsOf(r).map((f) => [f.key, draftText(p?.[f.key])])));
    setBad(null);
    setSaveFailed(false);
    setEditing(rowKey(r)); // 同一模型可能在两个厂商下各一行（如 Codex 和 Claude Code 都用 claude-…），按行区分
    focusAfter.current = '.edit input';
  }
  function endEdit(r: ModelPriceRow, live?: string) {
    setEditing(null);
    setBad(null);
    focusAfter.current = `[data-pedit="${CSS.escape(rowKey(r))}"]`;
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
    for (const f of fieldsOf(r)) {
      const v = parseField(draft[f.key] ?? '', f.required);
      if (!v.ok) {
        setBad(f.key);
        focusAfter.current = `[data-pf="${f.key}"]`;
        return;
      }
      out[f.key] = v.value;
    }
    const per1M: Per1M = { input: out.input!, output: out.output!, cacheRead: out.cacheRead ?? null, cacheWrite: out.cacheWrite ?? null, cacheWrite1h: out.cacheWrite1h ?? null };
    if (await override(r.model, per1M)) endEdit(r, '已保存，费用已按新单价重算');
  }
  async function reset(r: ModelPriceRow) {
    if (await override(r.model, null)) endEdit(r, r.hasCatalogPrice ? '已恢复默认单价，费用已重算' : '已清除自定义单价，费用已重算');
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
  const badText = bad ? invalidText(bad) : '';

  return (
    <div className="pricing" ref={rootRef}>
      <section>
        <div className="line">
          <span className="grow"><b className="ptitle">价格表</b><span className="hint">{statusText(state, now)}</span></span>
          <button className="btn small" id="priceSync" disabled={state.syncing} onClick={() => void sync()}>{state.syncing ? '更新中…' : '立即更新'}</button>
        </div>
        <div className="hint pnote">每日自动从 LiteLLM 公开价格表同步，缺少的官方单价由内置价格表补充，官方价都没有时用同名的第三方托管价。费用按 API 单价折算，不代表订阅实际支出；GPT 等模型的单次输入超过门槛时，按长上下文单价计费；标有「低谷时段半价」的模型，低谷时段按半价计费。</div>
      </section>
      <section>
        <h2>已使用模型（{state.rows.length}） <span className="hint">单位：美元 / 百万 token</span></h2>
        <ul className="mlist">
          {state.rows.length === 0 && <li className="mempty">暂无用量记录。使用 Claude Code、Codex、Antigravity、Zed、DSH 或 Grok Build 后将在此显示。</li>}
          {state.rows.map((r) => {
            const isEditing = editing === rowKey(r);
            const longTip = r.longContext && r.source !== 'override'
              ? `超过 ${thresholdText(r.longContext.threshold)} token 时：输入 ${money(r.longContext.per1M.input)} · 输出 ${money(r.longContext.per1M.output)}${r.longContext.per1M.cacheRead !== null ? ` · 缓存读 ${money(r.longContext.per1M.cacheRead)}` : ''}`
              : null;
            const btn = isEditing ? null : (
              <button className="btn small" data-pedit={rowKey(r)} aria-label={`${r.per1M ? '编辑' : '设置'} ${r.model} 的单价`} onClick={() => startEdit(r)}>
                {r.per1M ? '编辑单价' : '设置单价'}
              </button>
            );
            return (
              <li key={rowKey(r)}>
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
                {isEditing && (
                  <div
                    className="edit"
                    role="group"
                    aria-label={`${r.model} 的单价`}
                    onKeyDown={(e) => {
                      // Esc 只取消这一行，不关设置窗口；Enter 保存
                      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); endEdit(r); }
                      if (e.key === 'Enter' && (e.target as HTMLElement).tagName === 'INPUT') { e.preventDefault(); void save(r); }
                    }}
                  >
                    {fieldsOf(r).map((f) => (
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
                        : <span className="hint">单位：美元 / 百万 token；缓存单价留空时按输入价计算{fieldsOf(r).includes(FIELD_1H) ? '，1 小时缓存写留空时按缓存写计算' : ''}{r.longContext ? '。自定义后将统一按此单价计费，不再区分长上下文' : r.offPeak ? '。自定义后将统一按此单价计费，不再区分高峰和低谷' : ''}</span>}
                    </div>
                    <div className="acts">
                      {r.source === 'override' && (
                        <button className="btn small" onClick={() => void reset(r)}>{r.hasCatalogPrice ? '恢复默认单价' : '清除自定义单价'}</button>
                      )}
                      <span className="grow" />
                      <button className="btn small" onClick={() => endEdit(r)}>取消</button>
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
