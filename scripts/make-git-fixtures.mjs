#!/usr/bin/env node
/**
 * 生成 Git 验收夹具（多仓库工作区）。
 *
 * 为什么夹具放在 `/tmp` 而不是仓库里：多仓库场景要求"工作区根目录下有几个
 * 各自独立的仓库"，而本仓库自己就是一个仓库 —— 把夹具塞进来只会让它变成
 * 一个更乱的仓库。所以夹具是一个**独立的工作区根**，用界面上的
 * 「添加工作区」加进来（目录选择流程可以直接输入路径）。
 *
 * 生成的结构：
 *
 * ```
 * /tmp/dsh-scm-multi/
 * ├── alpha/            ← 有远程（origin → remote.git）、有上游、有改动
 * │   ├── 已提交的文件、已暂存的改动、未暂存的改动、未跟踪文件
 * │   ├── 一条**合并提交** + 一次**重命名**（提交图展开时的两种硬骨头）
 * │   ├── 一张**图片**（docs/logo.png，提交里一张 + 工作区又改了一次：
 * │   │   点它必须走平台的文件预览，而不是"二进制文件没有差异"）
 * │   └── 一个额外的分支 + 一个 tag + 一条 stash
 * ├── beta/             ← 纯本地仓库，故意处于"合并冲突"状态
 * └── remote.git        ← alpha 的裸远程（用来验证 fetch/pull/push/publish）
 * ```
 *
 * ★ 还会生成第二个夹具 `/tmp/dsh-scm-nested`（用户反馈"一个项目里会有多个 git
 * 项目"，参考 `~/codes/dzprint` 的形状）：**工作区根自己是一个仓库**，里面挂着
 * 几个各自独立的代码仓库 ——
 *
 * ```
 * /tmp/dsh-scm-nested/
 * ├── .git/             ← 根仓库（只放文档，.gitignore 里忽略 server/）
 * ├── docs/plan.md
 * ├── web/              ← 嵌套仓库（根仓库里显示成未跟踪目录 `web/`）
 * │   └── vendor/lib/   ← 深度 3 的仓库：默认深度 1 扫不到，深度 ≥3 / -1 才出现
 * ├── server/           ← 嵌套仓库（被根仓库 .gitignore 忽略，只有面板能看见它）
 * └── not-a-repo/       ← 普通目录，扫描器不能误判
 * ```
 *
 * 用法：`node scripts/make-git-fixtures.mjs [多仓库目录] [嵌套目录]`
 */
import { execFileSync } from 'node:child_process'
import { mkdirSync, rmSync, writeFileSync, appendFileSync } from 'node:fs'
import { join } from 'node:path'

const ROOT = process.argv[2] ?? '/tmp/dsh-scm-multi'
const NESTED = process.argv[3] ?? '/tmp/dsh-scm-nested'

/** 跑一条 git 命令（夹具里必须确定性，所以关掉一切交互）。 */
function git(cwd, args, options = {}) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: '0',
      GIT_AUTHOR_NAME: '夹具',
      GIT_AUTHOR_EMAIL: 'fixture@example.com',
      GIT_COMMITTER_NAME: '夹具',
      GIT_COMMITTER_EMAIL: 'fixture@example.com',
      GIT_CONFIG_GLOBAL: join(ROOT, '.gitconfig-fixture'),
      GIT_CONFIG_SYSTEM: '/dev/null',
      ...(options.env ?? {}),
    },
  })
}

/** 写文件（自动建父目录）。 */
/**
 * 写一个夹具文件（自动建父目录）。
 * @param path - 绝对路径。
 * @param content - 文本或二进制（图片那条路要写 Buffer）。
 */
function write(path, content) {
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, content)
}

console.log(`夹具根目录：${ROOT}`)
rmSync(ROOT, { recursive: true, force: true })
mkdirSync(ROOT, { recursive: true })

// 夹具用独立 git 配置：不读用户全局配置，避免污染 / 被污染。
write(join(ROOT, '.gitconfig-fixture'), '[user]\n\tname = 夹具\n\temail = fixture@example.com\n[init]\n\tdefaultBranch = main\n')

