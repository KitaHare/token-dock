// 设置窗口（R-006、R-007、R-013）：位置、显示方式、玻璃透明度、显示哪几家和顺序、DeepSeek 刷新频率、开机自启。改动立即生效。
// 第二期：分「常规」「模型价格」两页（R-010、R-011；设计稿 draft-8 p1–p7），方向键切换。
// 第 13 轮：「常规」页最下面加「检查更新」（UpdateRow.tsx，R-035 至 R-038）。
import { useEffect, useRef, useState } from 'react';
import { ChevronDown, ChevronUp, CircleAlert, X } from 'lucide-react';
import { DEEPSEEK_INTERVALS, type ClaudeCodeKind, type ClaudePluginState, type DeepSeekInterval, type GlassStatus, type ProviderId, type Settings, type SettingsTab, type UpdateReveal } from '@shared/contracts';
import { GLASS_MAX, GLASS_MIN, GLASS_STEP } from '@shared/glass';
import { Logo } from './components';
import { PricingPage } from './PricingPage';
import { api } from './state';
import { UpdateRow } from './UpdateRow';
import { FALLBACK_TEXT, INTERVAL_LABEL, NAMES, SETTING_NAMES } from './text';

const ORIENTS: Array<{ value: Settings['orientation']; label: string }> = [
  { value: 'right', label: '屏幕右侧' },
  { value: 'top', label: '屏幕顶部' },
];

// ---------- Claude 额度插件（issue #1） ----------
// Claude 的 5 小时、周额度要靠 TokenDock 的 Claude Code 插件写出来。这里查它装没装，没装就一键安装：
// 由找到的 Claude Code（外装的命令行版优先，其次 Claude 桌面版内置的）自己去 GitHub 下载，TokenDock 不联网。
const CLAUDE_KIND: Record<ClaudeCodeKind, string> = { external: '命令行版 Claude Code', desktop: 'Claude 桌面版内置组件' };
type PluginView =
  | { phase: 'checking' }
  | { phase: 'state'; s: ClaudePluginState }
  | { phase: 'installing'; claude: ClaudeCodeKind }
  | { phase: 'done' }
  | { phase: 'failed'; detail: string; claude: ClaudeCodeKind | null };

function ClaudePluginRow() {
  const [view, setView] = useState<PluginView>({ phase: 'checking' });
  function check() {
    setView({ phase: 'checking' });
    api.getClaudePlugin().then((s) => setView({ phase: 'state', s }), () => setView({ phase: 'failed', detail: '插件状态检测失败', claude: null }));
  }
  useEffect(check, []);
  async function install(claude: ClaudeCodeKind) {
    setView({ phase: 'installing', claude });
    try {
      const r = await api.installClaudePlugin();
      setView(r.ok ? { phase: 'done' } : { phase: 'failed', detail: r.detail, claude: r.reason === 'no-claude' ? null : claude });
    } catch {
      setView({ phase: 'failed', detail: '安装未完成', claude });
    }
  }

  let hint = '';
  let button: { label: string; primary?: boolean; disabled?: boolean; onClick?: () => void } | null = null;
  if (view.phase === 'checking') hint = '正在检测…';
  else if (view.phase === 'installing') {
    hint = `正在通过 ${CLAUDE_KIND[view.claude]} 从 GitHub 下载插件，请稍候。`;
    button = { label: '正在安装…', disabled: true };
  } else if (view.phase === 'done') hint = '安装完成。在新的 Claude Code 会话中完成一次回复即可显示额度。';
  else if (view.phase === 'failed') {
    hint = `安装失败：${view.detail}`;
    const claude = view.claude;
    button = claude ? { label: '重试', onClick: () => void install(claude) } : { label: '重新检查', onClick: check };
  } else {
    const s = view.s;
    if (s.state === 'no-claude') {
      hint = '未检测到 Claude Code。安装命令行版或桌面版后点击「重新检查」，也可参照 README 手动安装插件。';
      button = { label: '重新检查', onClick: check };
    } else if (s.state === 'installed') {
      hint = '已安装，使用 Claude Code 时将自动更新额度。';
    } else if (s.state === 'not-installed') {
      hint = `用于读取 Claude 的 5 小时与周额度。点击「安装」后将通过 ${CLAUDE_KIND[s.claude]} 从 GitHub 获取。`;
      button = { label: '安装', primary: true, onClick: () => void install(s.claude) };
    } else {
      hint = `插件状态检测失败：${s.detail}`;
      button = { label: '安装', primary: true, onClick: () => void install(s.claude) };
    }
  }
  return (
    <div className="line">
      <span>Claude 额度插件<span className="hint" aria-live="polite">{hint}</span></span>
      {button && (
        <button className={`btn small${button.primary ? ' primary' : ''}`} disabled={button.disabled} onClick={button.onClick}>{button.label}</button>
      )}
    </div>
  );
}

