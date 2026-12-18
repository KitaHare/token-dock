import { expect, it } from 'vitest';
import { rankModelTiers } from '../../../src/core/analytics/model-tiers';

it('同一厂商按输出价从高到低排位，不同厂商分别计数', () => {
  const tiers = rankModelTiers([
    { tool: 'claude', id: 'claude-haiku', tokens: 100, price: { output: 0.5, input: 5 } },
    { tool: 'claude', id: 'claude-opus', tokens: 20, price: { output: 20, input: 3 } },
    { tool: 'codex', id: 'gpt', tokens: 50, price: null },
    { tool: 'claude', id: 'claude-sonnet', tokens: 40, price: { output: 10, input: 4 } },
    { tool: 'claude', id: 'claude-fable', tokens: 1, price: { output: 40, input: 1 } },
  ]);
  for (const [rank, id] of ['claude-fable', 'claude-opus', 'claude-sonnet', 'claude-haiku'].entries()) {
    expect(tiers[id]).toEqual({ tool: 'claude', rank, count: 4, priced: true, pos: rank / 3, steps: 3 });
  }
  expect(tiers.gpt).toEqual({ tool: 'codex', rank: 0, count: 1, priced: false, pos: 0, steps: 0 });
  expect(rankModelTiers([])).toEqual({});
});

it('同输出价再比输入价，两者都相同按历史用量、模型名排，只有同价才走 0.35 步', () => {
  const tool = 'codex';
  const price = { output: 40, input: 5 };
  const tiers = rankModelTiers([
    { tool, id: 'gpt-b', tokens: 30, price },
    { tool, id: 'gpt-low', tokens: 500, price: { output: 40, input: 1 } },
    { tool, id: 'gpt-a', tokens: 30, price },
    { tool, id: 'gpt-x', tokens: 50, price },
    { tool, id: 'gpt-z', tokens: 600, price: null },
  ]);
  const ids = ['gpt-x', 'gpt-a', 'gpt-b', 'gpt-low', 'gpt-z'];
  const distances = [0, 0.35, 0.7, 1.7, 2.7];
  for (const [rank, id] of ids.entries()) {
    expect(tiers[id]).toMatchObject({ tool, rank, count: 5, priced: rank < 4 });
    expect(tiers[id]!.steps).toBeCloseTo(2.7, 12);
    expect(tiers[id]!.pos).toBeCloseTo(distances[rank]! / 2.7, 12);
  }
});

it('零价也算有单价；没单价的排最后，按用量和名字排，彼此同价位', () => {
  const tool = 'other';
  const tiers = rankModelTiers([
    { tool, id: 'beta', tokens: 8, price: null },
    { tool, id: 'gamma', tokens: 10, price: null },
    { tool, id: 'alpha', tokens: 8, price: null },
    { tool, id: 'free', tokens: 1, price: { output: 0, input: 0 } },
  ]);
  expect(tiers.free).toMatchObject({ rank: 0, priced: true, pos: 0 });
  expect(tiers.gamma).toMatchObject({ rank: 1, priced: false });
  expect(tiers.alpha).toMatchObject({ rank: 2, priced: false });
  expect(tiers.beta).toMatchObject({ rank: 3, priced: false, pos: 1 });
  expect(tiers.gamma!.steps).toBeCloseTo(1.7, 12);
  expect(tiers.gamma!.pos).toBeCloseTo(1 / 1.7, 12);
  expect(tiers.alpha!.pos).toBeCloseTo(1.35 / 1.7, 12);
});