// ── alpha：有远程、有上游、各种改动 ──────────────────────────────────────
const alpha = join(ROOT, 'alpha')
mkdirSync(alpha)
git(alpha, ['init', '-b', 'main'])
// 身份写在**仓库级**（不是全局）：既让提交能跑通，又不动用户的 ~/.gitconfig。
// gamma 故意不配 —— 那是"git 还不知道你是谁"那条失败路径的现场。
git(alpha, ['config', 'user.name', '夹具'])
git(alpha, ['config', 'user.email', 'fixture@example.com'])
write(join(alpha, 'README.md'), '# alpha\n\n夹具仓库：验证暂存 / 提交 / 推送。\n')
write(join(alpha, 'src/app.ts'), 'export const answer = 41\n')
git(alpha, ['add', '.'])
git(alpha, ['commit', '-m', 'chore: 初始提交'])

// 裸远程 + 上游：让 fetch/pull/push/publish/sync 都有真实去处。
const remote = join(ROOT, 'remote.git')
git(ROOT, ['init', '--bare', '-b', 'main', remote])
git(alpha, ['remote', 'add', 'origin', remote])
git(alpha, ['push', '-u', 'origin', 'main'])

// 一个额外分支（含一个只存在于该分支的提交）。
git(alpha, ['checkout', '-b', 'feature/login'])
write(join(alpha, 'src/login.ts'), 'export const login = () => "ok"\n')
git(alpha, ['add', '.'])
git(alpha, ['commit', '-m', 'feat: 登录骨架'])
git(alpha, ['checkout', 'main'])

// main 上再走一个**改了同一个文件**的提交：这样"在 feature/login 上摘取 main 的
// 这个提交"是**真内容冲突**（cherry-pick 的冲突现场），而不是"空提交停住"。
write(join(alpha, 'src/login.ts'), 'export const login = () => "main 版本"\n')
git(alpha, ['add', 'src/login.ts'])
git(alpha, ['commit', '-m', 'fix: main 上改了登录返回值'])
git(alpha, ['push', 'origin', 'main'])

// ★ 一条真正的**合并提交**。
//
// 提交图展开一条提交时要能列出"这条提交改了哪些文件"，而合并提交是最容易做错的
// 那种（`git diff-tree` 对合并提交默认什么都不输出，`-m` 又会把两个父提交各来一遍）。
//
// ⚠️ 不能用 `feature/login` 来合：它和 main 在 `src/login.ts` 上**故意冲突**
// （那是 cherry-pick 冲突现场），合并不进去。所以另起一条互不相干的分支。
git(alpha, ['checkout', '-b', 'feature/docs'])
write(join(alpha, 'docs/guide.md'), '# 指南\n\n合并提交里带进来的文件。\n')
git(alpha, ['add', 'docs/guide.md'])
git(alpha, ['commit', '-m', 'docs: 补一份指南'])
git(alpha, ['checkout', 'main'])
git(alpha, ['merge', '--no-ff', 'feature/docs', '-m', 'merge: 合并 feature/docs'])

// ★ 一次**重命名**：提交图里要显示成 `R old → new`，而不是"删一个 + 加一个"。
// （先造一个已跟踪的文件再改它的路径，这样重命名检测才有东西可认。）
write(join(alpha, 'docs/legacy.md'), '# 旧文档\n')
git(alpha, ['add', 'docs/legacy.md'])
git(alpha, ['commit', '-m', 'docs: 加一份旧文档'])
mkdirSync(join(alpha, 'docs/archive'), { recursive: true })
git(alpha, ['mv', 'docs/legacy.md', 'docs/archive/legacy.md'])
git(alpha, ['commit', '-m', 'docs: 把旧文档归档（重命名）'])

