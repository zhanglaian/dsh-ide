/**
 * **init script 形状**（票 03）：模型任务不解析依赖、依赖任务按 `-P` 取目标。
 *
 * 为什么是源码级断言而不是跑真 Gradle：单测不碰网络/真构建（硬规则）。脚本里的
 * 两个最容易退化、又最贵的地方在这里钉住：
 * 1. 模型任务只收集 `projectsEvaluated` 的事实（**不解析依赖** —— 否则打开面板
 *    就会触发依赖下载，几十秒起步）；
 * 2. 依赖任务真的走 `extendsFrom` 闭包（否则 `compileClasspath` 的声明依赖是空的）。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

const { gradleInitScript, GRADLE_DEPS_MARKER, GRADLE_MODEL_MARKER, GRADLE_WARN_MARKER } = await import(
  '../lib/build/gradle/init-script.js'
)

/** 脚本里「模型任务」的 body（从注册 dshGradleModel 到注册 dshGradleDeps，再截掉收尾大括号）。 */
function modelTaskBody(script) {
  const start = script.indexOf("root.tasks.register('dshGradleModel')")
  const end = script.indexOf("root.tasks.register('dshGradleDeps')")
  assert.notEqual(start, -1, '没有注册 dshGradleModel')
  assert.notEqual(end, -1, '没有注册 dshGradleDeps')
  assert.ok(start < end, 'dshGradleModel 必须在 dshGradleDeps 之前注册')
  return script.slice(start, end)
}

const SCRIPT = gradleInitScript()

test('★ 三个标记行前缀与解析侧完全一致（两边写错就是"永远无输出"）', () => {
  assert.equal(GRADLE_MODEL_MARKER, 'DSH_GRADLE_MODEL:')
  assert.equal(GRADLE_DEPS_MARKER, 'DSH_GRADLE_DEPS:')
  assert.equal(GRADLE_WARN_MARKER, 'DSH_GRADLE_WARN:')
  for (const marker of [GRADLE_MODEL_MARKER, GRADLE_DEPS_MARKER, GRADLE_WARN_MARKER]) {
    assert.ok(SCRIPT.includes(marker), `脚本里没有打印 ${marker}`)
  }
})

test('★ 收集发生在 gradle.projectsEvaluated（任务图还没定型，根任务才注册得上）', () => {
  assert.match(SCRIPT, /gradle\.projectsEvaluated\s*\{/u)
  assert.match(SCRIPT, /root\.allprojects\.each/u, '要覆盖根项目 + 全部 include 的子项目')
})

test('★ 工作区相对目录在 Gradle 侧算（宿主 root 可能是符号链接）', () => {
  assert.match(SCRIPT, /root\.rootDir/u, '要用 Gradle 自己的 rootDir 作为相对路径基准')
  assert.match(SCRIPT, /relativize/u)
})

test('★ 模型带上实际构建文件：Gradle 自己的 project.buildFile（Kotlin DSL 工程不再靠猜）', () => {
  assert.match(SCRIPT, /project\.buildFile/u, '构建文件要从 Gradle 项目对象拿')
  assert.match(SCRIPT, /buildFile\.isFile\(\)/u, '不存在的构建文件不要报给面板')
  assert.match(SCRIPT, /buildFile: buildFilePath/u, '模型负载要有 buildFile 字段')
})

test('★ 模型任务不做依赖解析（打开面板不该触发下载）', () => {
  const body = modelTaskBody(SCRIPT)
  for (const forbidden of ['resolvedConfiguration', 'lenientConfiguration', 'artifacts', 'incoming']) {
    assert.ok(!body.includes(forbidden), `dshGradleModel 里出现了 ${forbidden} —— 模型任务必须只收集事实`)
  }
  assert.match(body, /DSH_GRADLE_MODEL:/u, '模型任务要打印标记行')
})

test('★ 依赖任务：-PdshProject / -PdshConfiguration 定位目标，按 resolutionResult 铺依赖树', () => {
  assert.match(SCRIPT, /dshProject/u)
  assert.match(SCRIPT, /dshConfiguration/u)
  assert.match(SCRIPT, /\.resolutionResult\.root/u, '依赖树来自 Gradle 的 resolutionResult（IDEA 形状）')
  assert.match(SCRIPT, /\.moduleVersion/u, '组件版本取 selected.moduleVersion')
  assert.match(SCRIPT, /ModuleComponentSelector/u, 'requested 版本从 selector 取（ModuleComponentSelector 给纯版本号）')
  assert.match(SCRIPT, /duplicate/u, '重复出现的模块要标 duplicate（Gradle / IDEA 的 (*)）')
  assert.match(SCRIPT, /UnresolvedDependencyResult/u, '解析不了的依赖要变成 unresolved 节点 + 告警行')
  assert.match(SCRIPT, /truncated/u, '超过上限要置 truncated')
  assert.match(SCRIPT, /DSH_GRADLE_DEPS:/u)
  assert.match(SCRIPT, /DSH_GRADLE_WARN:/u)
})

test('★ 输出编码：JSON → base64 单行（面板按行前缀切，不能带换行）', () => {
  assert.match(SCRIPT, /JsonOutput\.toJson/u, '用 Groovy 自带 JSON（不引第三方）')
  assert.match(SCRIPT, /encodeBase64\(\)/u)
})

test('★ 解析任务（Reload 的「检查并下载依赖」）：解析四个 classpath、失败收成告警', () => {
  assert.match(SCRIPT, /dshGradleResolve/u, '要有 dshGradleResolve 任务')
  assert.match(SCRIPT, /compileClasspath.*runtimeClasspath.*testCompileClasspath.*testRuntimeClasspath/u, '四个 IDEA classpath 都要解析')
  assert.match(SCRIPT, /configuration\.files/u, '用 configuration.files 触发构件下载')
  assert.match(SCRIPT, /gradle\.resolve-failed/u, '单个 configuration 失败要变成可读告警，不中断整次刷新')
})
