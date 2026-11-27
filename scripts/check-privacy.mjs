// 隐私扫描（C-001：界面上任何地方都没有账号、邮箱）。npm run check 里在构建之后跑。
// - 代码：src/ 和构建出的界面 out/renderer/ 里不许出现邮箱样式的文字、不许读账号字段。
// - 加 --runtime：再扫运行数据目录（~/.token-dock 或 TOKENDOCK_DATA_DIR）里的日志、设置和数据库。
// 发现问题只打印文件和行号，不打印匹配到的内容本身。
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, relative, resolve } from 'node:path';

const appDir = resolve(import.meta.dirname, '..');
// 任何字母表的邮箱都算（审查第 1 轮第 7 条）；顶级域名只认字母，版本号（react@19.3.1）不会误报
const EMAIL = /[\p{L}\p{N}._%+-]+@[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)*\.\p{L}{2,}/u;
// 这些字段名是各家日志里的账号信息，界面和主进程代码都不该去读（数据核心的导入器里按规矩丢弃，不算）
const ACCOUNT_FIELDS = /\b(?:accountUuid|organizationUuid|emailAddress|session-owner|account_id|user_email)\b/;
// 账号 id 的形状（UUID）。会话 id 也是这个形状，所以只在日志和重置卡表里查（第 05 轮 PLAN.md 2.2；审查第 1 轮第 17 条）
const ACCOUNT_ID = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i;
const problems = [];

function* files(dir, exts) {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) yield* files(path, exts);
    else if (exts.some((e) => entry.name.endsWith(e))) yield path;
  }
}

function scanText(path, text, { fields, ids = false }) {
  text.split(/\r?\n/).forEach((line, i) => {
    if (EMAIL.test(line)) problems.push(`${relative(appDir, path)}:${i + 1} 有邮箱样式的文字`);
    if (fields && ACCOUNT_FIELDS.test(line)) problems.push(`${relative(appDir, path)}:${i + 1} 读了账号字段`);
    if (ids && ACCOUNT_ID.test(line)) problems.push(`${relative(appDir, path)}:${i + 1} 有账号 id 形状的文字`);
  });
}

// 1) 界面和主进程代码；数据核心 src/core/ 只查邮箱（导入器需要认出账号字段才能丢掉它）
for (const path of files(join(appDir, 'src'), ['.ts', '.tsx', '.css', '.html', '.svg', '.md'])) {
  const inCore = relative(join(appDir, 'src'), path).startsWith('core');
  scanText(path, readFileSync(path, 'utf8'), { fields: !inCore });
}
// 2) 构建出的界面
for (const path of files(join(appDir, 'out', 'renderer'), ['.js', '.css', '.html'])) {
  scanText(path, readFileSync(path, 'utf8'), { fields: true });
}

// 2b) 第 06 轮 C-010：Antigravity 的摘要库里也存着对话内容（预览、摘要、全文搜索表）。
//     整个 src/ 不许提这几张表、这几列；会打开摘要库的那个模块连「preview」和「SELECT *」也不许出现
const SUMMARY_CONTENT = /raw_summary|conversations_fts|user_body|agent_body/i;
const SUMMARY_MODULE = join(appDir, 'src', 'core', 'ingest', 'antigravity-summaries.ts');
for (const path of files(join(appDir, 'src'), ['.ts', '.tsx'])) {
  const inModule = resolve(path) === resolve(SUMMARY_MODULE);
  readFileSync(path, 'utf8').split(/\r?\n/).forEach((line, i) => {
    if (SUMMARY_CONTENT.test(line) || (inModule && /preview|SELECT\s+\*/i.test(line))) {
      problems.push(`${relative(appDir, path)}:${i + 1} 提到了 Antigravity 摘要库里不许读的内容（C-010）`);
    }
  });
}

// 3) 运行数据
if (process.argv.includes('--runtime')) {
  const dataDir = process.env.TOKENDOCK_DATA_DIR || join(homedir(), '.token-dock');
  // 第二期多了价格表缓存（只该有模型名和单价）
  for (const name of ['app.log', 'app.log.1', 'settings.json', 'pricing-cache.json']) {
    const path = join(dataDir, name);
    if (existsSync(path)) scanText(path, readFileSync(path, 'utf8'), { fields: true, ids: name.startsWith('app.log') });
  }
  const db = join(dataDir, 'tokendock.db');
  if (existsSync(db)) {
    const { DatabaseSync } = await import('node:sqlite');
    const conn = new DatabaseSync(db, { readOnly: true });
    let rows = 0;
    for (const { name } of conn.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()) {
      const cols = conn.prepare(`PRAGMA table_info("${name}")`).all().map((c) => c.name);
      for (const row of conn.prepare(`SELECT * FROM "${name}"`).iterate()) {
        rows++;
        for (const c of cols) {
          const v = row[c];
          if (typeof v === 'string' && (EMAIL.test(v) || ACCOUNT_FIELDS.test(v))) problems.push(`tokendock.db 表 ${name} 列 ${c} 有邮箱或账号字段`);
          if (name === 'reset_credits' && typeof v === 'string' && ACCOUNT_ID.test(v)) problems.push(`tokendock.db 表 reset_credits 列 ${c} 有账号 id 形状的文字`);
        }
        // 第 06 轮：会话标题只能是清洗过的标题（最多 48 个字），不能是一段对话内容
        if (name === 'sessions' && typeof row.title === 'string' && Array.from(row.title).length > 48) problems.push(`tokendock.db 表 sessions 有超过 48 个字的标题（${row.tool}）`);
      }
    }
    conn.close();
    console.log(`运行数据：扫了日志、设置、价格表缓存和数据库 ${rows} 行（${statSync(db).size} 字节）`);
  }
}

if (problems.length > 0) {
  console.error(`隐私扫描没通过（${problems.length} 处）：\n${[...new Set(problems)].join('\n')}`);
  process.exit(1);
}
console.log('隐私扫描通过：没有邮箱、没有读账号字段');
