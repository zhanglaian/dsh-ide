/**
 * `generateCommitMessage` 的宿主侧集成测试。
 *
 * 跑法：`pnpm --filter dsh-ide-git test`
 *
 * 为什么要有这一层（已有的 `commit-message.test.mjs` 只测纯函数）：
 * 这一条链路上真正容易错的东西全在**拼装**里 —— 从哪个命令取 diff、暂存与
 * 未跟踪怎么分、路由优先级、模型流的终态怎么翻成用户能看懂的话。
 * 纯函数测试对它们一无所知。
 *
 * 所以这里**拿真 git 仓库跑**（对照 `git-commit.test.mjs` 的做法），
 * 只把 `subprocess` 和 `llm` 换成替身：
 * - `subprocess` 替身直接转发给 `node:child_process`（git 是真的）
 * - `llm` 替身按脚本吐 `text-delta` / `finish` 块，并把收到的 options 记下来
 *   —— 提示词里到底带了什么，就是这么验的。
 *
 * ⚠️ 用**编译产物**（`lib/`）：`@Remote` 装饰器只在编译后的类上留标记，
 *    直接跑 `src/*.ts` 是另一回事（所以 test 脚本先跑 `tsc`）。
 */
import { execFileSync, spawn } from 'node:child_process'
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { GitService } from '../lib/service.js'
import { Config } from '../lib/config.js'
import { DEFAULT_COMMIT_MESSAGE_PROMPT, LEGACY_DEFAULT_COMMIT_MESSAGE_PROMPTS } from '../lib/commit-message.js'

let failed = 0
let passed = 0

/**
 * 断言相等。
 * @param actual - 实际值。
 * @param expected - 期望值。
 * @param label - 断言说明。
 */
function eq(actual, expected, label) {
  const a = JSON.stringify(actual)
  const b = JSON.stringify(expected)
  if (a === b) {
    passed += 1
    console.log(`  ✓ ${label}`)
  } else {
    failed += 1
    console.log(`  ✗ ${label}\n      实际 ${a}\n      期望 ${b}`)
  }
}

/**
 * 断言为真。
 * @param value - 条件。
 * @param label - 断言说明。
 */
function ok(value, label) {
  if (value) {
    passed += 1
    console.log(`  ✓ ${label}`)
  } else {
    failed += 1
    console.log(`  ✗ ${label}`)
  }
}

/**
 * 断言字符串包含子串。
 * @param haystack - 被查文本。
 * @param needle - 子串。
 * @param label - 断言说明。
 */
function has(haystack, needle, label) {
  ok(typeof haystack === 'string' && haystack.includes(needle), label)
}

/**
 * 跑一条 git 命令（测试自己搭仓库用，不走被测代码）。
 * @param cwd - 目录。
 * @param args - 参数。
 * @returns stdout。
 */
function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' })
}

/**
 * 造一个带历史的真仓库：一次初始提交 + 一处已跟踪改动 + 一个未跟踪文件。
 * @returns 仓库绝对路径。
 */
function makeRepo() {
  const root = mkdtempSync(join(tmpdir(), 'dsh-git-ai-'))
  git(root, ['init', '-q'])
  git(root, ['config', 'user.email', 'test@example.com'])
  git(root, ['config', 'user.name', 'Test'])
  writeFileSync(join(root, 'README.md'), '# 项目\n\n第一行\n')
  git(root, ['add', '-A'])
  git(root, ['commit', '-q', '-m', '初始提交：搭好骨架'])
  // 已跟踪文件的改动
  appendFileSync(join(root, 'README.md'), '新增的一行\n')
  // 未跟踪文件（要能在提示词里以 `??` + 补丁的形式出现）
  mkdirSync(join(root, 'src'), { recursive: true })
  writeFileSync(join(root, 'src', '新增.ts'), 'export const 答案 = 42\n')
  return root
}

/**
 * `ctx.subprocess` 的替身：argv 直通 `node:child_process`（不开 shell）。
 * @returns 形状够用的 subprocess 服务。
 */
function fakeSubprocess() {
  return {
    /**
     * 解析可执行文件。
     * @param command - 命令名。
     * @returns 原样返回（PATH 里有 git）。
     */
    resolveExecutable: (command) => Promise.resolve(command),
    /**
     * 起一个子进程。
     * @param spec - 与真服务同形（只用到 argv/cwd/env/stdio/signal）。
     * @returns handle。
     */
    spawn(spec) {
      const child = spawn(spec.argv[0], spec.argv.slice(1), {
        cwd: spec.cwd,
        env: { ...process.env, ...spec.env },
        stdio: ['pipe', 'pipe', 'pipe'],
      })
      const chunks = { stdout: [], stderr: [] }
      child.stdout.on('data', (chunk) => chunks.stdout.push(chunk))
      child.stderr.on('data', (chunk) => chunks.stderr.push(chunk))
      spec.signal?.addEventListener('abort', () => child.kill('SIGKILL'), { once: true })
      const reader = (key) => ({
        readFrom: () => ({
          text: Buffer.concat(chunks[key]).toString('utf8'),
          nextOffset: 0,
          lossy: false,
        }),
      })
      return {
        stdin: spec.stdio.stdin === 'pipe' ? child.stdin : undefined,
        stdout: undefined,
        stderr: undefined,
        control: undefined,
        collected: { stdout: reader('stdout'), stderr: reader('stderr') },
        done: new Promise((resolve) => {
          child.on('close', (code, signal) => resolve({ exitCode: code, signal: signal ?? null }))
        }),
        terminate: () => child.kill('SIGTERM'),
        waitForExit: () => Promise.resolve(true),
      }
    },
  }
}

