# 启动前的「构建单元解析」与单文件运行

2026-11-19 决定：运行配置在启动前要不要编译，**由「这个文件属于哪个构建单元」决定，不由构建工具的存在决定**。工作区根没有 `pom.xml` 时，Java 锚点不再产出 `via: 'java'` 的配置，而是产出 `via: 'source'`（`java Foo.java`，JDK 11+ 单文件源码启动）；Spring Boot 应用仍然拒绝，并说清它需要 pom 才能解析 classpath。

## 为什么

线上症状：在没有 `pom.xml` 的目录里对一个 `public static void main` 文件点 ▶，启动报

```
Compile failed after falling back from -pl (selection=-f, cwd=…, command=mvn -q -o -f …\pom.xml … compile):
POM file "…\pom.xml" specified with the -f/--file command-line argument does not exist
```

链路是三段拼出来的：

1. `readMavenModules` 在**没有 pom** 时也返回一个根模块（模块树要显示聚合根），于是 `moduleOf` 永远命中 `''`；
2. 锚点 provider 因此建出 `via: 'java'`、`module: ''` 的配置，启动前的按需编译判定「要编译」；
3. `mvn -pl .` 失败 → `decideCompileRetry` 降级 `-f <根>/pom.xml` → 也不存在。

**核心错误是层错了**：这是一个「配置层」的事实（这个文件没有构建体系），却被报成了「构建层」的失败（Maven 说 pom 不存在）。IDEA 的做法是把两者分开：`RunConfigurationProducer` 在点 ▶ 时就解析「文件 → 模块」，解析不到就不生成配置（`Cannot determine module for file`）；它的 Build 是 IDE 自己的编译器，不会因为「没有 pom」去跑 `mvn compile`。

## 决定

### 1. 构建单元解析是配置层的事

- 新增 `hasMavenProject(fs, root)`（`shared/src/maven.ts`），与 `readMavenModules` **刻意分开**：后者的根模块兜底只服务模块树，不能拿来判断"能不能跑"。
- `materializeJavaAnchor` 先问这一句，再决定走 Maven 还是单文件。

### 2. 没有构建体系 → 单文件运行（`via: 'source'`）

- `via: 'source'` 由 **core** 注册（`runs/src/language/builtin.ts`）：策略本身与语言无关（"把源码文件交给本语言的运行时"），argv 的形状才是语言的事；via id 全局唯一，若由 lang-java 注册，lang-node 就抢不到同一个 id。
- 新增 `LaunchViaRegistration.argvAtLaunch`：声明「这个策略的 argv 启动时才算，配置里允许为空」。它与 `mode: 'dev'` 的区别是**不需要 dev loop**（不编译、不热更新）。
- 新增 `RunTypeRegistration.resolveArgv`：由运行配置模板在启动时补齐 argv（`java` 的绝对路径来自工作区工具链，建配置时拿不到）。核心在 `launchRun` 里、`buildLaunch` 之前调用它，`buildLaunch` 保持纯函数。
- `validateLaunchConfig` 对声明了 `argvAtLaunch` 的 via 放行空 argv（其余 spawn 策略仍然要求命令）。

### 3. 没有构建体系时，dev/热更新直接拒绝

`JvmDevLoop.start` / `startPlain` 在 `cachedPlan`（会用 Maven 解析 classpath）之前检查 `hasMavenProject`，没有 pom 就返回可读原因。这同时兜住了**已经存下来的**旧配置（`via: 'java'` + 无 pom）。

### 4. 主类认 `public class`，不认文件名

`shared/src/anchors.ts` 的 `classNames` 改为：文件里 `public` 的那个顶层类型 > 文件名 > 扫声明。`demo.java` 里是 `public class Demo2` 时，主类必须是 `Demo2` —— 文件名优先会让启动变成 `ClassNotFoundException: demo`。

### 5.（2026-11-22 补充）单文件也能调试

真机反馈（B7-08 修好之后）：无构建工具的工作区从 `via:'java'` 自愈成 `via:'source'`
后，「调试」按钮变灰 —— 能跑不能调试。IDEA 的 scratch 文件是可调试的，单文件没有
理由不能。

决定：

- 调试能力不再只认 dev 类执行策略：**spawn 策略 + 模板声明 `debuggable` +
  命令行启动时才算（`argvAtLaunch`）** 时 `capability.debug` 也可用。热更新
  （`capability.dev`）仍然只认 dev 策略 + dev loop。
- `RunArgvInput` 增加 `mode: 'run' | 'debug'` 与 `debugPort`：端口由**宿主**选
  （`findFreePort`，`address=0` 拿不回真实端口），插件只负责把 JDWP 参数拼进
  argv。`java-application` 声明 `debuggable: true`，`resolveJavaSourceArgv` 在
  `mode === 'debug'` 时拼 `-agentlib:jdwp=…suspend=y`。
