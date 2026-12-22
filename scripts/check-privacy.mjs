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
// 隐私审计第 14 条：令牌样式的串、「账号：值」这类写法（会话标题里出现就算问题）
// 审查第 2 轮第 7 条：和标题清洗（src/core/ingest/title.ts）用同样的格式和起点（前一个字符不是字母数字，Markdown 的 _、* 包着也认）
const TOKEN_LIKE = /(?<![A-Za-z0-9])(?:sk-(?:proj-|ant-)?[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[abprs]-[A-Za-z0-9_-]+|A[KS]IA[0-9A-Z]{16}|AIza[A-Za-z0-9_-]{30,}|eyJ[A-Za-z0-9_-]*={0,2}\.[A-Za-z0-9_-]+={0,2}\.[A-Za-z0-9_-]*)/;
// 自检：运行时拼出几种合成令牌（不写进任何文件），规则漏了哪种就直接报错，免得扫描规则和清洗规则悄悄走岔
{
  const r = (s, n) => s.repeat(n);
  const samples = {
    'sk-': 'sk-' + r('a1', 9), 'sk-proj-': 'sk-proj-' + r('b2', 9), GitHub: 'ghp_' + r('Ab3', 8), 'github_pat_': 'github_pat_' + r('c4', 11),
    'Slack 短': 'xoxb-' + r('d5', 4), AWS: 'AKIA' + r('E6', 8), Google: 'AIza' + r('f7G', 11), JWT: 'eyJ' + r('h8', 4) + '.eyJ' + r('i9', 4) + '.' + r('j0', 4),
    '下划线包着': '_sk-' + r('k1', 9) + '_', '星号包着': '**ghp_' + r('Lm2', 8) + '**',
  };
  const missed = Object.entries(samples).filter(([, v]) => !TOKEN_LIKE.test(v)).map(([k]) => k);
  if (missed.length > 0) {
    console.error(`令牌规则自检没通过：认不出 ${missed.join('、')}`);
    process.exit(1);
  }
}
// 审查第 1 轮第 6 条：和标题清洗用同一组标签，含 token、secret、email
const ACCOUNT_LABEL = /(?:账号|帐号|账户|帐户|组织(?:ID)?|用户名|用户ID|邮箱|密码|令牌|密钥|\b(?:account|org(?:anization)?|user)[\s_-]*id|\buser[\s_-]*name|\bemail|\bpass(?:word|wd)|\btoken|\bsecret|\bapi[\s_-]*key|\baccess[\s_-]*key)['"`]?\s*[:：=]\s*['"`“‘]?(?!…)[^\s…'"`”’]/i;
// 32 个以上同时含字母和数字的长串（和标题清洗的通用规则一样），会话标题里出现就算
const LONG_TOKEN = /(?<![A-Za-z0-9_\-+/=])(?=[A-Za-z0-9_\-+/=]*[A-Za-z])(?=[A-Za-z0-9_\-+/=]*[0-9])[A-Za-z0-9_\-+/=]{32,}/;
const notes = [];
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
for (const path of files(join(appDir, 'src'), ['.ts', '.tsx', '.css', '.html', '.svg', '.md', '.json'])) {
  const inCore = relative(join(appDir, 'src'), path).startsWith('core');
  scanText(path, readFileSync(path, 'utf8'), { fields: !inCore });
}
// 2) 构建出的界面
for (const path of files(join(appDir, 'out', 'renderer'), ['.js', '.css', '.html'])) {
  const text = readFileSync(path, 'utf8');
  scanText(path, text, { fields: true });
  // 审查第 1 轮第 6 条：构建出的界面代码里不该有令牌样式的串
  text.split(/\r?\n/).forEach((line, i) => {
    if (TOKEN_LIKE.test(line)) problems.push(`${relative(appDir, path)}:${i + 1} 有令牌样式的串`);
  });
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

// 2c) 隐私审计第 3、14 条：工作流留下的证据、审查和派活日志、方案里，不许有用户的提交邮箱、本机用户目录、单独出现的用户名。
//     只扫项目文件夹里的文本，不碰用户数据；发现了只报文件和行号。
{
  const projectDir = resolve(appDir, '..');
  let gitEmail = '';
  try {
    const { spawnSync } = await import('node:child_process');
    gitEmail = (spawnSync('git', ['config', 'user.email'], { cwd: appDir, encoding: 'utf8' }).stdout || '').trim();
  } catch { /* 没有 git 就只查路径和用户名 */ }
  // 审查第 1 轮第 6 条：读不到提交邮箱时明说这一项没查，不能笼统报「通过」
  if (!gitEmail) notes.push('提交邮箱这一项没查（读不到 git 的 user.email）');
  const home = homedir();
  const userName = home.split(/[\\/]/).filter(Boolean).pop() || '';
  const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const homeRe = new RegExp(`(?:Users|home)(?:\\\\+|/+)${esc(userName)}(?=$|[\\\\/'"\\s,;)\\]])`, 'i');
  const nameRe = userName ? new RegExp(`(?<![\\p{L}\\p{N}_])${esc(userName)}(?![\\p{L}\\p{N}_])`, 'iu') : null;
  for (const sub of ['evidence', 'reviews', 'dispatch', 'plan']) {
    for (const path of files(join(projectDir, sub), ['.md', '.log', '.json', '.jsonl', '.txt', '.sh', '.py', '.mjs', '.ps1', '.csv'])) {
      readFileSync(path, 'utf8').split(/\r?\n/).forEach((line, i) => {
        const where = `${relative(projectDir, path)}:${i + 1}`;
        if (gitEmail && line.includes(gitEmail)) problems.push(`${where} 有用户的提交邮箱`);
        if (TOKEN_LIKE.test(line)) problems.push(`${where} 有令牌样式的串`);
        if (userName && homeRe.test(line)) problems.push(`${where} 有本机用户目录`);
        else if (nameRe && nameRe.test(line)) problems.push(`${where} 有单独出现的用户名`);
      });
    }
  }
}

// 3) 运行数据
if (process.argv.includes('--runtime')) {
  const dataDir = process.env.TOKENDOCK_DATA_DIR || join(homedir(), '.token-dock');
  // 第二期多了价格表缓存（只该有模型名和单价）
  for (const name of ['app.log', 'app.log.1', 'settings.json', 'pricing-cache.json', 'update-check.json']) {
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
        // 隐私审计第 14 条：标题里像令牌、像「账号：值」的写法
        if (name === 'sessions' && typeof row.title === 'string' && (TOKEN_LIKE.test(row.title) || LONG_TOKEN.test(row.title) || ACCOUNT_LABEL.test(row.title))) problems.push(`tokendock.db 表 sessions 有像令牌或账号的标题（${row.tool}）`);
      }
    }
    conn.close();
    console.log(`运行数据：扫了日志、设置、价格表缓存、更新记录和数据库 ${rows} 行（${statSync(db).size} 字节）`);
  }
}

if (problems.length > 0) {
  console.error(`隐私扫描没通过（${problems.length} 处）：\n${[...new Set(problems)].join('\n')}`);
  process.exit(1);
}
for (const note of notes) console.warn(`注意：${note}`);
console.log(notes.length > 0 ? `隐私扫描通过，但有 ${notes.length} 项没查（见上）` : '隐私扫描通过：没有邮箱、没有读账号字段');