// ★ 一张**图片**：git 对二进制文件只能说"没有可显示的差异"，面板点它应该
// 交给**平台自己的文件预览**（用户点名的复用点）。先在提交里放一张，
// 再在工作区改一次 —— 这样它同时出现在"改动文件列表"和提交图里。
const png = Buffer.from(
  /*
   * 160x96 的图（蓝底 + 橙色斜条纹 + 白边）—— 手写一个合法 PNG，不引任何依赖。
   * ⚠️ 原来这里是 4x4 的红点：验"走不走平台预览"够用，但**截图里什么都看不见**
   *    （预览器按原始尺寸渲染，4px 就是一个点），文档里没法看。
   */
  'iVBORw0KGgoAAAANSUhEUgAAAKAAAABgCAIAAAAVRe7OAAABg0lEQVR42u3asRXCMBAEUbdECTRFV7RFC4QmB9nSOWLv/XtKNcFsOtvuWt9GgYFdi4Hvj9fXez9v0/f7C+cfOPOB2YzmTAZmM51zNjCbDTiHA7PZgzMemM02nMHAbHbiXBmYzSBOeWA2szi1gdmM4xQGZjORszowm6GcpYHZzOXMB2YzmjMZmM10ztnAbDbgHA7MZg/OeGA223CWig42czlXBmYziFMemM0sTm1gNuM4hYHZTOSsDsxmKEcXrYtmUxfNpi4aRxeNo4vG0UXj6KJ10WzqotnURePoonF00Ti6aBxdtC5aF62LZlMXbRVdNI4uGkcXjaOLxtFF66LZ1EWzqYvG0UXj6KJxdNE4umhdtC5aF82mLtoqumgcXTSOLhpHF62L1kXrotnURbOpi8bRRePoonF00Ti6aF00m7poNnXROLpoHF00ji4aRxeti9ZF66LZ1EVbRReNo4vG0UXj6KJ10bpoXTSbumg2ddE4umgcXTSOLhpnMrBreQY2sEu+D6Tl0iN4JpokAAAAAElFTkSuQmCC',
  'base64',
)
write(join(alpha, 'docs/logo.png'), png)
git(alpha, ['add', 'docs/logo.png'])
git(alpha, ['commit', '-m', 'chore: 加一张图片'])

// 一个 tag。
git(alpha, ['tag', '-a', 'v0.1.0', '-m', '第一个版本'])

// 一条 stash（暂存后存起来，工作区干净）。
appendFileSync(join(alpha, 'README.md'), '\n这一行会被 stash。\n')
git(alpha, ['stash', 'push', '-m', '夹具 stash'])

// 三种改动同时存在：已暂存 / 未暂存 / 未跟踪。
appendFileSync(join(alpha, 'src/app.ts'), 'export const answer2 = 42\n')
git(alpha, ['add', 'src/app.ts'])
appendFileSync(join(alpha, 'src/app.ts'), 'export const answer3 = 43\n')
appendFileSync(join(alpha, 'README.md'), '\n未暂存的改动。\n')
write(join(alpha, 'notes/todo.md'), '- 未跟踪文件\n')
write(join(alpha, 'bin/tool.sh'), '#!/bin/sh\necho hi\n')
// 图片也改一下（未暂存）：git 只会说"二进制文件"，面板点它走平台预览
appendFileSync(join(alpha, 'docs/logo.png'), Buffer.from([0, 0, 0, 0]))

// ── beta：合并冲突现场 ──────────────────────────────────────────────────
const beta = join(ROOT, 'beta')
mkdirSync(beta)
git(beta, ['init', '-b', 'main'])
git(beta, ['config', 'user.name', '夹具'])
git(beta, ['config', 'user.email', 'fixture@example.com'])
write(join(beta, 'conflict.txt'), 'base\n')
git(beta, ['add', '.'])
git(beta, ['commit', '-m', 'chore: 初始提交'])
git(beta, ['checkout', '-b', 'topic'])
write(join(beta, 'conflict.txt'), 'topic 侧\n')
git(beta, ['commit', '-am', 'feat: topic 改动'])
git(beta, ['checkout', 'main'])
write(join(beta, 'conflict.txt'), 'main 侧\n')
git(beta, ['commit', '-am', 'feat: main 改动'])
try {
  git(beta, ['merge', 'topic'])
} catch {
  // 冲突是**故意**的：merge 会以非 0 退出。
}
write(join(beta, 'another.txt'), 'beta 的未跟踪文件\n')

