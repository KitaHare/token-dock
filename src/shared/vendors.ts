// 模型厂商的唯一名单：归类、单价前缀、名称、配色都从这里取，加一家只改这里（独立核对脚本 scripts/verify-dashboard.py 另写一份）。
// 顺序就是用量相同时的显示顺序。

export interface Vendor {
  id: string;
  name: string;
  /** 模型名（去掉前面的提供方、转成小写）是不是这一家的。 */
  model: RegExp;
  /** 模型名认不出时，看前面的提供方（整段相同才算，openai-compatible 这类中转名不算 OpenAI）。 */
  providers: readonly string[];
  /** 价格表里官方价条目的前缀。 */
  pricePrefix: string;
  color: string;
  /** color 的 OKLCH（明度、彩度、色相）。 */
  oklch: readonly [number, number, number];
  /** 按模型上色时，越浅色相往旁边偏多少。 */
  hueDrift: number;
}

export const VENDORS = [
  {
    id: 'claude', name: 'Claude', model: /claude/, providers: ['anthropic'], pricePrefix: 'anthropic/',
    color: '#d97757', oklch: [0.672, 0.131, 38.8], hueDrift: 28,
  },
  {
    id: 'codex', name: 'GPT', model: /(?:^|[_.-])(?:gpt|chatgpt|codex)|^o\d/, providers: ['openai'], pricePrefix: 'openai/',
    color: '#10a37f', oklch: [0.637, 0.124, 169.5], hueDrift: -30,
  },
  {
    id: 'gemini', name: 'Gemini', model: /gemini|gemma|^(?:nano-banana|genie|learnlm|lyria|deep-research)/, providers: ['google', 'gemini'], pricePrefix: 'gemini/',
    color: '#9b72f2', oklch: [0.651, 0.185, 295.6], hueDrift: 16,
  },
  {
    id: 'deepseek', name: 'DeepSeek', model: /deepseek/, providers: ['deepseek'], pricePrefix: 'deepseek/',
    color: '#4d6bfe', oklch: [0.592, 0.22, 269.6], hueDrift: -32,
  },
  {
    id: 'glm', name: '智谱 GLM', model: /(?:^|[_.-])(?:glm|chatglm)/, providers: ['zai', 'z-ai', 'zai-org', 'zhipu', 'zhipuai', 'bigmodel'], pricePrefix: 'zai/',
    color: '#0cb6c9', oklch: [0.712, 0.121, 207.5], hueDrift: -20,
  },
  {
    id: 'kimi', name: 'Kimi', model: /kimi|moonshot/, providers: ['moonshot', 'moonshotai'], pricePrefix: 'moonshot/',
    color: '#c9ccd1', oklch: [0.844, 0.008, 260.7], hueDrift: 0,
  },
  {
    id: 'qwen', name: '通义千问', model: /qwen|qwq|qvq/, providers: ['qwen', 'dashscope', 'alibaba'], pricePrefix: 'dashscope/',
    color: '#2446c8', oklch: [0.461, 0.205, 266.4], hueDrift: 14,
  },
  {
    id: 'minimax', name: 'MiniMax', model: /minimax/, providers: ['minimax', 'minimaxai'], pricePrefix: 'minimax/',
    color: '#e64f9c', oklch: [0.655, 0.2, 352.6], hueDrift: -16,
  },
  {
    id: 'hunyuan', name: '腾讯混元', model: /hunyuan|^hy\d/, providers: ['tencent', 'hunyuan'], pricePrefix: 'tencent/',
    color: '#2f9bf0', oklch: [0.67, 0.158, 247.3], hueDrift: -20,
  },
  {
    id: 'doubao', name: '豆包', model: /doubao|^seed-/, providers: ['volcengine', 'bytedance', 'bytedance-seed'], pricePrefix: 'volcengine/',
    color: '#6fa522', oklch: [0.66, 0.165, 130.2], hueDrift: -18,
  },
  {
    id: 'mimo', name: '小米 MiMo', model: /(?:^|[_.-])mimo/, providers: ['xiaomi', 'xiaomi_mimo', 'xiaomimimo'], pricePrefix: 'xiaomi_mimo/',
    color: '#ff901a', oklch: [0.758, 0.174, 58.8], hueDrift: 14,
  },
  {
    id: 'grok', name: 'Grok', model: /grok/, providers: ['xai', 'x-ai'], pricePrefix: 'xai/',
    color: '#607185', oklch: [0.542, 0.037, 250.7], hueDrift: -16,
  },
  {
    id: 'meta', name: 'Meta', model: /llama|^muse-/, providers: ['meta', 'meta-llama', 'meta_llama', 'meta-models'], pricePrefix: 'meta/',
    color: '#1f6cbd', oklch: [0.53, 0.146, 253.2], hueDrift: -20,
  },
  {
    id: 'mistral', name: 'Mistral', model: /mistral|mixtral|codestral|devstral|magistral|ministral|pixtral/, providers: ['mistral', 'mistralai'], pricePrefix: 'mistral/',
    color: '#c09c04', oklch: [0.705, 0.144, 92.1], hueDrift: 14,
  },
] as const satisfies readonly Vendor[];

export type VendorId = (typeof VENDORS)[number]['id'];

const OTHER = { name: '其他', color: '#8a8f98', oklch: [0.649, 0.015, 262.4], hueDrift: 0 } as const;
type VendorStyle = Pick<Vendor, 'name' | 'color' | 'oklch' | 'hueDrift'>;

/** 名称和配色；认不出的（other）用灰色。 */
export const VENDOR_STYLES = Object.fromEntries([
  ...VENDORS.map(({ id, name, color, oklch, hueDrift }) => [id, { name, color, oklch, hueDrift }]),
  ['other', OTHER],
]) as Record<VendorId | 'other', VendorStyle>;

/** 去掉前面的提供方、转成小写：openrouter/moonshotai/Kimi-K3 → kimi-k3。 */
export function bareModelName(model: string): string {
  return model.slice(model.lastIndexOf('/') + 1).toLowerCase();
}

/** 按模型名找厂商；名字里带两家的（如 deepseek-r1-distill-llama）算做出这个模型的 DeepSeek。认不出是 null。 */
export function findVendor(model: string): (typeof VENDORS)[number] | null {
  const name = bareModelName(model);
  if (name.includes('deepseek')) return VENDORS.find(({ id }) => id === 'deepseek')!;
  const byName = VENDORS.find((vendor) => vendor.model.test(name));
  if (byName) return byName;
  const providers = model.toLowerCase().split('/').slice(0, -1);
  return VENDORS.find((vendor) => providers.some((p) => (vendor.providers as readonly string[]).includes(p))) ?? null;
}
