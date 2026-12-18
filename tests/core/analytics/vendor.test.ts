import { expect, it } from 'vitest';
import { usageToolId, vendorOfModel } from '../../../src/core/analytics/vendor';

it('Claude Code 按模型名归厂商，认不出的算其他', () => {
  expect(usageToolId('claude', 'deepseek-v4-flash')).toBe('deepseek');
  expect(usageToolId('claude', 'claude-opus-5-5')).toBe('claude');
  expect(usageToolId('claude', 'gpt-5.5')).toBe('codex');
  expect(usageToolId('claude', 'gemini-3.1-pro-preview')).toBe('gemini');
  expect(usageToolId('claude', 'glm-5')).toBe('other');
});

it('Codex、Antigravity 按工具本身归厂商，不看模型名', () => {
  expect(usageToolId('codex', 'claude-opus-5-5')).toBe('codex');
  expect(usageToolId('antigravity', 'gpt-oss')).toBe('gemini');
});

it('Zed 的模型按名字归厂商', () => {
  expect([
    'deepseek/deepseek-v4-flash', 'deepseek-v4-pro', 'claude-sonnet-4-6', 'anthropic/claude-x', 'gpt-5.5', 'gpt-6-luna',
    'openai/o4-mini', 'o3', 'gpt-5.3-codex', 'gemini-3.1-pro-preview', 'google/gemma-3', 'qwen/qwen3-coder', 'zed-unknown',
  ].map(vendorOfModel)).toEqual([
    'deepseek', 'deepseek', 'claude', 'claude', 'codex', 'codex',
    'codex', 'codex', 'codex', 'gemini', 'gemini', 'other', 'other',
  ]);
  expect(usageToolId('zed', 'deepseek/deepseek-v4-flash')).toBe('deepseek');
});
