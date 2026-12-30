/**
 * **Java 锚点 → 运行配置**（票 12 从 `dsh-ide-runs` 搬进 lang-java；票 10 改走
 * 构建端口）。
 *
 * 核心只做「读磁盘文件文本 → 按 want/matches 找 provider → 调 materialize → 填
 * id/落盘」；Java 的主类识别与「这个文件属于哪个构建单元」在插件里。**票 10 起
 * 后者不再自己读构建文件** —— 只经宿主给的 `JvmBuildPort.unitForFile` 回答。
 *
 * ## 纯函数 + 外部事实注入
 *
 * 不碰 cordis、不读 fs：磁盘文本与构建端口都由参数传进来，`test/materialize.test.mjs`
 * 用假端口跑「同样的锚点产生同样的配置」对照。
 *
 * ## 没有构建端口时
 *
 * - 普通 main → 单文件直跑（`via: 'source'`，ADR-0012 的 scratch file 路径）；
 * - Spring Boot → 拒绝并说清"需要构建系统提供 classpath"（它不可能凭空起）。
 */
import type {
  AnchorMaterializeInput,
  AnchorMaterializeResult,
  LaunchAnchorRequest,
  LaunchConfig,
  LaunchStep,
} from './contracts.js'
import type { BuildToolContext, BuildUnit } from './contracts.js'
import { javaRunAnchors } from './anchors.js'

/**
 * 调锚点端口时用的 `BuildToolContext`。
 *
 * 契约目前只把**窄端口**交给锚点（`AnchorMaterializeInput.build`），上下文由调用方
 * 按本次锚点的事实构造：root / platform 来自输入；env / toolchain / signal / log
 * 用最小实现（构建端口的 `unitForFile` 只读 root）。
 * 将来适配器在 `unitForFile` 里需要更多事实时，把 `BuildToolContext` 也放进
 * `AnchorMaterializeInput`（ADR-0018 第 4 条的完整口径）即可，本函数是唯一落点。
 * @param input - 锚点输入。
 * @returns 构建工具调用上下文。
 */
function anchorBuildContextOf(input: AnchorMaterializeInput): BuildToolContext {
  return {
    root: input.root,
    platform: input.platform,
    env: {},
    toolchain: {
      async resolve() {
        // 锚点阶段只回答「文件属于哪个构建单元」，不需要解析可执行文件。
        return undefined
      },
    },
    signal: new AbortController().signal,
    log: () => undefined,
  }
}

/**
 * 问构建端口「这个文件属于哪个构建单元」。
 *
 * 端口缺失 = 工作区没有构建工具认领；端口抛错只影响这一次锚点（按"没有单元"
 * 降级，不让 gutter 点击变成 500）。
 * @param input - 锚点输入。
 * @returns 构建单元；没有端口 / 未命中时 undefined。
 */
async function unitOfAnchor(input: AnchorMaterializeInput): Promise<BuildUnit | undefined> {
  if (input.build === undefined) return undefined
  try {
    return await input.build.unitForFile(anchorBuildContextOf(input), input.file)
  } catch {
    return undefined
  }
}

/** 造配置需要的外部事实（本模块内）。 */
interface JavaAnchorFacts {
  readonly text: string
  /**
   * 文件所属的构建单元（`BuildUnit.dir` 就是运行配置的 module）。
   *
   * ★ undefined = 没有构建工具、或端口说这个文件不属于任何单元：普通 main 走
   *   单文件直跑，Spring Boot 明确拒绝（见 `javaConfig`）。
   */
  readonly unit: BuildUnit | undefined
  readonly now: number
}

/** 一次 materialize 的结果。 */
type JavaMaterializeResult = AnchorMaterializeResult

/** 客户端请求（同 shared 的 `LaunchAnchorRequest`，want 固定 java）。 */
type JavaAnchorRequest = LaunchAnchorRequest

/**
 * Java 锚点 → 配置。
 *
 * 两种模板：类上有 `@SpringBootApplication` → `spring-boot`，否则 → `java-application`；
 * 两者默认都走 `via: 'java'`（宿主解析 classpath，能热更新/调试；ADR-0002）。
 * @param request - 客户端请求。
 * @param facts - 外部事实。
 * @returns 结果。
 */
