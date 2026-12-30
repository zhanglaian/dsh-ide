/**
 * 测试用的**假构建工具**（票 08）：证明核心只靠 `BuildToolContribution` 契约就能
 * 解析工作区、投影窄端口、取项目模型 / classpath / 编译结果，不需要为某个具体
 * 构建工具在核心加分支。
 *
 * 形状与真实插件完全相同（`id` / `buildFiles` / `detect` / `projectModel` /
 * `unitForFile` / `classpath` / `compile` / `lspSettings`），注册一律走真实
 * `BuildToolRegistry.register(...)`。这里额外挂一个 `calls` 计数器（不属于契约，
 * 核心看不见）供验收断言「真正被调用的是端口成员」。
 */

/**
 * 根构建单元：源根 / 输出目录 / 资源目录**故意带重复项**，用于验证共享契约里的
 * 派生函数（`unitsOf` / `outputDirsOf` / `resourceDirsOf`）会去重且保序。
 */
export const ROOT_UNIT = {
  id: 'fake-root',
  dir: '',
  name: 'Fake project',
  kind: 'project',
  sourceRoots: ['src', 'src', 'generated/src'],
  outputDirs: ['out', 'out', 'build/out'],
  resourceDirs: ['res', 'res'],
}

/**
 * 造一份完整的假构建工具贡献。
 *
 * @param {object} [overrides] - 覆盖字段（例如 `id` / `buildFiles` / `detect`）；
 *   覆盖了哪个成员，该成员就不再走默认实现、也不再计数。
 * @returns {object} `BuildToolContribution` 形状的对象，另带 `calls` 调用计数
 *   （`detect` / `projectModel` / `unitForFile` / `classpath` / `compile` /
 *   `lspSettings`，以及最近一次 `detect` 拿到的上下文 `lastContext`）。
 */
export function createFakeBuildTool(overrides = {}) {
  const calls = {
    detect: 0,
    projectModel: 0,
    unitForFile: 0,
    classpath: 0,
    compile: 0,
    lspSettings: 0,
    lastContext: undefined,
  }
  const contribution = {
    id: 'fake-build',
    label: 'Fake build tool',
    buildFiles: ['fake.build'],
    async detect(ctx) {
      calls.detect += 1
      calls.lastContext = ctx
      return true
    },
    async projectModel() {
      calls.projectModel += 1
      return { units: [ROOT_UNIT], warnings: [] }
    },
    async unitForFile(_ctx, file) {
      calls.unitForFile += 1
      // 只认 `src/` 前缀：其余文件「不属于任何构建单元」是合法状态。
      return file.startsWith('src/') ? ROOT_UNIT : undefined
    },
    async classpath() {
      calls.classpath += 1
      return { entries: ['fake-lib/fake.jar', 'fake-lib/fake-api.jar'], warnings: [] }
    },
    async compile() {
      calls.compile += 1
      return { ok: true, ms: 3, output: 'fake compile ok' }
    },
    async lspSettings() {
      calls.lspSettings += 1
      return { fakeBuildSettings: true }
    },
    calls,
  }
  return Object.assign(contribution, overrides)
}
