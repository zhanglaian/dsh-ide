/**
 * 阶段 7 的测试（二）：diff 解析 + 逐块补丁。
 *
 * 跑法：`pnpm --filter dsh-ide test`
 *
 * 这块是"逐 hunk 暂存"的地基：面板上点「暂存此块」，本质是拿**这一块**的
 * 文本拼一个合法 patch，再 `git apply --cached`。拼错了的后果不是报错，
 * 而是**默默改错文件**——所以这里把边界钉死：
 * - 多块文件里只取指定那一块
 * - 原文头部（`diff --git` / `index` / `---` / `+++`）要原样保留
 * - 没有原文头部时要能自己拼出来（`git diff` 的输出我们未必总拿得到全）
 * - 新增/删除/重命名/二进制这些形态不能被误当成"有 hunk"
 */
import { parseUnifiedDiff, parseNameStatus, buildHunkPatch } from '../lib/diff.js'

let failed = 0
let passed = 0

/** 断言相等。 */
function eq(actual, expected, label) {
  const a = JSON.stringify(actual)
  const b = JSON.stringify(expected)
  if (a === b) {
    passed += 1
    console.log(`  ✓ ${label}`)
  } else {
    failed += 1
    console.log(`  ✗ ${label}\n      实际: ${a}\n      期望: ${b}`)
  }
}

/** 断言为真。 */
function ok(value, label) {
  if (value) {
    passed += 1
    console.log(`  ✓ ${label}`)
  } else {
    failed += 1
    console.log(`  ✗ ${label}`)
  }
}

const TWO_HUNKS = [
  'diff --git a/src/app.ts b/src/app.ts',
  'index 1111111..2222222 100644',
  '--- a/src/app.ts',
  '+++ b/src/app.ts',
  '@@ -1,3 +1,4 @@',
  ' const a = 1',
  '+const b = 2',
  ' const c = 3',
  '@@ -10,3 +11,3 @@',
  ' const x = 1',
  '-const y = 2',
  '+const y = 22',
  ' const z = 3',
  '',
].join('\n')

// ══════════════════════════════════════════════════════════════════
// `git show --name-status` 的解析（提交图里展开一条提交时的文件列表）。
//
// 这块的坑全在**形状**上：普通改动是一个路径，重命名/复制是**两个**路径，
// 状态码还带相似度分数（`R100`）。解析错了不会报错，只会把"新路径"显示成
// 一个不存在的旧名字、或者把 `R100` 当成文件状态画出来。
{
  const raw = [
    'A\tdocs/logo.png',
    'M\tsrc/app.ts',
    'D\told.txt',
    'R100\tdocs/legacy.md\tdocs/archive/legacy.md',
    'C75\ta.ts\tb.ts',
    'T\tlink',
    '',
  ].join('\n')
  const files = parseNameStatus(raw)
  eq(files.length, 6, '6 个文件都解析出来')
  eq(files[0], { path: 'docs/logo.png', status: 'A' }, '新增：单个路径 + 首字母状态')
  eq(files[3], { path: 'docs/archive/legacy.md', status: 'R', from: 'docs/legacy.md' }, '重命名：path 取**新**路径，旧路径进 from')
  eq(files[4], { path: 'b.ts', status: 'C', from: 'a.ts' }, '复制：同重命名')
  ok(!files.some((file) => file.status.length > 1), '状态码里的相似度分数被截掉了（没有 R100）')
  ok(files.every((file) => file.path !== ''), '没有空路径')
}
{
  // 合并提交那种"什么都不输出"、以及空行/垃圾行都不能炸。
  eq(parseNameStatus(''), [], '空输入 → 空列表')
  eq(parseNameStatus('\n\n'), [], '只有空行 → 空列表')
  eq(parseNameStatus('M'), [], '只有状态没有路径 → 丢掉（不是崩）')
  eq(parseNameStatus('R100\told.md'), [], '重命名只有一个路径 → 丢掉（宁可少一条，不要错一条）')
}

