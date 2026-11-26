// 分段单选（radiogroup）：只有选中的那个能 Tab 到，左右方向键切换（设计稿 7 审稿第 7 条）。
import { useRef } from 'react';

export function Seg<T extends string>({ label, value, options, onChange }: { label: string; value: T; options: Array<[T, string]>; onChange: (v: T) => void }) {
  const ref = useRef<HTMLDivElement | null>(null);
  function onKey(e: React.KeyboardEvent) {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    e.preventDefault();
    const i = options.findIndex(([v]) => v === value);
    const next = options[(i + (e.key === 'ArrowRight' ? 1 : -1) + options.length) % options.length]![0];
    onChange(next);
    requestAnimationFrame(() => ref.current?.querySelector<HTMLElement>(`[data-v="${next}"]`)?.focus());
  }
  return (
    <div className="seg small" role="radiogroup" aria-label={label} ref={ref} onKeyDown={onKey}>
      {options.map(([v, text]) => (
        <button key={v} role="radio" data-v={v} aria-checked={value === v} tabIndex={value === v ? 0 : -1} className={value === v ? 'on' : ''} onClick={() => onChange(v)}>
          {text}
        </button>
      ))}
    </div>
  );
}