const FLOAT_LAYER_KEY = 'tokendock:last-float-layer';

function readStoredFloatLayer(): 'topmost' | 'autohide' {
  try {
    return window.localStorage.getItem(FLOAT_LAYER_KEY) === 'autohide' ? 'autohide' : 'topmost';
  } catch {
    return 'topmost';
  }
}

function saveStoredFloatLayer(layer: 'topmost' | 'autohide'): void {
  try {
    window.localStorage.setItem(FLOAT_LAYER_KEY, layer);
  } catch {
    // 忽略受限环境下的存储异常
  }
}

function parseReveal(v: string | null): UpdateReveal | null {
  return v === 'scroll' || v === 'focus' || v === 'accepted' ? v : null;
}

export function SettingsView({ settings: initial, glass }: { settings: Settings; glass: GlassStatus }) {
  const [settings, setSettings] = useState(initial);
  const [glassValue, setGlassValue] = useState(initial.glassTransparency);
  // 从仪表盘的「去设置里填单价」打开时，地址里带 tab=pricing，直接到模型价格页（不靠消息：界面挂上之前发的消息会丢）
  const [tab, setTab] = useState<SettingsTab>(() => (new URLSearchParams(location.search).get('tab') === 'pricing' ? 'pricing' : 'general'));
  const [live, setLive] = useState('');
  // 打开设置时「更新」一节怎么处理（第 24 轮）：新开的窗口从地址参数拿，已开着的收消息；交给 UpdateRow，处理完清掉
  const [reveal, setReveal] = useState<UpdateReveal | null>(() => parseReveal(new URLSearchParams(location.search).get('reveal')));
  const focusAfter = useRef<string | null>(null);
  const floatingLayer = useRef<'topmost' | 'autohide'>(settings.layer === 'appbar' ? readStoredFloatLayer() : settings.layer);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const bodyRef = useRef<HTMLDivElement | null>(null);

  // 报给主进程的是内容的自然高度（标题 + 正文全高 + 底栏）。工作区比它矮时窗口被截短，正文可以滚动（审查第 1 轮第 10 条）
  useEffect(() => {
    const root = rootRef.current;
    const body = bodyRef.current;
    if (!root || !body) return;
    let last = 0;
    const send = () => {
      // 自然高度 = 现在的高度 + 正文被挡住的那部分（窗口够高时后者为 0）
      // 模型价格页的列表可能很长：窗口最高 680，列表在里面滚动
      const natural = Math.ceil(root.getBoundingClientRect().height + (body.scrollHeight - body.clientHeight));
      const height = tab === 'pricing' ? Math.min(natural, 680) : natural;
      if (height === last) return;
      last = height;
      api.reportContentSize({ width: root.getBoundingClientRect().width, height, key: 'settings' });
    };
    send();
    const ro = new ResizeObserver(send);
    ro.observe(body);
    for (const child of Array.from(body.children)) ro.observe(child);
    return () => ro.disconnect();
  });
  const sliderRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    setSettings(initial);
    setGlassValue(initial.glassTransparency);
  }, [initial]);

  const layer = settings.layer;
  useEffect(() => {
    // 返回悬浮模式时恢复上次的自动隐藏选项（跨设置窗口重开保留）。
    if (layer !== 'appbar') {
      floatingLayer.current = layer;
      saveStoredFloatLayer(layer);
    }
  }, [layer]);

  // 列表重画后把焦点还给刚才操作的那个控件
  useEffect(() => {
    const sel = focusAfter.current;
    if (!sel) return;
    focusAfter.current = null;
    const el = rootRef.current?.querySelector<HTMLElement>(sel);
    const target = el && !(el as HTMLButtonElement).disabled ? el : rootRef.current?.querySelector<HTMLElement>('.plist input');
    target?.focus();
  });

  async function update(patch: Partial<Settings>, focusSel?: string) {
    if (focusSel) focusAfter.current = focusSel;
    setSettings(await api.updateSettings(patch));
  }

  // 拖滑块：实时预览，松手才保存。切页签时滑块会重建，要跟着重新绑（审查第 1 轮第 5 条）
  useEffect(() => {
    const el = sliderRef.current;
    if (!el) return;
    const commit = () => void update({ glassTransparency: Number(el.value) });
    el.addEventListener('change', commit);
    return () => el.removeEventListener('change', commit);
  }, [tab]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // 模型价格页的编辑区自己处理了 Esc（只取消那一行），这里就不关窗口
      if (e.key === 'Escape' && !e.defaultPrevented) api.closeSettings();
    };
    window.addEventListener('keydown', onKey);
    const offTab = api.onSettingsTab((t) => setTab(t));
    const offReveal = api.onUpdateReveal((r) => { setTab('general'); setReveal(r); });
    return () => { window.removeEventListener('keydown', onKey); offTab(); offReveal(); };
  }, []);

  function onTabKey(e: React.KeyboardEvent) {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    e.preventDefault();
    const next: SettingsTab = tab === 'general' ? 'pricing' : 'general';
    setTab(next);
    focusAfter.current = `[data-stab="${next}"]`;
  }

  const fallback = glass.mode === 'fallback' ? glass.reason : null;
  const shownCount = settings.order.filter((id) => settings.shown[id]).length;
  const dsOff = !settings.shown.deepseek;

  function move(id: ProviderId, delta: -1 | 1) {
    const order = [...settings.order];
    const i = order.indexOf(id);
    const j = i + delta;
    if (j < 0 || j >= order.length) return;
    [order[i], order[j]] = [order[j]!, order[i]!];
    void update({ order }, `[data-move="${id}:${delta}"]`);
  }

  function snapTo(orientation: Settings['orientation'], focusSel?: string) {
    void update({ orientation, dockEdge: orientation, dockPosition: null }, focusSel);
  }

  function centerDock() {
    if (settings.dockEdge === null) {
      void update({ dockEdge: settings.orientation, dockPosition: null });
    } else {
      void update({ dockPosition: null });
    }
  }

  function onSegKey(e: React.KeyboardEvent, orientation: Settings['orientation']) {
    if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(e.key)) return;
    e.preventDefault();
    const next = orientation === 'right' ? 'top' : 'right';
    snapTo(next, `[data-orient="${next}"]`);
  }

  const appbar = layer === 'appbar';
  const autohide = layer === 'autohide';
  const position = appbar ? settings.orientation : settings.dockEdge;
  const positionTabStop = position === 'top' ? 'top' : 'right';
  const canCenter = !appbar && (settings.dockEdge === null || settings.dockPosition !== null);

  return (
    <div className="settings glass" ref={rootRef} role="dialog" aria-labelledby="settingsTitle">
      <header>
        <h1 id="settingsTitle">TokenDock 设置</h1>
        <button className="icon-btn" aria-label="关闭设置" onClick={() => api.closeSettings()}><X className="icon" aria-hidden="true" /></button>
      </header>
      <div className="stabs" role="tablist" aria-label="设置页面" onKeyDown={onTabKey}>
        {(['general', 'pricing'] as const).map((t) => (
          <button key={t} role="tab" id={`stab-${t}`} data-stab={t} aria-selected={tab === t} aria-controls="settingsPanel" tabIndex={tab === t ? 0 : -1} className={tab === t ? 'on' : ''} onClick={() => setTab(t)}>
            {t === 'general' ? '常规' : '模型价格'}
          </button>
        ))}
      </div>
      <div className="body" ref={bodyRef} id="settingsPanel" role="tabpanel" aria-labelledby={`stab-${tab}`}>
        {tab === 'pricing' ? <PricingPage onLive={setLive} /> : <>
        <section>
          <h2>位置</h2>
          <div className="pos-row">
            <div className="seg" role="radiogroup" aria-label="位置">
              {ORIENTS.map((o) => {
                const on = position === o.value;
                return (
                  <button
                    key={o.value}
                    role="radio"
                    data-orient={o.value}
                    aria-checked={on}
                    tabIndex={positionTabStop === o.value ? 0 : -1}
                    className={on ? 'on' : ''}
                    onClick={() => snapTo(o.value)}
                    onKeyDown={(e) => onSegKey(e, o.value)}
                  >
                    {o.label}
                  </button>
                );
              })}
            </div>
            {!appbar && (
              <button
                className="btn btn-sm"
                disabled={!canCenter}
                onClick={centerDock}
              >
                {settings.dockEdge === null ? '回边居中' : '居中对齐'}
              </button>
            )}
          </div>
          {!appbar && <div className="hint">按住悬浮栏任意区域移动即可自由拖动，拖至屏幕边缘自动吸附。</div>}
        </section>
        <section>
          <h2>显示方式</h2>
          {api.platform !== 'darwin' && (
            <div role="radiogroup" aria-label="显示方式">
              <label className="radio">
                <input type="radio" name="layer" value="topmost" checked={!appbar} onChange={() => void update({ layer: floatingLayer.current })} />
                <span>悬浮窗口</span>
              </label>
              <label className="radio">
                <input type="radio" name="layer" value="appbar" checked={appbar} onChange={() => void update({ layer: 'appbar' })} />
                <span>停靠屏幕边缘<span className="hint">保留屏幕边缘空间，避免遮挡最大化窗口</span></span>
              </label>
            </div>
          )}
          <div className={`line${appbar ? ' disabled' : ''}`}>
            <span id="autohideLabel">靠边时自动隐藏</span>
            <button
              className={`switch${autohide ? ' on' : ''}`}
              role="switch"
              aria-checked={autohide}
              aria-labelledby="autohideLabel"
              aria-describedby="autohideHint"
              disabled={appbar}
              onClick={() => void update({ layer: autohide ? 'topmost' : 'autohide' })}
            >
              <i />
            </button>
          </div>
          <div className="hint" id="autohideHint">吸附屏幕边缘时自动收起为细线，悬浮于屏幕中央时不隐藏。</div>
        </section>
        <section>
          <h2><label htmlFor="glass">玻璃透明度</label></h2>
          <div className="slider-row">
            <input
              type="range"
              id="glass"
              ref={sliderRef}
              min={GLASS_MIN}
              max={GLASS_MAX}
              step={GLASS_STEP}
              value={glassValue}
              aria-describedby="glassHint glassFallback"
              aria-valuetext={fallback ? `${glassValue}%，当前为半透明深色背景` : `${glassValue}%`}
              onChange={(e) => {
                const v = Number(e.target.value);
                setGlassValue(v);
                api.previewSettings({ glassTransparency: v });
              }}
            />
            <output htmlFor="glass" className="num">{glassValue}%</output>
          </div>
          <div className="hint" id="glassHint">
            {fallback
              ? '拖动可调节半透明深色背景的透明度，不影响文字与图标对比度。'
              : '数值越高背景越通透，不影响文字与图标对比度；浅色背景下可适当调低。'}
          </div>
          <div id="glassFallback" aria-live="polite">
            {fallback && (
              <div className="fallback-note"><CircleAlert className="icon" aria-hidden="true" /><span>{FALLBACK_TEXT[fallback]}</span></div>
            )}
          </div>
        </section>
        <section>
          <h2>显示工具与排序</h2>
          <ul className="plist">
            {settings.order.map((id, i) => (
              <li key={id}>
                <label>
                  <input
                    type="checkbox"
                    data-show={id}
                    checked={settings.shown[id]}
                    disabled={settings.shown[id] && shownCount === 1}
                    onChange={(e) => void update({ shown: { ...settings.shown, [id]: e.target.checked } }, `[data-show="${id}"]`)}
                  />
                  <Logo id={id} />
                  {SETTING_NAMES[id]}
                </label>
                <button className="icon-btn" data-move={`${id}:-1`} aria-label={`${NAMES[id]} 上移`} title="上移" disabled={i === 0} onClick={() => move(id, -1)}>
                  <ChevronUp className="icon" aria-hidden="true" />
                </button>
                <button className="icon-btn" data-move={`${id}:1`} aria-label={`${NAMES[id]} 下移`} title="下移" disabled={i === settings.order.length - 1} onClick={() => move(id, 1)}>
                  <ChevronDown className="icon" aria-hidden="true" />
                </button>
              </li>
            ))}
          </ul>
          <div className="hint" aria-live="polite">{shownCount === 1 ? '至少保留一个显示项。' : ''}</div>
        </section>
        <section>
          <ClaudePluginRow />
        </section>
        <section>
          <div className={`line${dsOff ? ' disabled' : ''}`}>
            <span>DeepSeek 余额刷新间隔<span className="hint">{dsOff ? '隐藏 DeepSeek 时停止查询' : ''}</span></span>
            <select
              aria-label="DeepSeek 余额刷新间隔"
              disabled={dsOff}
              value={settings.deepseekIntervalMinutes}
              onChange={(e) => void update({ deepseekIntervalMinutes: Number(e.target.value) as DeepSeekInterval })}
            >
              {DEEPSEEK_INTERVALS.map((m) => <option key={m} value={m}>{INTERVAL_LABEL[m]}</option>)}
            </select>
          </div>
        </section>
        <section>
          <div className="line">
            <span>开机自动启动</span>
            <button className={`switch${settings.autostart ? ' on' : ''}`} role="switch" aria-checked={settings.autostart} aria-label="开机自动启动" onClick={() => void update({ autostart: !settings.autostart })}>
              <i />
            </button>
          </div>
        </section>
        <UpdateRow
          onLive={setLive}
          settings={settings}
          onUpdate={(patch) => void update(patch)}
          platform={api.platform}
          reveal={reveal}
          onRevealHandled={() => setReveal(null)}
        />
        </>}
      </div>
      <footer>
        <span className="hint">{tab === 'pricing' ? '保存后立即重算费用' : '改动立即生效'}</span>
        <span className="sr-only" aria-live="polite">{live}</span>
        <button className="btn" onClick={() => api.closeSettings()}>关闭</button>
      </footer>
    </div>
  );
}