// ══════════════════════════════════════════════════════════════════
console.log('── 解析 ──')
{
  const parsed = parseUnifiedDiff(TWO_HUNKS)
  eq(parsed.hunks.length, 2, '两个块都解析出来')
  eq(parsed.hunks[0].headerLine, '@@ -1,3 +1,4 @@', '块头原文原样保留（headerLine）')
  eq(parsed.hunks[0].header, '', '没有函数上下文时 header 是空串')
  eq(parsed.hunks[0].oldStart, 1, '解析出旧文件起始行')
  eq(parsed.hunks[1].newStart, 11, '解析出新文件起始行')
  eq(parsed.hunks[0].lines.filter((line) => line.kind === 'add').length, 1, '第一块有 1 行新增')
  eq(parsed.hunks[1].lines.filter((line) => line.kind === 'del').length, 1, '第二块有 1 行删除')
  eq(parsed.header[0], 'diff --git a/src/app.ts b/src/app.ts', '文件头被记下来（拼补丁要用）')
  ok(parsed.header.includes('index 1111111..2222222 100644'), 'index 行也在文件头里')
  eq(parsed.binary, false, '不是二进制')
}
{
  const parsed = parseUnifiedDiff('diff --git a/logo.png b/logo.png\nindex 1..2 100644\nBinary files a/logo.png and b/logo.png differ\n')
  eq(parsed.binary, true, '二进制被识别出来')
  eq(parsed.hunks.length, 0, '二进制没有块')
}
{
  const parsed = parseUnifiedDiff('')
  eq(parsed.hunks.length, 0, '空 diff 没有块')
  ok(parsed.header.length === 0, '空 diff 没有文件头')
}

// ══════════════════════════════════════════════════════════════════
// `git show --name-status` 的解析（提交图里展开一条提交时的文件列表）。
//
// 这块的坑全在**形状**上：普通改动是一个路径，重命名/复制是**两个**路径，
// 状态码还带相似度分数（`R100`）。解析错了不会报错，只会把"新路径"显示成
// 一个不存在的旧名字、或者把 `R100` 当成文件状态画出来。
{
  const raw = [
    'A\tdocs/logo.png',
    'M\tsrc/app.ts',
    'D\told.txt',
    'R100\tdocs/legacy.md\tdocs/archive/legacy.md',
    'C75\ta.ts\tb.ts',
    'T\tlink',
    '',
  ].join('\n')
  const files = parseNameStatus(raw)
  eq(files.length, 6, '6 个文件都解析出来')
  eq(files[0], { path: 'docs/logo.png', status: 'A' }, '新增：单个路径 + 首字母状态')
  eq(files[3], { path: 'docs/archive/legacy.md', status: 'R', from: 'docs/legacy.md' }, '重命名：path 取**新**路径，旧路径进 from')
  eq(files[4], { path: 'b.ts', status: 'C', from: 'a.ts' }, '复制：同重命名')
  ok(!files.some((file) => file.status.length > 1), '状态码里的相似度分数被截掉了（没有 R100）')
  ok(files.every((file) => file.path !== ''), '没有空路径')
}
{
  // 合并提交那种"什么都不输出"、以及空行/垃圾行都不能炸。
  eq(parseNameStatus(''), [], '空输入 → 空列表')
  eq(parseNameStatus('\n\n'), [], '只有空行 → 空列表')
  eq(parseNameStatus('M'), [], '只有状态没有路径 → 丢掉（不是崩）')
  eq(parseNameStatus('R100\told.md'), [], '重命名只有一个路径 → 丢掉（宁可少一条，不要错一条）')
}