function javaConfig(request: JavaAnchorRequest, facts: JavaAnchorFacts): JavaMaterializeResult {
  const anchors = javaRunAnchors(request.file, facts.text)
  const anchor = anchors[0]
  if (anchor === undefined) {
    return { ok: false, reason: `${request.file} has no runnable entry (no main method, no @SpringBootApplication)` }
  }
  const mainClass = anchor.mainClass
  if (mainClass === undefined) {
    return { ok: false, reason: `could not determine the main class of ${request.file}` }
  }

  const springBoot = anchor.springBoot === true
  const simpleName = mainClass.split('.').pop() ?? mainClass
  const stamp = new Date(facts.now).toISOString()
  const unit = facts.unit

  /*
   * ── 没有构建单元：单文件直跑（ADR-0012）─────────────────────────────
   *
   * 没有构建工具的工作区没有 classpath、没有可编译的东西。`via: 'source'` 让
   * JDK 11+ 的 `java Foo.java` 直接把源码跑起来（IDEA 的 scratch file 等价物）。
   *
   * Spring Boot 应用不在此列：它的 classpath 只能由构建系统提供，所以明确拒绝
   * 并说清原因。构建端口存在、但端口说"这个文件不属于任何单元"时按同一规则处理
   * —— 宁可给一条可读原因，也不建一条注定跑不起来的配置。
   */
  if (unit === undefined) {
    if (springBoot) {
      return {
        ok: false,
        reason:
          `Cannot resolve a build unit for "${request.file}": a Spring Boot application needs build-system ` +
          'support to resolve its classpath. Add the project to a supported build system ' +
          '(or open the module that declares it) before running it.',
      }
    }
    const run: LaunchStep = {
      via: 'source',
      // 可执行文件路径来自工作区工具链，启动时才算（`resolveArgv`）。
      argv: [],
      display: `java ${request.file}`,
    }
    return {
      ok: true,
      config: {
        id: '',
        name: simpleName,
        kind: 'java-application',
        origin: 'gutter',
        anchor: { file: request.file.replaceAll('\\', '/'), mainClass, line: anchor.line },
        cwd: '',
        run,
        programArgs: [],
        vmArgs: [],
        env: {},
        port: { mode: 'auto' },
        maxInstances: 1,
        createdAt: stamp,
        updatedAt: stamp,
      },
    }
  }

  // 构建单元目录就是运行配置的 module（空串 = 根单元，不加 -pl 等价物）。
  const module = unit.dir.replaceAll('\\', '/').replace(/^\/+|\/+$/g, '')

  // ★ ADR-0002：Spring Boot **也**默认走 `via: 'java'`（宿主解析 classpath）。
  //   构建工具的 run goal 降级成运行配置里的显式「兜底模式」（fallback），
  //   由构建适配器的运行贡献（`LaunchViaRegistration.fallbackArguments`）生成
  //   argv（票 13）。
  const run: LaunchStep = {
    via: 'java',
    argv: [],
    ...(module === '' ? {} : { module }),
    display: `java -cp <${module === '' ? 'classpath' : `${module} classpath`}> ${mainClass}`,
  }

  return {
    ok: true,
    config: {
      id: '',
      name: simpleName,
      kind: springBoot ? 'spring-boot' : 'java-application',
      origin: 'gutter',
      anchor: { file: request.file.replaceAll('\\', '/'), mainClass, line: anchor.line },
      cwd: '',
      run,
      programArgs: [],
      vmArgs: [],
      env: {},
      port: { mode: 'auto' },
      maxInstances: 1,
      createdAt: stamp,
      updatedAt: stamp,
    },
  }
}

/**
 * Java 锚点 → 运行配置（宿主侧 materialize 钩子）。
 *
 * @param input - 宿主读好的磁盘文本 + 平台/时间 + 构建端口（可选）。
 * @returns 配置或可读失败原因。
 */
export async function materializeJavaAnchor(input: AnchorMaterializeInput): Promise<AnchorMaterializeResult> {
  const unit = await unitOfAnchor(input)
  const request: JavaAnchorRequest = {
    file: input.file,
    want: 'java',
    ...(input.mainClass === undefined ? {} : { mainClass: input.mainClass }),
    ...(input.script === undefined ? {} : { script: input.script }),
  }
  return javaConfig(request, {
    text: input.text,
    unit,
    now: input.now,
  })
}