// ── gamma：干净仓库 + **没有配身份**（验证 identity-missing 的提示与一键修复） ──
const gamma = join(ROOT, 'gamma')
mkdirSync(gamma)
git(gamma, ['init', '-b', 'main'])
write(join(gamma, 'index.md'), '# gamma\n')
git(gamma, ['add', '.'])
git(gamma, ['commit', '-m', 'chore: 初始提交'])

// ── 一个不是仓库的普通目录（验证扫描器不误判） ──────────────────────────
mkdirSync(join(ROOT, 'not-a-repo'))
write(join(ROOT, 'not-a-repo/file.txt'), '这里没有 .git\n')

console.log('\n各仓库状态：')
for (const name of ['alpha', 'beta', 'gamma']) {
  const dir = join(ROOT, name)
  const status = git(dir, ['status', '--porcelain=v1', '--branch']).trim()
  console.log(`\n[${name}]\n${status}`)
}
console.log('\n完成。用界面「添加工作区」把', ROOT, '加进来即可。')

// ══════════════════════════════════════════════════════════════════════
// 嵌套夹具：工作区根自己是仓库，里面还挂着独立的仓库（dzprint 的形状）。
// ══════════════════════════════════════════════════════════════════════
console.log(`\n嵌套夹具根目录：${NESTED}`)
rmSync(NESTED, { recursive: true, force: true })
mkdirSync(NESTED, { recursive: true })
write(join(NESTED, '.gitconfig-fixture'), '[user]\n\tname = 夹具\n\temail = fixture@example.com\n[init]\n\tdefaultBranch = main\n')

/** 在某个目录里 init 一个仓库并做一次初始提交。 */
function initRepo(dir, file, content, message) {
  mkdirSync(dir, { recursive: true })
  git(dir, ['init', '-b', 'main'])
  git(dir, ['config', 'user.name', '夹具'])
  git(dir, ['config', 'user.email', 'fixture@example.com'])
  write(join(dir, file), content)
  git(dir, ['add', '.'])
  git(dir, ['commit', '-m', message])
}

// 根仓库：只放文档（和 dzprint 的根仓库一样，它不管代码）。
initRepo(NESTED, 'docs/plan.md', '# 嵌套夹具\n\n根仓库只管文档。\n', 'chore: 根仓库初始提交')
// `server/` 被根仓库忽略（dzprint 的 .gitignore 就是这么写的）：根仓库看不见它，
// 但扫描器是看文件系统的 —— 面板必须照样把它列出来。
write(join(NESTED, '.gitignore'), '# 嵌套代码仓库（必须忽略）\nserver/\n')
git(NESTED, ['add', '.gitignore'])
git(NESTED, ['commit', '-m', 'chore: 忽略嵌套代码仓库'])

// web/：嵌套仓库，**不在** .gitignore 里 → 根仓库里会显示成未跟踪目录 `web/`。
initRepo(join(NESTED, 'web'), 'src/app.ts', 'export const answer = 41\n', 'chore: web 初始提交')
appendFileSync(join(NESTED, 'web', 'src/app.ts'), 'export const answer2 = 42\n')
write(join(NESTED, 'web', 'notes.md'), '- web 的未跟踪文件\n')

// web/vendor/lib：深度 3 的仓库（默认深度 1 扫不到，用来钉住 depth 语义）。
initRepo(join(NESTED, 'web', 'vendor', 'lib'), 'lib.ts', 'export const lib = 1\n', 'chore: lib 初始提交')

// server/：嵌套仓库，被根仓库忽略 → 只有 SCM 面板能看见它。
initRepo(join(NESTED, 'server'), 'src/main.ts', 'console.log("hi")\n', 'chore: server 初始提交')

// 普通目录：扫描器不能把没有 .git 的目录当仓库。
mkdirSync(join(NESTED, 'not-a-repo'), { recursive: true })
write(join(NESTED, 'not-a-repo/file.txt'), '这里没有 .git\n')

console.log('\n嵌套夹具各仓库状态：')
for (const name of ['.', 'web', 'web/vendor/lib', 'server']) {
  const dir = join(NESTED, name)
  const status = git(dir, ['status', '--porcelain=v1', '--branch']).trim()
  console.log(`\n[${name}]\n${status}`)
}
console.log('\n完成。用界面「添加工作区」把', NESTED, '加进来即可。')
