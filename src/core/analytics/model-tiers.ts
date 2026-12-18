import type { ModelTier, UsageToolId } from '../../shared/contracts';

interface TierModel {
  id: string;
  tool: UsageToolId;
  tokens: number;
  price: { output: number; input: number } | null;
}

function comparePrice(a: TierModel['price'], b: TierModel['price']): number {
  if (a === null) return b === null ? 0 : 1;
  if (b === null) return -1;
  return b.output - a.output || b.input - a.input;
}

/** 各厂商各自排位。同价时按历史用量、模型名排，色阶间距缩到 0.35 步。 */
export function rankModelTiers(models: readonly TierModel[]): Record<string, ModelTier> {
  const families = new Map<UsageToolId, TierModel[]>();
  for (const model of models) {
    const family = families.get(model.tool) ?? [];
    family.push(model);
    families.set(model.tool, family);
  }

  const tiers: Record<string, ModelTier> = Object.create(null);
  for (const [tool, family] of families) {
    // 模型名按字典序比较，让不同系统和独立核对脚本在同价同用量时也能得到相同的排位。
    family.sort((a, b) => comparePrice(a.price, b.price) || b.tokens - a.tokens ||
      (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    let steps = 0;
    const positions = family.map(({ price }, rank) => {
      if (rank > 0) steps += comparePrice(family[rank - 1]!.price, price) === 0 ? 0.35 : 1;
      return steps;
    });
    family.forEach(({ id, price }, rank) => {
      tiers[id] = {
        tool, rank, count: family.length, priced: price !== null,
        pos: steps === 0 ? 0 : positions[rank]! / steps, steps,
      };
    });
  }
  return tiers;
}
