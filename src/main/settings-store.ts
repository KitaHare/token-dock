// 设置读写：~/.token-dock/settings.json。改动先在内存里生效，写盘防抖 200ms；关窗、退出时 flush() 强制写。
// 写临时文件再改名，防止写一半断电把文件写坏（第 01 轮 PLAN.md 2.2）。不 import electron，方便测试。
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { Settings } from '../shared/contracts';
import { applySettingsPatch, sanitizeSettings } from '../shared/settings';

export const WRITE_DEBOUNCE_MS = 200;

export class SettingsStore {
  private current: Settings;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private dirty = false;

  constructor(private readonly file: string, private readonly onError: (what: string) => void = () => {}) {
    this.current = this.load();
  }

  private load(): Settings {
    let raw: unknown = {};
    try {
      raw = JSON.parse(readFileSync(this.file, 'utf8'));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') this.onError('设置文件读不了，用默认设置');
    }
    return sanitizeSettings(raw);
  }

  get(): Settings {
    return this.current;
  }

  update(patch: Partial<Settings>): Settings {
    this.current = applySettingsPatch(this.current, patch);
    this.dirty = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => this.flush(), WRITE_DEBOUNCE_MS);
    return this.current;
  }

  flush(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (!this.dirty) return;
    try {
      mkdirSync(dirname(this.file), { recursive: true });
      const tmp = `${this.file}.tmp`;
      writeFileSync(tmp, `${JSON.stringify(this.current, null, 2)}\n`, 'utf8');
      renameSync(tmp, this.file);
      this.dirty = false;
    } catch {
      this.onError('设置没能写盘，下次改动时重试');
    }
  }
}
