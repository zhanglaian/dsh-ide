# Spring Boot 默认用 java + classpath 启动，mvn 只做构建期工具

2026-11-16 决定：`@SpringBootApplication` 的 gutter 与新建配置默认生成 `via:'java'` 的运行配置；宿主用 `mvn dependency:build-classpath`（结果可缓存）解析 classpath，再用 `java` 起进程。`mvn spring-boot:run` 降级为配置里的显式「兜底模式」。热更新 v1 的边界：方法体级 JDI `redefineClasses`；结构变化走 `spring-boot-devtools` 重启；没有 devtools 时整进程重启，界面必须明示「已重启」，不许假装换类成功。JBR 增强重定义与 JRebel 保留为高级开关。

## Considered Options

- **继续默认 `mvn spring-boot:run`**：启动被 Maven 插件绑死，热更新与调试都接不上。
- **完全禁止 mvn**：classpath 解析没有可靠的替代。
- **java 默认 + mvn 兜底（采纳）**：与 IDEA 的 Spring Boot 运行配置行为一致。

## Consequences

- classpath 解析成为启动关键路径：首次启动变慢，之后走缓存。
- Maven 仍会出现在编译与依赖解析里，但不再出现在「运行应用」的命令里。
- 端口预检、JDK 版本等前置条件改由项目配置提供。
