# boot-shop（Spring Boot 多模块夹具）

`.fixtures/boot-shop` 是启动管理 / dev loop 的验收夹具：聚合根 + 1 个库模块
（`common`）+ 4 个 Spring Boot 应用（`user-service` / `order-service` /
`pay-service` / `stock-service`）。日常用来验证「发现可运行目标 / 运行配置 /
运行实例 / 热更新」这条链路。

> `mvnw` 是简化版（只找现成的 Maven，不下载发行包）；本机跑测试直接用
> `JAVA_HOME` 的 JDK 21 + PATH 上的 `mvn`。
>
> `.gitignore` 只忽略 **boot-shop** 的 `target/`（`cloud-shop` 里的 `target/`
> 是故意留的诱饵，别搞混）。

## 真机热更新 e2e

链路（票 11 / task-13）：

```
启动（普通运行：java @argfile，带 onjcmd=y 预装 JDWP，不监听、不挂起）
  → 开启热更新（attach：jcmd VM.start_java_debugging + JDI 通道）
  → 改一个方法体 → 保存 → 只编译 user-service → JDI redefine 生效
  → /whoami 行为变化，进程 pid 不变
  → 关闭热更新（detach：只摘 watcher，进程照跑）
  → 再改一次：不编译、不重载
  → 停进程：pid / web 端口 / JDWP 端口全部释放
```

脚本：**`test/boot-shop-hot-reload.e2e.test.mjs`**（根级测试链，`node:test` 格式）。

### 怎么跑

```bash
# 1) 单独跑（先有构建产物；根级 `pnpm test` 会先构建各包）
pnpm --filter @zhangzhian/dsh-ide-lang-java build
node --test test/boot-shop-hot-reload.e2e.test.mjs

# 2) 跟着根级测试链一起跑（该文件被 `node --test test/*.test.mjs` 自动捡到）
pnpm test
```

### 环境要求（不满足会打印明确 SKIP 原因，不会假绿）

| 条件 | 不满足时 |
| --- | --- |
| Windows | `SKIP ... verified on Windows only (this host is <platform>)` |
| 完整 JDK 21+（含 `jdk.attach` / `jdk.jdwp.agent` / `jdk.jdi`，`bin/jdwp.dll` 存在） | `SKIP ... no full JDK / JDK too old / missing module(s) / no JDWP agent library` |
| `mvn` 在 PATH（`mvn -v` 可跑） | `SKIP ... Maven is not available on PATH` |
| `.fixtures/boot-shop` 存在，且 `packages/languages/dsh-ide-lang-java/lib/` 已构建 | `SKIP ... fixture missing / lib is not built` |
| 本地 Maven 仓库有 boot-shop 依赖（所有 Maven 命令带 `-o`，离线优先） | 首次构建失败时 `SKIP ... bootstrap compile failed` 并附 Maven 输出 |

### 断言项（全部来自真机事实，不读实现里的布尔量）

1. 启动方式是 `java @argfile`（ADR-0007），argfile 里有 `onjcmd=y` 且端口定死；
2. 应用真的起来：HTTP `GET /whoami` 返回 `hello user-service`；
3. attach 成功：`jdwp start` 是本次打开的（`already=false` 日志），
   且再调一次 `jcmd VM.start_java_debugging` 报 `Debugging is already active` +
   `Address : 127.0.0.1:<port>`（说明 JDWP 监听真的开了）；
4. 改方法体保存后：dev 状态出现 `lastReload.kind === 'hot-reloaded'`、
   `lastCompile.ok === true`、class 文件字节真的变了；
5. 行为生效：`/whoami` 变成 `hello user-service [e2e v2]`；
6. **进程不重启**：pid 前后一致、`startRun` 只被调用过一次（没有整进程重启兜底）；
7. detach 只摘 watcher：进程仍活着；之后再改一次源码 → class 指纹不变、
   没有新的编译日志、`/whoami` 仍是 v2；
8. 清理：源文件恢复 v1，pid 消失，web 端口与 JDWP 端口都不再监听。

### 实现备注

- 测试自己实现了一个**最小但真实**的 `DevRuntimeHost`（真 spawn java/mvn/javac/jcmd、
  真 `fs.watch` 监听、真端口探测、真日志收集），不经过 DSH 运行实例注册表 ——
  e2e 只测语言插件（`packages/languages/dsh-ide-lang-java`）这一侧的热更新链路。
- 脚本会临时改 `user-service/src/main/java/com/shop/user/UserServiceApplication.java`
  的 `whoami()` 方法体（只改方法体，JDI 能就地替换），**结束/失败都会恢复成 v1**；
  中途崩溃也没关系，下次运行开头会先把源码归一化成 v1。
- 每次运行都会写 `user-service/target/`（已被 gitignore），并通过 `-DskipTests`
  的 `mvn -o ... compile` 保证编译产物和源码一致。
- 实测耗时（本机 JDK 21 / Maven 3.9.8 / Windows）：

  ```
  prepare=2358ms start=2399ms boot=1971ms attach=184ms reload=2947ms total=14793ms
  ```