/**
 * `ctx.llm` 的替身。
 * @param options - `reply` 正文、`finish` 终态、目录、推理等级、上下文窗口、调用钩子。
 * @returns 形状够用的 llm 服务（带 `calls` / `resolved` 记录）。
 */
function stubLlm(options = {}) {
  const calls = []
  const resolved = []
  return {
    calls,
    resolved,
    listProviders: () => options.providers ?? [{ id: 'deepseek', name: 'DeepSeek' }],
    listModels: (provider) => {
      if (options.modelsThrow === true) return Promise.reject(new Error(`no adapter: ${provider}`))
      return Promise.resolve(options.models ?? [{ id: 'deepseek-chat', name: 'Chat' }])
    },
    resolveModelInfo: (provider, model) => {
      resolved.push({ provider, model })
      if (options.resolveThrow === true) {
        return Promise.reject(new Error(`unknown route: ${provider}/${model}`))
      }
      return Promise.resolve({
        provider,
        model,
        id: model,
        name: model,
        ...(options.reasoning === undefined ? {} : { reasoning: options.reasoning }),
        // 只有显式给了窗口才带 `context`：默认那条路 = 适配器报不出窗口（兜底预算）。
        ...(options.contextWindow === undefined
          ? {}
          : { context: { contextWindow: options.contextWindow } }),
      })
    },
    stream(request) {
      calls.push(request)
      const text = options.reply ?? 'feat: 加上新文件'
      const reason = options.finish ?? { kind: 'stop' }
      options.onCall?.(request)
      // 「等取消」模式：挂在 signal 上不动，直到调用方取消才吐终态 ——
      // 用来验"进行中取消"真的传到了模型（不等的话 generator 会在
      // 第一次微任务里就结束，取消永远追不上它）。
      if (options.waitForAbort === true) {
        return (async function* waiting() {
          await new Promise((resolve) => {
            if (request.signal.aborted) resolve()
            else request.signal.addEventListener('abort', resolve, { once: true })
          })
          options.onStreamAborted?.()
          yield { type: 'finish', reason: { kind: 'aborted', failure: { message: '已取消' } } }
        })()
      }
      return (async function* chunks() {
        yield { type: 'block-start', index: 0, blockType: 'text' }
        if (text !== '') yield { type: 'text-delta', index: 0, text }
        yield { type: 'finish', reason }
      })()
    },
  }
}

/**
 * 造一个服务实例（裸 cordis 上下文 + 替身）。
 * @param options - 各服务的替身与配置。
 * @returns 服务实例。
 */
function makeService(options = {}) {
  const ctx = new Context()
  ctx.provide('subprocess', fakeSubprocess())
  if (options.llm !== undefined) ctx.provide('llm', options.llm)
  if (options.storageDomain !== undefined) ctx.provide('storageDomain', options.storageDomain)
  ctx.provide('sessions', {
    get: () => options.session,
  })
  if (options.projections !== undefined) {
    ctx.provide('sessionProjections', { stateOf: () => options.projections })
  }
  if (options.fallback !== undefined) {
    ctx.provide('agentDefaultModel', { currentSelection: () => options.fallback })
  }
  return new GitService(ctx, Config({ logLevel: 'silent', ...(options.config ?? {}) }))
}

/**
 * `ctx.storageDomain` 的替身：一个内存表，够验"存进去 / 读回来 / 删掉"。
 * @returns 设施替身（`cells` 是共享的"磁盘"）。
 */
function fakeStorageDomain() {
  const cells = new Map()
  return {
    cells,
    opened: 0,
    closed: 0,
    open() {
      this.opened += 1
      return Promise.resolve({
        table: () => ({
          get: (key) => cells.get(key),
          put: (key, value) => {
            cells.set(key, value)
            return Promise.resolve()
          },
          delete: (key) => Promise.resolve(cells.delete(key)),
        }),
        close: () => {
          this.closed += 1
          return Promise.resolve()
        },
      })
    },
  }
}

/** 等一拍，让 `ctx.inject` 的回调（异步打开存储）跑完。 */
const settle = () => new Promise((resolve) => setTimeout(resolve, 10))

/** 一次调用要用的 workspace 作用域（DSH 0.4：只给 roots 绑定，走 workspaceRootOf）。 */
const SESSION = 'sess-1'
const scopeOf = (root) => ({
  sessionId: SESSION,
  roots: [{ host: { kind: 'local' }, rootDir: root }],
})
const request = (over = {}) => ({ hint: '', staged: false, ...over })

