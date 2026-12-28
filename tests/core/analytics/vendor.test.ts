import { describe, expect, it } from 'vitest';
import { usageToolId, vendorOfModel } from '../../../src/core/analytics/vendor';
import { VENDORS } from '../../../src/shared/vendors';

describe('按模型名归厂商', () => {
  it.each([
    ['claude', ['claude-opus-5-5', 'anthropic/claude-x', 'us.anthropic.claude-sonnet-5-v1:0']],
    ['codex', ['gpt-5.5', 'openai/o4-mini', 'o3', 'gpt-5.3-codex', 'openai.gpt-oss-120b', 'codex-auto-review', 'gpt-reserve']],
    ['gemini', [
      'gemini-3.1-pro-preview', 'google/gemma-3', 'nano-banana-pro-preview', 'relay/Nano-Banana-Latest',
      'openai/google/genie-4', 'deepseek/google/genie-4', 'learnlm-1.5-pro-experimental', 'lyria-4', 'deep-research-pro-preview-12-2025',
    ]],
    ['deepseek', ['deepseek/deepseek-v4-flash', 'deepseek-v4-pro', 'deepseek-r1-distill-llama-70b']],
    ['glm', ['glm-5.4', 'z-ai/glm-5.3-flash', 'zai-org/GLM-5']],
    ['kimi', ['kimi-k3.1-pro', 'moonshotai/Kimi-K3', 'moonshot-v1-128k']],
    ['qwen', ['qwen4-max', 'qwen/qwen3-coder', 'qwq-plus']],
    ['minimax', ['minimax/minimax-m4', 'MiniMax-M3']],
    ['hunyuan', ['hy4.1-flash', 'tencent/Hy4', 'hunyuan-turbo']],
    ['doubao', ['doubao-seed-2-1-pro-260915', 'bytedance/seed-oss-36b']],
    ['mimo', ['mimo-v2.6-pro', 'xiaomi/mimo-v2.6-flash']],
    ['grok', ['grok-4.7', 'x-ai/grok-code-fast-1']],
    ['meta', ['llama-4-maverick', 'meta/muse-ember-1.1']],
    ['mistral', ['mistral-medium-3.5', 'devstral-2512', 'codestral-latest']],
    ['other', ['zed-unknown', 'hyperion-1', 'unknown', 'pseudo1']],
  ])('%s', (vendor, models) => {
    expect(models.map((model) => [model, vendorOfModel(model)])).toEqual(models.map((model) => [model, vendor]));
  });

  it('只看模型本身，不被中转的名字带偏；模型名认不出时才看提供方', () => {
    expect(vendorOfModel('openai-compatible/qwen3-max')).toBe('qwen');
    expect(vendorOfModel('openrouter/moonshotai/kimi-k3')).toBe('kimi');
    expect(vendorOfModel('ollama/some-model')).toBe('other');
    expect(vendorOfModel('openai-compatible/some-model')).toBe('other');
    expect(vendorOfModel('anthropic/some-model')).toBe('claude');
    expect(vendorOfModel('deepseek/google/some-model')).toBe('gemini');
    expect(vendorOfModel('google/gemini-deepseek')).toBe('deepseek');
  });

  it('同一个模型不管从哪个客户端来都归同一家；认不出的名字才按客户端', () => {
    for (const tool of ['claude', 'codex', 'antigravity', 'zed', 'dsh'] as const) {
      expect(usageToolId(tool, 'claude-opus-5-5')).toBe('claude');
      expect(usageToolId(tool, 'glm-5')).toBe('glm');
    }
    expect(['claude', 'codex', 'antigravity', 'zed', 'dsh'].map((tool) => usageToolId(tool as never, 'internal-name')))
      .toEqual(['other', 'codex', 'gemini', 'other', 'other']);
  });

  it('每家的编号、名称、颜色不重复', () => {
    for (const key of ['id', 'name', 'color', 'pricePrefix'] as const) {
      expect(new Set(VENDORS.map((vendor) => vendor[key])).size).toBe(VENDORS.length);
    }
  });
});
