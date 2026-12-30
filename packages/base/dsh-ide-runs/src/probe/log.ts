/**
 * 日志模式识别：从输出里认出"就绪"和"注册完成"。
 *
 * ★ 只做**识别**，不做判断 —— 判定"这个 run 起来了"的逻辑在 `instance.ts`，
 * 因为就绪信号有两个来源（端口 / 日志），谁先到用谁。
 *
 * 模式表是**故意保守**的：宁可晚一点说"运行中"，也不要在一个还在初始化
 * 的服务上打出绿勾。匹配不上就走端口那条路。
 */

/** Spring Boot 标准启动行：`Started UserServiceApplication in 1.234 seconds`。 */
const SPRING_STARTED = /\bStarted\s+\S+\s+in\s+[\d.]+\s+seconds?\b/

/**
 * Spring Boot 的 Web 服务器**启动完成**行。
 *
 * 真实输出带 `(s):`：`Tomcat started on port(s): 8080 (http)`。也兼容旧写法
 * `Tomcat started on port 8080`。协议后缀 `(http)` 不是端口，不能被吞进捕获组。
 *
 * ⚠️ **不认 `Tomcat initialized with port(s): 8080`**：那一行打在 socket 真正
 * 监听之前（D7 只要求 `started on port(s)` / `started on port`）。认它会让
 * `pollPorts` 把实例提前标成 running，端口却还连不上 —— 用户看到一个"运行中"
 * 的服务打不开。
 */
const SPRING_PORT = /\b(?:Tomcat|Netty|Jetty|Undertow)\s+started\s+on\s+port(?:\(s\))?\s*:?\s*(\d+)/i

/** Node 常见的监听行：`Listening on http://localhost:5173`、`Server running at http://127.0.0.1:3000`。 */
const NODE_LISTEN = /\b(?:listening|running|server\s+started)\b[^\n]*?:(\d{2,5})\b/i

/**
 * JVM 开启 JDWP 时打印的监听行：`Listening for transport dt_socket at address: 5005`。
 *
 * 它包含 “Listening” + 冒号端口，会被 {@link NODE_LISTEN} 误认成应用服务端口；
 * 一旦认成 5005，端口注册表就会对它做 TCP 存活复验，而 JDWP 会把每次无握手连接
 * 记成 `Debugger failed to attach: handshake failed - connection prematurely closed`
 * 打到目标控制台。这里显式排除；这不是应用端口，调试端点走 `DevState.debugEndpoint`。
 */
const JDWP_TRANSPORT_LISTEN = /\bListening for transport dt_socket at address:/i

/**
 * Nacos 注册完成。
 *
 * 两种真实写法（Nacos client 的日志）：
 * - `nacos registry, DEFAULT_GROUP user-service 192.168.1.5:8081 register finished`
 * - `[REGISTER-SERVICE] public user-service registering`
 */
const NACOS_REGISTERED = /(?:\[REGISTER-SERVICE\]|\bnacos registry\b)[^\n]*\bregister(?:ed|ing|\s+finished|\s+success)?\b/i

/** Eureka 注册完成。 */
const EUREKA_REGISTERED = /\bDiscoveryClient_\S+.*\bregister(?:ed|ing)\b|\bregistering\s+service\s+with\s+eureka\b/i

/** 一眼就知道起不来的错误。 */
const ERROR_LINES: ReadonlyArray<{ readonly pattern: RegExp; readonly note: string }> = [
  { pattern: /\bAPPLICATION FAILED TO START\b/, note: 'Spring Boot failed to start' },
  { pattern: /\bWeb server failed to start\.?\s*Port (\d+) was already in use\b/i, note: 'port already in use' },
  { pattern: /\bAddress already in use\b/i, note: 'port already in use' },
  { pattern: /\bCould not resolve dependencies\b/i, note: 'missing dependency' },
  { pattern: /\bCould not find artifact\b/i, note: 'missing dependency' },
  { pattern: /\bNo plugin found for prefix\b/i, note: 'missing Maven plugin' },
  { pattern: /\bBUILD FAILURE\b/, note: 'build failed' },
  { pattern: /\bError: Cannot find module\b/, note: 'missing Node module' },
  { pattern: /\bEADDRINUSE\b/, note: 'port already in use' },
  { pattern: /\bcommand not found\b/i, note: 'command not found' },
]

/** 从一行日志里认出的事实。 */
export interface LogFacts {
  /** 出现 Spring Boot 的 `Started ... in ... seconds`。 */
  readonly started: boolean
  /** 从日志里认出的端口（Tomcat 行 / Node 监听行）。 */
  readonly port?: number
  /** 服务注册完成（Nacos / Eureka）。 */
  readonly registered: boolean
  /** 认出来的错误。 */
  readonly error?: string
}

/**
 * 扫一段日志，抽出全部事实。
 *
 * 一次扫一段而不是一行，是因为 chunk 边界可能把一行切开 —— 保守起见
 * 只在**已经完整**的行上匹配（调用方负责按 `\n` 切）。
 * @param text - 一段日志文本。
 * @returns 累积事实。
 */
export function readLogFacts(text: string): LogFacts {
  let started = false
  let registered = false
  let port: number | undefined
  let error: string | undefined

  for (const line of text.split('\n')) {
    if (line === '') continue
    if (!started && SPRING_STARTED.test(line)) started = true
    if (!registered && (NACOS_REGISTERED.test(line) || EUREKA_REGISTERED.test(line))) registered = true
    if (port === undefined) {
      const fromSpring = SPRING_PORT.exec(line)
      if (fromSpring !== null) {
        const candidate = Number(fromSpring[1])
        // 0 是随机端口占位，真实端口在后面的 started 行里，别让占位值挡住它。
        if (candidate > 0 && candidate <= 65535) port = candidate
      } else if (!JDWP_TRANSPORT_LISTEN.test(line)) {
        const fromNode = NODE_LISTEN.exec(line)
        if (fromNode !== null) port = Number(fromNode[1])
      }
    }
    if (error === undefined) {
      for (const candidate of ERROR_LINES) {
        if (candidate.pattern.test(line)) {
          error = candidate.note
          break
        }
      }
    }
  }

  return {
    started,
    registered,
    ...(port === undefined ? {} : { port }),
    ...(error === undefined ? {} : { error }),
  }
}

/**
 * 把新事实并进旧事实。
 *
 * ⚠️ `error` 用**先到**的：一次构建失败后面会跟着几十行噪音，
 * 第一条才是原因。
 * @param previous - 之前累积的事实。
 * @param next - 本次读到的事实。
 * @returns 合并后的事实。
 */
export function mergeFacts(previous: LogFacts, next: LogFacts): LogFacts {
  const port = previous.port ?? next.port
  const error = previous.error ?? next.error
  return {
    started: previous.started || next.started,
    registered: previous.registered || next.registered,
    ...(port === undefined ? {} : { port }),
    ...(error === undefined ? {} : { error }),
  }
}