// ══════════════════════════════════════════════════════════════════
console.log('── 提示词里到底带了什么（真仓库） ──')
{
  const root = makeRepo()
  try {
    const llm = stubLlm({ reply: '修好构建' })
    const service = makeService({
      llm,
      session: { requestHeader: () => ({ config: { provider: 'sess', model: 'sess-model' } }) },
      fallback: { provider: 'def', model: 'def-model' },
    })
    // 设置里配了模型 → 优先级最高（会话里选了什么都不看）
    await service.saveCommitMessageSettings({ provider: 'cfg', model: 'cfg-model' })

    const result = await service.generateCommitMessage(scopeOf(root), '', request())
    eq(result.ok, true, '生成成功')
    eq(result.message, '修好构建', '返回清洗后的提交信息')
    eq(result.route, { provider: 'cfg', model: 'cfg-model' }, '路由用设置里配的那对')
    eq(result.routeSource, 'configured', '路由来源 = 设置')
    eq(result.truncated, false, '小改动没有被截断')

    const sent = llm.calls[0]
    eq(sent.provider, 'cfg', '模型调用用的是设置里的 provider')
    eq(sent.model, 'cfg-model', '模型调用用的是设置里的 model')
    eq(sent.sessionId, SESSION, 'sessionId 传给了模型（会话头 / 检查点落盘要用）')
    eq(sent.purpose, undefined, '不传 purpose（它只认 compaction / session-title）')
    eq(sent.maxTokens, 8192, '输出有上限（但要够推理型适配器把思考也算在里面）')
    ok(sent.signal instanceof AbortSignal, '带了可取消的 signal')

    const prompt = sent.messages[0].content[0].text
    eq(sent.messages.length, 1, '只发一条 user 消息')
    eq(sent.messages[0].role, 'user', '角色是 user')
    ok(!prompt.includes('{{'), '占位符全部被替换（没有漏网的 {{…}}）')
    has(prompt, '初始提交：搭好骨架', '带了历史提交标题（用来对齐语言）')
    has(prompt, ' M README.md', '文件列表里有已跟踪改动（git 的 XY 两位：M 在第二位）')
    has(prompt, '?? src/新增.ts', '文件列表里的未跟踪文件写成 ??')
    has(prompt, 'README.md | +1 -0', '★ 改动统计里有每个文件的增删行数（完整性保证）')
    has(prompt, 'src/新增.ts | untracked new file', '★ 统计里也列出未跟踪的新文件')
    has(prompt, '2 file(s) in total', '★ 统计第一行是总计（模型据此知道一共动了几个文件）')
    has(prompt, '+新增的一行', 'diff 里有已跟踪文件的新增行')
    has(prompt, '+export const 答案 = 42', '未跟踪文件的正文也进了 diff')
    // Windows 的路径是反斜杠：split('/') 会拿整条路径去比（同 git-repos.test.mjs 的坑）。
    has(prompt, basename(root), '仓库名进了提示词')
    has(prompt, 'Conventional Commits 1.0.0', '默认提示词按 Conventional Commits 规范写')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

// ══════════════════════════════════════════════════════════════════
console.log('\n── staged：只看暂存区 ──')
{
  const root = makeRepo()
  try {
    git(root, ['add', 'README.md'])
    const llm = stubLlm()
    const service = makeService({
      llm,
      session: { requestHeader: () => ({ config: { provider: 'sess', model: 'sess-model' } }) },
    })
    const result = await service.generateCommitMessage(scopeOf(root), '', request({ staged: true }))
    eq(result.ok, true, '生成成功')
    eq(result.routeSource, 'session', '设置没配 → 用会话里的路由')
    const prompt = llm.calls[0].messages[0].content[0].text
    has(prompt, '+新增的一行', '暂存区的改动在提示词里')
    ok(!prompt.includes('新增.ts'), '未跟踪文件**不**进暂存区提示词（它还没被暂存）')
    has(prompt, 'M  README.md', '文件列表只有暂存的那些')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

// ══════════════════════════════════════════════════════════════════
console.log('\n── 改动很大：不漏文件、也不给"半截补丁" ──')
{
  // 用户反馈「每次内容都不全被截取」。根因有两个，这里各钉一条：
  //   ① 统计（{{stat}}）永远完整 —— 补丁被省略的文件也还在统计里；
  //   ② 补丁**要么完整给、要么说清裁了多少** —— 绝不把宿主截断后的"尾部片段"
  //      当补丁喂给模型（那会让模型以为看到的就是全部）。
  const root = mkdtempSync(join(tmpdir(), 'dsh-git-ai-big-'))
  try {
    git(root, ['init', '-q'])
    git(root, ['config', 'user.email', 'test@example.com'])
    git(root, ['config', 'user.name', 'Test'])
    // 名字按字典序排：`a_` 在前（要能完整进提示词）、`z_` 在后（要超预算被裁）。
    writeFileSync(join(root, 'a_small.txt'), '第一行\n')
    writeFileSync(join(root, 'z_big.txt'), '起始行\n')
    git(root, ['add', '-A'])
    git(root, ['commit', '-q', '-m', '初始提交'])
    appendFileSync(join(root, 'a_small.txt'), '小改动\n')
    // 15 万行 ≈ 450 KiB 的补丁，远超 192 KiB 的预算
    appendFileSync(join(root, 'z_big.txt'), 'y\n'.repeat(150_000))

    const llm = stubLlm()
    const service = makeService({
      llm,
      session: { requestHeader: () => ({ config: { provider: 'p', model: 'm' } }) },
    })
    const result = await service.generateCommitMessage(scopeOf(root), '', request())
    eq(result.ok, true, '大改动照样生成')
    eq(result.truncated, true, '★ 如实标记"补丁没带全"')

    const prompt = llm.calls[0].messages[0].content[0].text
    has(prompt, 'a_small.txt | +1 -0', '统计里有小文件')
    has(prompt, 'z_big.txt | +150000 -0', '★ 统计里有被裁的大文件（完整性保证）')
    has(prompt, '2 file(s) in total', '统计总计如实报出两个文件')
    has(prompt, 'diff --git a/a_small.txt', '小文件的补丁完整进了提示词')
    has(prompt, '+小改动', '小文件的改动正文也在')
    has(prompt, 'only partial', '★ 被裁的文件明确说明"只给了一部分"')
    has(prompt, 'z_big.txt (first ', '★ 说明里点名是哪个文件、给了多少行')
    has(prompt, 'diff --git a/z_big.txt', '被裁的补丁**从文件头开始**（不是半截 hunk）')
    ok(
      Buffer.byteLength(prompt, 'utf8') < 320 * 1024,
      `提示词没被撑爆（实际 ${String(Buffer.byteLength(prompt, 'utf8'))} B）`,
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

// ══════════════════════════════════════════════════════════════════
console.log('\n── 预算跟着模型窗口走：大窗口下同一份改动整份进提示词 ──')
{
  // 用户反馈「每次内容都不全被截取」。固定 192 KiB 的预算在 256k 窗口的模型上
  // 只用了五分之一 —— 两百多 KB 的提交每次都超预算。预算改成按窗口算之后，
  // 同一份改动**整份**进提示词（连最后一行都在），界面那颗 ✨ 不再谎报"没带全"。
  const root = mkdtempSync(join(tmpdir(), 'dsh-git-ai-budget-'))
  try {
    git(root, ['init', '-q'])
    git(root, ['config', 'user.email', 'test@example.com'])
    git(root, ['config', 'user.name', 'Test'])
    writeFileSync(join(root, 'big.txt'), '起始行\n')
    git(root, ['add', '-A'])
    git(root, ['commit', '-q', '-m', '初始提交'])
    // 8 万行 ≈ 235 KiB 的补丁：超过兜底的 192 KiB，但离 256k 窗口算出来的 384 KiB 还远。
    appendFileSync(join(root, 'big.txt'), 'y\n'.repeat(80_000))
    appendFileSync(join(root, 'big.txt'), '尾巴标记\n')

    const session = { requestHeader: () => ({ config: { provider: 'p', model: 'm' } }) }

    const wide = stubLlm({ contextWindow: 262_144 })
    const wideResult = await makeService({ llm: wide, session }).generateCommitMessage(
      scopeOf(root),
      '',
      request(),
    )
    eq(wideResult.truncated, false, '★ 256k 窗口下 235 KiB 的改动能整份进提示词（不再标记截断）')
    eq(wide.resolved[0], { provider: 'p', model: 'm' }, '★ 真的去问了适配器"这个模型窗口多大"')
    const widePrompt = wide.calls[0].messages[0].content[0].text
    has(widePrompt, '+尾巴标记', '★ 被改动文件的**最后一行**也进了提示词（不是只带了开头）')
    ok(!widePrompt.includes('only partial'), '没有"只给了一部分"的说明')

    // 适配器报不出窗口（默认替身）→ 回落到兜底预算，照实标记 —— 不猜窗口。
    const narrow = stubLlm()
    const narrowResult = await makeService({ llm: narrow, session }).generateCommitMessage(
      scopeOf(root),
      '',
      request(),
    )
    eq(narrowResult.truncated, true, '窗口未知 → 仍按兜底预算如实标记"没带全"')

    // 查询窗口本身就失败（路由不认识 / 适配器联网超时）→ 也是兜底预算，生成照常。
    const broken = stubLlm({ resolveThrow: true })
    const brokenResult = await makeService({ llm: broken, session }).generateCommitMessage(
      scopeOf(root),
      '',
      request(),
    )
    eq(brokenResult.ok, true, '★ 查窗口失败不影响生成（绝不把元数据查询的失败升级成生成失败）')
    eq(brokenResult.truncated, true, '查不到窗口 → 按兜底预算走')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

// ══════════════════════════════════════════════════════════════════
console.log('\n── staged + 纯重命名：逐文件取补丁必须用"新路径" ──')
{
  // `--numstat` 里纯重命名（0/0）写成 `a_old.txt => b_new.txt`，那个字符串**不是**
  // 一个真实路径：逐文件取补丁时拿它当 pathspec 会匹配不到任何东西 → 这个文件的补丁
  // 被**静默漏掉**（只有超过预算、走逐文件那条路才看得见）。`numstatTarget` 就是为此。
  const root = mkdtempSync(join(tmpdir(), 'dsh-git-ai-rename-'))
  try {
    git(root, ['init', '-q'])
    git(root, ['config', 'user.email', 'test@example.com'])
    git(root, ['config', 'user.name', 'Test'])
    writeFileSync(join(root, 'a_old.txt'), '重命名前的内容\n')
    writeFileSync(join(root, 'z_big.txt'), '起始行\n')
    git(root, ['add', '-A'])
    git(root, ['commit', '-q', '-m', '初始提交'])
    git(root, ['mv', 'a_old.txt', 'b_new.txt'])
    appendFileSync(join(root, 'z_big.txt'), 'y\n'.repeat(150_000))
    git(root, ['add', 'z_big.txt'])

    const llm = stubLlm()
    const service = makeService({
      llm,
      session: { requestHeader: () => ({ config: { provider: 'p', model: 'm' } }) },
    })
    const result = await service.generateCommitMessage(scopeOf(root), '', request({ staged: true }))
    eq(result.ok, true, '生成成功')
    eq(result.truncated, true, '超大文件被裁 → 标记没带全')

    const prompt = llm.calls[0].messages[0].content[0].text
    has(prompt, 'a_old.txt => b_new.txt', '统计里是重命名的展示写法')
    has(prompt, 'diff --git a/b_new.txt', '★ 重命名文件的补丁也在（用新路径取到的）')
    has(prompt, '+重命名前的内容', '★ 重命名文件的内容进了补丁')
    has(prompt, 'z_big.txt (first ', '超大文件仍然照实说"只给了一部分"')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

// ══════════════════════════════════════════════════════════════════
console.log('\n── 旧版默认提示词的自动升级（改过设置的老用户）──')
{
  // 用户只是换个模型，`saveCommitMessageSettings` 会把**当时那份默认提示词**一起
  // 存下来。升级默认提示词时，这份拷贝必须被认出来 —— 否则老用户永远看不到新版。
  const facility = fakeStorageDomain()
  facility.cells.set('settings', {
    enabled: true,
    provider: 'p',
    model: 'm',
    reasoningEffort: '',
    prompt: LEGACY_DEFAULT_COMMIT_MESSAGE_PROMPTS[0],
  })
  const llm = stubLlm()
  const service = makeService({ llm, session: undefined, storageDomain: facility })
  await settle()

  const settings = service.commitMessageSettings()
  eq(settings.prompt, DEFAULT_COMMIT_MESSAGE_PROMPT, '★ 存下来的旧版内置提示词被升级成新版')
  eq(settings.provider, 'p', '用户的模型选择原样保留')
  eq(settings.customized, true, '仍然算"用户存过设置"（只是提示词这一项跟着默认走）')

  const root = makeRepo()
  try {
    await service.generateCommitMessage(scopeOf(root), '', request())
    const prompt = llm.calls[0].messages[0].content[0].text
    has(prompt, 'Conventional Commits 1.0.0', '★ 真的用新版规范提示词生成')
    ok(!prompt.includes('{{'), '新版提示词的占位符照常全部替换')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

// ══════════════════════════════════════════════════════════════════
console.log('\n── 路由优先级：设置 → 会话 → 部署默认 → 报错 ──')
{
  const root = makeRepo()
  try {
    const session = { requestHeader: () => ({ config: { provider: 'sess', model: 'sess-model' } }) }

    // 会话里"刚选还没发请求"的 pending 比 requestHeader 更靠前
    const pending = makeService({
      llm: stubLlm(),
      session,
      projections: { pending: { provider: 'pend', model: 'pend-model' } },
    })
    eq(
      (await pending.generateCommitMessage(scopeOf(root), '', request())).routeSource,
      'session',
      'pending 与会话头同源（都算 session）',
    )

    // 会话头缺失 → 用部署默认
    const fallback = makeService({
      llm: stubLlm(),
      session: { requestHeader: () => undefined },
      fallback: { provider: 'def', model: 'def-model' },
    })
    const used = await fallback.generateCommitMessage(scopeOf(root), '', request())
    eq(used.routeSource, 'default', '会话没有路由 → 用部署默认')
    eq(used.route, { provider: 'def', model: 'def-model' }, '部署默认的 provider/model 被用上')

    // 一个来源都没有 → 明确报错，而不是发一个空路由出去
    const none = makeService({ llm: stubLlm(), session: undefined })
    const missing = await none.generateCommitMessage(scopeOf(root), '', request())
    eq(missing.ok, false, '没有任何路由来源 → 失败')
    has(missing.summary, 'No model is available', '失败信息说清"没有可用的模型"')

    // 只填了一半的设置视为没填（回落到会话）
    const half = makeService({ llm: stubLlm(), session })
    await half.saveCommitMessageSettings({ provider: 'only-provider' })
    eq(
      (await half.generateCommitMessage(scopeOf(root), '', request())).routeSource,
      'session',
      '只配了 provider 没配 model → 视为没配',
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

// ══════════════════════════════════════════════════════════════════
console.log('\n── 模型终态翻成人话 ──')
{
  const root = makeRepo()
  const session = { requestHeader: () => ({ config: { provider: 'p', model: 'm' } }) }
  const run = async (llm) => {
    const service = makeService({ llm, session })
    return service.generateCommitMessage(scopeOf(root), '', request())
  }
  try {
    const errored = await run(
      stubLlm({ finish: { kind: 'error', failure: { message: '模型炸了', code: 'boom' } } }),
    )
    eq(errored.ok, false, 'error 终态 → 失败')
    has(errored.detail, '模型炸了', '把适配器给的失败原因原样带出来')

    const aborted = await run(stubLlm({ finish: { kind: 'aborted', failure: { message: '用户取消' } } }))
    eq(aborted.ok, false, 'aborted 终态 → 失败')
    has(aborted.detail, '用户取消', 'aborted 的失败原因也带出来')

    const truncated = await run(stubLlm({ reply: '', finish: { kind: 'max-tokens' } }))
    eq(truncated.ok, false, '一个字都没写还撞上限 → 失败')
    has(truncated.detail, 'token', '说清是 token 上限')

    // 撞上限但已经写了一半：那半条仍然可用，不该丢 —— 但要**如实标记**，
    // 界面才会提醒"可能被截断"（用户反馈过"内容不全被截取"）。
    const partial = await run(stubLlm({ reply: '半条信息', finish: { kind: 'max-tokens' } }))
    eq(partial.ok, true, '撞上限但已有正文 → 仍然返回')
    eq(partial.message, '半条信息', '保留已经写出来的部分')
    eq(partial.partialOutput, true, '★ 撞输出上限时如实标记（界面据此提醒）')

    const complete = await run(stubLlm({ reply: 'feat: 完整的一条' }))
    eq(complete.partialOutput, undefined, '正常结束时不带这个标记')

    const tools = await run(stubLlm({ finish: { kind: 'tool-calls' } }))
    eq(tools.ok, false, '模型去调工具 → 失败')

    const blank = await run(stubLlm({ reply: '   \n  ' }))
    eq(blank.ok, false, '只吐空白 → 失败')

    // 清洗：代码块 + 「提交信息：」前缀 + 引号
    const fenced = await run(stubLlm({ reply: '```\n提交信息：修好构建\n\n- 细节\n```' }))
    eq(fenced.message, '修好构建\n\n- 细节', '剥掉代码块与「提交信息：」前缀')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

// ══════════════════════════════════════════════════════════════════
console.log('\n── 取消：用户关掉面板要能掐断模型调用 ──')
{
  const root = makeRepo()
  try {
    let preAborted = false
    const preLlm = stubLlm({
      onCall: (sent) => {
        preAborted = sent.signal.aborted
      },
    })
    const service = makeService({
      llm: preLlm,
      session: { requestHeader: () => ({ config: { provider: 'p', model: 'm' } }) },
    })

    // ① 调用方在开始前就已经取消 → 传给模型的 signal 立刻是取消态
    //    （不能等 'abort' 事件：事件在监听之前就发过了，aborted 才是真相）
    const pre = new AbortController()
    pre.abort()
    await service.generateCommitMessage(scopeOf(root), '', request(), pre.signal)
    ok(preAborted, '调用前已取消 → 传给模型的 signal 立刻是取消态')

    // ② 调用**进行中**取消 → 取消传到模型，终态翻成失败
    let reached = false
    const midLlm = stubLlm({
      waitForAbort: true,
      onStreamAborted: () => {
        reached = true
      },
    })
    const midService = makeService({
      llm: midLlm,
      session: { requestHeader: () => ({ config: { provider: 'p', model: 'm' } }) },
    })
    const mid = new AbortController()
    const running = midService.generateCommitMessage(scopeOf(root), '', request(), mid.signal)
    await new Promise((resolve) => setTimeout(resolve, 20))
    mid.abort()
    const cancelled = await running
    ok(reached, '调用进行中取消 → 取消传到了模型的 signal')
    eq(cancelled.ok, false, '被取消的调用返回失败（不是永远挂着）')
    has(cancelled.detail, '已取消', '把模型给的取消原因带给用户')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

// ══════════════════════════════════════════════════════════════════
console.log('\n── 设置读写与模型目录 ──')
{
  const llm = stubLlm()
  const service = makeService({ llm, session: undefined })

  const initial = service.commitMessageSettings()
  eq(initial.enabled, true, '默认开着')
  eq(initial.prompt, DEFAULT_COMMIT_MESSAGE_PROMPT, '默认提示词就是内置那份')
  eq(initial.customized, false, '没存过 → customized=false')
  eq(initial.customizedKeys, [], '没存过 → 没有任何逐字段覆盖')
  eq(initial.persistent, false, '裸上下文里没有 storageDomain → 不能落盘')
  eq(initial.available, true, '挂了 llm → available=true')

  const saved = await service.saveCommitMessageSettings({
    enabled: false,
    provider: 'p',
    model: 'm',
    prompt: '自定义 {{diff}}',
  })
  eq(saved.enabled, false, '保存后 enabled 变了')
  eq(saved.prompt, '自定义 {{diff}}', '保存后提示词变了')
  eq(saved.customized, true, '保存后 customized=true')
  eq(
    saved.customizedKeys,
    ['enabled', 'provider', 'model', 'prompt'],
    '★ 逐字段报告用户层：只包含这次补丁里给的键（reasoningEffort 没给就不算）',
  )
  eq(
    saved.defaultPrompt,
    DEFAULT_COMMIT_MESSAGE_PROMPT,
    '内置默认提示词始终可读（界面上有「恢复默认提示词」）',
  )
  eq(saved.configured.enabled, true, 'configured 报的是 loader 默认，不受用户设置影响')
  eq(
    saved.configured.prompt,
    DEFAULT_COMMIT_MESSAGE_PROMPT,
    'configured.prompt 是 loader 默认（设置页的「已覆盖 / 恢复默认」按它算）',
  )

  // 局部更新：只改 enabled，别的字段不该被清空
  const patched = await service.saveCommitMessageSettings({ enabled: true })
  eq(patched.provider, 'p', '局部更新保留 provider')
  eq(patched.prompt, '自定义 {{diff}}', '局部更新保留提示词')

  // 关掉之后连模型都不该调用
  await service.saveCommitMessageSettings({ enabled: false })
  const off = await service.generateCommitMessage(scopeOf(tmpdir()), '', request())
  eq(off.ok, false, 'enabled=false → 直接拒绝')
  has(off.summary, 'settings', '说清是设置里关掉了')
  eq(llm.calls.length, 0, '关掉之后一次模型调用都没发生')

  // 恢复默认 = 删掉用户那份，回到 loader 默认
  const reset = await service.saveCommitMessageSettings({ reset: true })
  eq(reset.customized, false, 'reset 后 customized=false')
  eq(reset.customizedKeys, [], 'reset 后逐字段覆盖也清空')
  eq(reset.enabled, true, 'reset 后回到 loader 默认')
  eq(reset.prompt, DEFAULT_COMMIT_MESSAGE_PROMPT, 'reset 后提示词回到内置默认')

  const catalog = await service.commitMessageCatalog()
  eq(catalog.providers.length, 1, '目录里有一个 provider')
  eq(catalog.providers[0].models, [{ id: 'deepseek-chat', name: 'Chat' }], 'provider 带着模型列表')

  const broken = makeService({ llm: stubLlm({ modelsThrow: true }), session: undefined })
  const brokenCatalog = await broken.commitMessageCatalog()
  eq(brokenCatalog.providers[0].models, [], '列不出模型时那个 provider 是空的，不影响别的')
  ok(brokenCatalog.error === undefined, '有 provider 就不算整体失败')

  const noLlm = makeService({ session: undefined })
  eq(noLlm.commitMessageSettings().available, false, '没有 llm → available=false（界面据此隐藏按钮）')
  const noLlmCatalog = await noLlm.commitMessageCatalog()
  eq(noLlmCatalog.providers, [], '没有 llm → 目录为空')
  has(noLlmCatalog.error, 'ctx.llm', '说清是宿主没挂模型服务')
  const noLlmResult = await noLlm.generateCommitMessage(scopeOf(tmpdir()), '', request())
  eq(noLlmResult.ok, false, '没有 llm → 生成失败')
}

// ══════════════════════════════════════════════════════════════════
console.log('\n── 逐字段用户层：值等于部署默认也算覆盖；unset 真的删键 ──')
{
  // 部署默认：enabled=true、provider=p、model=m。用户存一份**完全一样**的值，
  // 仍然算"有用户层"（spec：判定看覆盖，不看值）。
  const storage = fakeStorageDomain()
  const service = makeService({
    llm: stubLlm(),
    session: undefined,
    storageDomain: storage,
    config: {
      commitMessageEnabled: true,
      commitMessageProvider: 'p',
      commitMessageModel: 'm',
      commitMessagePrompt: 'deployment prompt',
    },
  })
  await settle()

  const equalProvider = await service.saveCommitMessageSettings({ provider: 'p' })
  eq(equalProvider.provider, 'p', '值等于部署默认')
  eq(equalProvider.customizedKeys, ['provider'], '★ 只要存过 provider 就算用户覆盖，哪怕值等于部署默认')
  eq(equalProvider.customized, true, '有任意用户键 → customized=true')

  const equalEnabled = await service.saveCommitMessageSettings({ enabled: true })
  eq(equalEnabled.customizedKeys, ['enabled', 'provider'], '两个键各自记录，顺序稳定')

  const afterUnset = await service.saveCommitMessageSettings({ unset: ['provider'] })
  eq(afterUnset.customizedKeys, ['enabled'], '★ unset 只删列出的键')
  eq(afterUnset.provider, 'p', '删掉用户键后回落到部署默认（值恰好一样）')
  eq(storage.cells.get('settings').provider, undefined, '存储里的 provider 也被删掉了（不是写回默认值）')

  const allUnset = await service.saveCommitMessageSettings({ unset: ['enabled'] })
  eq(allUnset.customizedKeys, [], '所有用户键删光')
  eq(allUnset.customized, false, '没有用户层了 → customized=false')
  eq(storage.cells.has('settings'), false, '删光之后整条记录也删掉（等价于 reset）')

  // 整份 reset 的语义不变：一次删掉所有用户键。
  await service.saveCommitMessageSettings({ enabled: false, model: 'm2' })
  eq((await service.saveCommitMessageSettings({ reset: true })).customizedKeys, [], 'reset:true 仍然整份清空')
}

// ══════════════════════════════════════════════════════════════════
console.log('\n── 推理等级：设置、查询、以及真的传给了模型 ──')
{
  // 等级只有 `resolveModelInfo` 知道（不在 catalog 里），所以单独一个端点。
  const llm = stubLlm({
    reasoning: {
      efforts: [
        { id: 'low', name: '低' },
        { id: 'high', name: '高', description: '更慢但更准' },
      ],
      defaultEffort: 'high',
    },
  })
  const service = makeService({ llm, session: undefined })

  const info = await service.commitMessageReasoning({ provider: 'deepseek', model: 'deepseek-chat' })
  eq(info.efforts.map((item) => item.id), ['low', 'high'], '把适配器声明的等级按原顺序报出来')
  eq(info.efforts[1].name, '高', '等级带人类可读名字（下拉里显示它）')
  eq(info.efforts[1].description, '更慢但更准', '带说明的等级原样带过来')
  eq(info.defaultEffort, 'high', '适配器默认等级也报出来（界面上提示"留空 = 这个"）')
  eq(info.error, undefined, '查得到时没有 error')
  eq(llm.resolved, [{ provider: 'deepseek', model: 'deepseek-chat' }], '查的是用户选的那对路由')

  // 模型没声明等级 → 空数组（界面据此说"这个模型没有可选等级"），不是报错
  const plain = makeService({ llm: stubLlm(), session: undefined })
  const plainInfo = await plain.commitMessageReasoning({ provider: 'deepseek', model: 'deepseek-chat' })
  eq(plainInfo.efforts, [], '模型没声明等级 → 空列表')
  eq(plainInfo.error, undefined, '没声明等级不算错误')

  // 路由不认识 → 不抛异常，把原因带回去显示
  const unknown = makeService({ llm: stubLlm({ resolveThrow: true }), session: undefined })
  const unknownInfo = await unknown.commitMessageReasoning({ provider: 'nope', model: 'nope' })
  eq(unknownInfo.efforts, [], '路由不认识 → 空列表')
  has(unknownInfo.error, 'unknown route', '把适配器给的原因原样带回去')

  // provider/model 没填全 → 直接返回空，不该去打适配器
  const blankLlm = stubLlm()
  const blank = makeService({ llm: blankLlm, session: undefined })
  eq((await blank.commitMessageReasoning({ provider: '', model: 'm' })).efforts, [], 'provider 空 → 不查')
  eq(blankLlm.resolved.length, 0, '没填全时一次 resolveModelInfo 都没发生')

  const noLlmReasoning = makeService({ session: undefined })
  has(
    (await noLlmReasoning.commitMessageReasoning({ provider: 'p', model: 'm' })).error,
    'ctx.llm',
    '没有 llm → 说清是宿主没挂模型服务',
  )

  // ── 设置里配了等级：真的进了 llm.stream 的 options ──
  const root = makeRepo()
  try {
    const streamLlm = stubLlm({ reply: 'feat: 加上新文件' })
    const withEffort = makeService({ llm: streamLlm, session: undefined })
    await withEffort.saveCommitMessageSettings({
      provider: 'deepseek',
      model: 'deepseek-chat',
      reasoningEffort: 'high',
    })
    const generated = await withEffort.generateCommitMessage(scopeOf(root), '', request())
    eq(generated.ok, true, '配了等级照样能生成')
    eq(streamLlm.calls[0].reasoningEffort, 'high', '等级原样进了 llm.stream 的 options')
    eq(generated.route.reasoningEffort, 'high', '结果里带上实际用的等级（界面显示用）')
    has(generated.summary, 'deepseek-chat', '结论里带上路由')

    // 留空 = 不给这个字段（让适配器用自己的默认），而不是传空串
    const bareLlm = stubLlm()
    const bare = makeService({ llm: bareLlm, session: undefined })
    await bare.saveCommitMessageSettings({ provider: 'deepseek', model: 'deepseek-chat' })
    await bare.generateCommitMessage(scopeOf(root), '', request())
    eq('reasoningEffort' in bareLlm.calls[0], false, '留空 → options 里根本没有这个字段')

    // ⚠️ 等级**跟着它那一层的路由**：设置里配了等级但没配 provider/model 时，
    //    走的是会话那个模型，用的是**会话的**等级（硬套别的模型的等级会报错）
    const sessionLlm = stubLlm()
    const sessionService = makeService({
      llm: sessionLlm,
      session: { requestHeader: () => undefined },
      projections: { pending: { provider: 'session-p', model: 'session-m', reasoningEffort: 'low' } },
    })
    await sessionService.saveCommitMessageSettings({ reasoningEffort: 'high' })
    await sessionService.generateCommitMessage(scopeOf(root), '', request())
    eq(sessionLlm.calls[0].provider, 'session-p', '设置里没配模型 → 用会话的')
    eq(sessionLlm.calls[0].reasoningEffort, 'low', '用的是会话那一层的等级，不是设置里的 high')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

// ══════════════════════════════════════════════════════════════════
console.log('\n── 落盘：设置要跨重启还在 ──')
{
  const facility = fakeStorageDomain()
  const first = makeService({ llm: stubLlm(), session: undefined, storageDomain: facility })
  await settle()
  eq(first.commitMessageSettings().persistent, true, '接了 storageDomain → 能落盘')

  await first.saveCommitMessageSettings({ provider: 'p', model: 'm', reasoningEffort: 'max', prompt: '自定义' })
  eq(facility.cells.get('settings').provider, 'p', '写进存储的是用户层补丁')
  eq('enabled' in facility.cells.get('settings'), false, '没改过的键不落盘（记录是稀疏的）')
  eq(facility.cells.get('settings').prompt, '自定义', '提示词也落了盘')
  eq(facility.cells.get('settings').reasoningEffort, 'max', '推理等级也落了盘')

  // 第二次启动（新的服务实例、同一份"磁盘"）→ 用户设置还在
  const second = makeService({ llm: stubLlm(), session: undefined, storageDomain: facility })
  await settle()
  const reloaded = second.commitMessageSettings()
  eq(reloaded.provider, 'p', '重启后 provider 还在')
  eq(reloaded.prompt, '自定义', '重启后提示词还在')
  eq(reloaded.reasoningEffort, 'max', '重启后推理等级还在')
  eq(reloaded.customized, true, '重启后仍算"用户自定义过"')

  // ⚠️ 老记录（加推理等级**之前**存的）没有那个键：必须当成"不给等级"读出来，
  //    不能因为 zod 校验失败把用户的模型和提示词一起丢掉
  facility.cells.set('settings', { enabled: true, provider: 'old', model: 'old-m', prompt: '老提示词' })
  const legacy = makeService({ llm: stubLlm(), session: undefined, storageDomain: facility })
  await settle()
  const legacySettings = legacy.commitMessageSettings()
  eq(legacySettings.provider, 'old', '老记录里的 provider 读得出来')
  eq(legacySettings.prompt, '老提示词', '老记录里的提示词读得出来')
  eq(legacySettings.reasoningEffort, '', '老记录没有推理等级 → 空串（用适配器默认）')
  eq(legacySettings.customized, true, '老记录仍然算"用户自定义过"')
  eq(
    legacySettings.customizedKeys,
    ['enabled', 'provider', 'model', 'prompt'],
    '老记录是完整快照 → 每个存在的键都算用户覆盖（reasoningEffort 缺省不算）',
  )

  // 恢复默认 = 删记录，不是写一份默认值（这样以后改 loader 默认能跟着走）
  await second.saveCommitMessageSettings({ reset: true })
  eq(facility.cells.has('settings'), false, '恢复默认把记录删掉了')
  const third = makeService({ llm: stubLlm(), session: undefined, storageDomain: facility })
  await settle()
  eq(third.commitMessageSettings().prompt, DEFAULT_COMMIT_MESSAGE_PROMPT, '删掉之后回到内置默认')

  // 存储里是一条坏记录（手工改过文件 / 老版本格式）→ 当成没设置过，不能炸
  facility.cells.set('settings', { enabled: 'yes' })
  const fourth = makeService({ llm: stubLlm(), session: undefined, storageDomain: facility })
  await settle()
  eq(fourth.commitMessageSettings().customized, false, '坏记录当成"没设置过"')
  eq(fourth.commitMessageSettings().enabled, true, '坏记录不影响 loader 默认生效')

  // 域打不开（磁盘只读之类）→ 退回内存，插件照常能用
  const brokenFacility = {
    open: () => Promise.reject(new Error('磁盘只读')),
  }
  const degraded = makeService({ llm: stubLlm(), session: undefined, storageDomain: brokenFacility })
  await settle()
  eq(degraded.commitMessageSettings().persistent, false, '域打不开 → persistent=false')
  await degraded.saveCommitMessageSettings({ provider: 'still-works' })
  eq(degraded.commitMessageSettings().provider, 'still-works', '域打不开也能改设置（只活在内存里）')
}

// ══════════════════════════════════════════════════════════════════
console.log(failed === 0 ? `\n全部通过（${passed} 项断言）` : `\n${passed} 项通过，${failed} 项失败`)
process.exit(failed === 0 ? 0 : 1)