// ══════════════════════════════════════════════════════════════════
console.log('\n── 拼块补丁 ──')
{
  const parsed = parseUnifiedDiff(TWO_HUNKS)
  const patch = buildHunkPatch(parsed, parsed.hunks[1], 'src/app.ts')
  ok(patch.startsWith('diff --git a/src/app.ts b/src/app.ts\n'), '补丁以 diff --git 开头（原样用文件头）')
  ok(patch.includes('--- a/src/app.ts'), '带 --- 行')
  ok(patch.includes('+++ b/src/app.ts'), '带 +++ 行')
  ok(patch.includes('@@ -10,3 +11,3 @@'), '只带第二块的块头')
  ok(!patch.includes('const b = 2'), '**没有**把第一块的行混进来')
  ok(patch.includes('-const y = 2'), '第二块的删除行在')
  ok(patch.endsWith('\n'), '以换行结尾（git apply 要求）')
}
{
  // 没有原文头部时自己拼：这是"服务端只回给我们 hunk 文本"的兜底路径。
  const parsed = parseUnifiedDiff('@@ -1 +1 @@\n-a\n+b\n')
  const patch = buildHunkPatch(parsed, parsed.hunks[0], 'notes/todo.md')
  ok(patch.startsWith('diff --git a/notes/todo.md b/notes/todo.md\n'), '自己拼出 diff --git')
  ok(patch.includes('--- a/notes/todo.md') && patch.includes('+++ b/notes/todo.md'), '自己拼出 --- / +++')
  ok(patch.includes('@@ -1 +1 @@'), '块头在')
}
{
  // 新增文件（`--- /dev/null`）：路径前**不能**再加 `a/`，否则 git 找不到。
  const added = [
    'diff --git a/new.txt b/new.txt',
    'new file mode 100644',
    'index 0000000..1111111',
    '--- /dev/null',
    '+++ b/new.txt',
    '@@ -0,0 +1 @@',
    '+hello',
    '',
  ].join('\n')
  const parsed = parseUnifiedDiff(added)
  const patch = buildHunkPatch(parsed, parsed.hunks[0], 'new.txt')
  ok(patch.includes('--- /dev/null'), '新增文件保留 /dev/null')
  ok(!patch.includes('a//dev/null'), '没有把 /dev/null 拼成 a//dev/null')
}

// ══════════════════════════════════════════════════════════════════
// `git show --name-status` 的解析（提交图里展开一条提交时的文件列表）。
//
// 这块的坑全在**形状**上：普通改动是一个路径，重命名/复制是**两个**路径，
// 状态码还带相似度分数（`R100`）。解析错了不会报错，只会把"新路径"显示成
// 一个不存在的旧名字、或者把 `R100` 当成文件状态画出来。
{
  const raw = [
    'A\tdocs/logo.png',
    'M\tsrc/app.ts',
    'D\told.txt',
    'R100\tdocs/legacy.md\tdocs/archive/legacy.md',
    'C75\ta.ts\tb.ts',
    'T\tlink',
    '',
  ].join('\n')
  const files = parseNameStatus(raw)
  eq(files.length, 6, '6 个文件都解析出来')
  eq(files[0], { path: 'docs/logo.png', status: 'A' }, '新增：单个路径 + 首字母状态')
  eq(files[3], { path: 'docs/archive/legacy.md', status: 'R', from: 'docs/legacy.md' }, '重命名：path 取**新**路径，旧路径进 from')
  eq(files[4], { path: 'b.ts', status: 'C', from: 'a.ts' }, '复制：同重命名')
  ok(!files.some((file) => file.status.length > 1), '状态码里的相似度分数被截掉了（没有 R100）')
  ok(files.every((file) => file.path !== ''), '没有空路径')
}
{
  // 合并提交那种"什么都不输出"、以及空行/垃圾行都不能炸。
  eq(parseNameStatus(''), [], '空输入 → 空列表')
  eq(parseNameStatus('\n\n'), [], '只有空行 → 空列表')
  eq(parseNameStatus('M'), [], '只有状态没有路径 → 丢掉（不是崩）')
  eq(parseNameStatus('R100\told.md'), [], '重命名只有一个路径 → 丢掉（宁可少一条，不要错一条）')
}

// ══════════════════════════════════════════════════════════════════
console.log(
  failed === 0
    ? `\n全部通过（${passed} 项断言）`
    : `\n${passed} 项通过，${failed} 项失败`,
)
process.exit(failed === 0 ? 0 : 1)