- 宿主把 spawn 调试的目标（runId / 端口 / 源码目录）登记在 `spawnDebugTargets`，
  `debugAttach` 与自动 attach 和 dev 调试共用同一套 `DebugSession`；`suspend=y`
  的 JVM 在 attach 后由宿主装好已记录断点再放行。客户端在调试启动成功后自己
  调 `attachDebug()` 开 `debugEvents` 流（宿主 auto-attach 只负责放行 JVM，不负责
  前端状态）；run 落定即收会话与 JDI 桥。
- `DebugSession` 的源码映射增加「模块目录直接是源码根」这条候选，单文件栈帧
  才能跳回 `demo.java`。

已知边界：单文件调试是 `suspend=y` + 宿主内存里的端口，**宿主重启后无法重新
attach**（dev 有 `record.dev.jdwpPort` 恢复链）；重新点「调试」即可。

## Consequences

- **存储兼容**：`via` 早就是开放字符串（`store.ts` 的 `z.string().min(1)`），`source` 不需要改 schema；旧配置照常 revive。
- **行为兼容**：有 pom 的工作区一个字节不变（`via: 'java'`、`-pl` / `-f` 兜底、dev loop 全部照旧）。
- **已知取舍**：`dsh-devtools-runs` 的客户端 `dev-capability.ts` 对**尚未建配置**的锚点仍然猜 `via: 'java'`（gutter 菜单可能显示"热更新"），实际配置是 `source` 时热更新入口会隐藏。单文件不热更新是正确行为，这里只是入口可见性的一次多余展示，见 `.scratch/launch-prepare/issues/02`。
  > **修订（2026-11-19）**：本条已被 ADR-0014 取代。能力不再由客户端按 `via` 猜，而是宿主在启动归一化之后解析并随配置契约下发；gutter 菜单也只剩运行 / 调试 / 打开运行配置三项，热更新入口整体挪到运行实例的会话视图工具栏（`.scratch/hot-reload-ux/`）。「尚未建配置的锚点」仍沿用乐观判断（`anchorKind === 'java'`），但配置一旦建出即以宿主能力为准。
- **工具链口径**：`resolveArgv` 拿到的是 `DevToolchain`（`runtime` / `compiler` / `buildTool` / `env`），core 目前把 `runtime` 解析成 JVM 的 `java`。非 JVM 语言插件在自己那一侧解析 `node` / `python`，直到"按语言解析工具链"落地（同批遗留）。
- **下一步（不在本 ADR）**：把「启动前准备」提成 `RunPreparationRegistration`（IDEA 的 `BeforeRunTask`），让 Node 的 `npm ci`、Python 的 `pip install` 各填各的。规范与验收写在 `.scratch/launch-prepare/`，等第二个语言插件出现再做 —— 现在只有一个 adapter，抽象出来是假接缝。
  > **修订（2026-11-19）**：用户要求关闭挂起的票，这个契约已提前落地（core 的
  > `preparations` + Java 的 `jvm-build`，Java 两份编译收成一份）。「只有一个
  > adapter 不抽接缝」的原判断仍然成立，本轮是**按已有规范兑现**而不是发现了
  > 第二个 adapter；偏差与未接的 dev 分支见 `.scratch/launch-prepare/spec.md`。

## 实现

| 位置 | 内容 |
| --- | --- |
| `shared/src/maven.ts` | `hasMavenProject`（与 `readMavenModules` 的根模块兜底分开） |
| `shared/src/anchors.ts` | `classNames` 优先 `public class` |
| `shared/src/language.ts` | `LaunchViaRegistration.argvAtLaunch`、`RunTypeRegistration.resolveArgv`、`RunArgvInput` / `LaunchArgvResolution` |
| `runs/src/language/builtin.ts` | 注册 `source` via（`argvAtLaunch: true`） |
| `runs/src/launch/validate.ts` | 放行 `argvAtLaunch` 的空 argv |
| `runs/src/service.ts` | `resolveLaunchCommand`（启动时补齐 argv）+ `workspaceDevToolchain`（与 dev loop 共用一份工具链解析） |
| `lang-java/src/materialize.ts` | 无 pom → `via: 'source'`；Spring Boot 无 pom → 可读拒绝 |
| `lang-java/src/source-launch.ts` | `resolveJavaSourceArgv`（`java [vmArgs] [编码] [JDWP] <绝对路径> [programArgs]`；`mode:'debug'` 时拼 `suspend=y`） |
| `lang-java/src/capabilities.ts` | `java-application` 的 `resolveArgv` + `augmentArguments` + `debuggable` |
| `runs/src/launch/capability.ts` | spawn + `debuggable` + `argvAtLaunch` → `debug` 可用（`dev` 仍不可用） |
| `runs/src/service.ts` | spawn 调试：选端口 → 交给 `resolveArgv` → 登记 `spawnDebugTargets` → 自动 attach |
| `runs/src/debug/session.ts` | 源码映射支持「模块目录就是源码根」（单文件栈帧）；目标 VM 断开时 dispose JDI 桥 |
| `runs/src/client/run-launch.ts` | 调试启动成功后 `openDebugPane()` + `attachDebug()`（客户端事件流） |
| `lang-java/src/dev/loop.ts` | `start` / `startPlain` 的无 pom 守卫 |
