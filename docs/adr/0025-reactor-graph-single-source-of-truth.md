# dev classpath 由工作区 reactor 图派生，`dependency:tree` 退出启动路径

2026-11-24 决定：开发模式的「哪些模块用 `target/classes`」「哪些仓库 jar 该剔」两份名单，改为从**一张图**派生 —— 工作区 POM 声明出来的依赖边，从 boot 模块做运行时可达性分析（`packages/dsh-devtools-build-maven/src/build/maven/reactor-graph.ts`）。`mvn dependency:tree` 不再参与启动；`dependency:build-classpath` 只负责第三方 jar（它的结果仍按内容指纹 + reactor jar/pom stamp 缓存）。附带三条硬规则：模块在 classpath 上恰好一次（目录或 jar，不许零次）；认不出归属的 reactor jar 保留而不是剔掉；POM 声明了但最终 classpath 上没有的坐标当场告警（`classpath-missing-artifact`，替代 IDEA 的「改完 pom 自动 re-import」）。

## 背景

2026-11-14 加 Java dev 模式时，classpath 是「所有模块的 `target/classes` + 非 reactor jar」，两份名单天然相同。当天下午为了修 `ruoyi-monitor-admin` 被组件扫描的问题，把目录名单收窄成 `dependency:tree` 的闭包，但**剔 jar 仍按「工作区所有模块」**—— 两个集合从那一刻起可以不一致。之后每次事故（`TeaException`、`ruoyi-common-doc` 只剩 `META-INF/`、2026-11-24 `AbstractMapperHander.class` 打不开）都是这对集合打架的不同姿势，而 `dependency:tree` 读的是本地仓库里 install 出来的兄弟模块 POM，工作区改完依赖没 install 时它本身就会过期。

## Considered Options

- **回到「全部模块的目录」**：对称，但会重新引入组件扫描误伤，且让无关模块进 restart classloader。
- **保留 `dependency:tree` + 继续打补丁**：每次只修一个姿势，两个事实源还在。
- **工作区 reactor 图（采纳）**：与 IDEA 同构 —— 一张图派生目录和 jar，图读工作区 POM，所以「改完 pom 要先 install」这个前提消失。

## Consequences

- 启动少一次 Maven 调用（本项目实测 11.5s → 10.5s），少一份会过期的事实。
- 模块增删依赖后**不必先 `mvn install`**：只要模块有编译产物，就以目录进 classpath。
- 依赖声明写错（仓库里没有）时不再静默少类，而是启动前一条可读告警。
- 图的语义必须与 Maven 的运行时 classpath 对齐：只跟 `compile`/`runtime`/缺省 scope，`optional` 只对声明者自己生效，`<parent>` 的 `<dependencies>` 要继承，`type=pom` 不产生边。这些由 `test/reactor-graph.test.mjs` 钉住。
- 版本仲裁/冲突调解仍然只归 Maven：图不回答「哪个版本的 spring-core 赢」，只回答「谁在图上」。
