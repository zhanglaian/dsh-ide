/**
 * 项目配置 / 命令行里的端口提示（契约 §4 的 `project-config` / `command-line`）。
 *
 * ## 这条为什么是主力来源
 *
 * 端口发现已经**不再从进程 pid 反查 socket**（`/proc` 那条路按产品决定整个删掉了），
 * 所以"服务在监听哪个端口"只能靠：终端输出识别、客户端上报、以及**项目配置**。
 * 终端里 `java -jar app.jar` / `mvn spring-boot:run` 这类**静默服务**不打印地址，
 * 输出扫描看不见 —— 但 Spring 项目的 `application.yml` 里就写着 `server.port`，
 * 读一次文件（毫秒级）就把「几乎一定在监听哪个端口」变成了候选。仍然要过
 * TCP 验证才入表，所以误报不会变成坏规则。
 *
 * 覆盖：Java 的 `application.{yml,yaml,properties}`、Node 的 `.env` 与
 * `package.json` scripts（`--port 5173` / `--port=5173`）、以及命令行参数本身
 * （客户端把命令行走 `POST /report` 的 `command-line` 来源报上来）。
 *
 * ## 解析器全是纯函数
 *
 * 配置文件的形态太多（YAML 缩进、properties、.env、各种引号），真机上暴露的
 * 边界只能靠单测钉：`server.port: 8080`、`server:\n  port: 8080`、
 * `server.port=8080`、`PORT=3000`、`--port=3000`、`--addr :9000`……
 */
import { readFile } from 'node:fs/promises'
import { parseCommandLinePorts } from '@zhangzhian/dsh-ide-shared/command-line'

export { parseCommandLinePorts }

/** 端口提示来源。 */
export interface ConfigPortHint {
  readonly port: number
  readonly source: 'project-config' | 'command-line'
  /** 证据（配置行 / 命令行片段），上报时截断用。 */
  readonly evidence: string
}

/** 端口号是否合法。 */
function validPort(value: number): number | undefined {
  return Number.isInteger(value) && value >= 1 && value <= 65535 ? value : undefined
}

/** 从字符串里取端口号（非法返回 undefined）。 */
function portOf(text: string | undefined): number | undefined {
  if (text === undefined) return undefined
  return validPort(Number(text))
}

/**
 * 解析 YAML 的 `server.port`。
 *
 * 支持两种形态：
 * ```yaml
 * server:
 *   port: 8080
 * ```
 * 以及少见的 `server.port: 8080`。
 *
 * @param text - YAML 文本。
 * @returns 端口；没有时 undefined。
 */
export function parseYamlServerPort(text: string): number | undefined {
  let inServer = false
  for (const raw of text.split(/\r?\n/)) {
    // 去掉行尾注释（`port: 8080 # x`）与首尾空白。
    const line = raw.replace(/\s+#.*$/u, '').replace(/\s+$/u, '')
    if (line.trim() === '') continue
    if (/^server\s*:\s*$/u.test(line)) {
      inServer = true
      continue
    }
    if (inServer) {
      // 缩进回到顶层 = server 块结束。
      if (!/^\s/u.test(line)) {
        inServer = false
        continue
      }
      const match = /^\s+port\s*:\s*['"]?(\d{1,5})['"]?\s*$/u.exec(line)
      const port = portOf(match?.[1])
      if (port !== undefined) return port
      continue
    }
    const inline = /^\s*server\.port\s*:\s*['"]?(\d{1,5})['"]?\s*$/u.exec(line)
    const port = portOf(inline?.[1])
    if (port !== undefined) return port
  }
  return undefined
}

/**
 * 解析 properties 的 `server.port`。
 *
 * @param text - `.properties` 文本。
 * @returns 端口；没有时 undefined。
 */
export function parsePropertiesServerPort(text: string): number | undefined {
  const match = /^\s*server\.port\s*[=:]\s*(\d{1,5})\s*$/mu.exec(text)
  return portOf(match?.[1])
}

/**
 * 解析 `.env` 的 `PORT`。
 *
 * @param text - `.env` 文本。
 * @returns 端口；没有时 undefined。
 */
export function parseDotEnvPort(text: string): number | undefined {
  const match = /^\s*(?:export\s+)?PORT\s*=\s*['"]?(\d{1,5})/mu.exec(text)
  return portOf(match?.[1])
}

/**
 * 解析 `package.json` scripts 里的端口（Node 项目常见 `vite --port 5173`）。
 *
 * 只认 scripts 里**显式写出**的端口参数（规则同 {@link parseCommandLinePorts}），
 * 不猜框架默认值（Vite 默认 5173、Next 默认 3000 —— 猜错了会为没起的服务建规则）。
 *
 * @param text - `package.json` 文本。
 * @returns 命中的脚本名与端口（按出现顺序，同一端口只留一条）。
 */
export function parsePackageJsonScriptPorts(text: string): { name: string; port: number }[] {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    return []
  }
  if (value === null || typeof value !== 'object') return []
  const scripts = (value as { scripts?: unknown }).scripts
  if (scripts === null || typeof scripts !== 'object') return []
  const found: { name: string; port: number }[] = []
  for (const [name, script] of Object.entries(scripts as Record<string, unknown>)) {
    if (typeof script !== 'string') continue
    for (const port of parseCommandLinePorts(script.split(/\s+/u))) {
      if (found.some((entry) => entry.port === port)) continue
      found.push({ name, port })
    }
  }
  return found
}

/**
 * 取路径的尾名（规则标签用）。
 *
 * @param cwd - 绝对路径（`/work/web-shop`）。
 * @returns 尾名（`web-shop`）；空/根路径时返回空串。
 */
export function tailLabel(cwd: string): string {
  const parts = cwd.replace(/[\\/]+$/u, '').split(/[\\/]/u)
  return parts[parts.length - 1] ?? ''
}

/** 读文件，失败返回 undefined。 */
async function readOptional(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, 'utf8')
  } catch {
    return undefined
  }
}

/**
 * 读某个 cwd 下能认出的配置端口（Java 的 application.* / Node 的 .env 与 package.json）。
 *
 * @param cwd - 终端的初始工作目录。
 * @returns 端口提示（同一端口只留一条）。
 */
export async function detectCwdPorts(cwd: string): Promise<ConfigPortHint[]> {
  const hints: ConfigPortHint[] = []
  const push = (port: number | undefined, evidence: string): void => {
    if (port === undefined) return
    if (hints.some((hint) => hint.port === port)) return
    hints.push({ port, source: 'project-config', evidence })
  }

  const base = cwd.replace(/[\\/]+$/u, '')
  const javaDir = `${base}/src/main/resources`
  const yml = await readOptional(`${javaDir}/application.yml`)
  if (yml !== undefined) push(parseYamlServerPort(yml), `application.yml: server.port`)
  const yaml = await readOptional(`${javaDir}/application.yaml`)
  if (yaml !== undefined) push(parseYamlServerPort(yaml), `application.yaml: server.port`)
  const properties = await readOptional(`${javaDir}/application.properties`)
  if (properties !== undefined) push(parsePropertiesServerPort(properties), `application.properties: server.port`)
  const dotenv = await readOptional(`${base}/.env`)
  if (dotenv !== undefined) push(parseDotEnvPort(dotenv), `.env: PORT`)
  const manifest = await readOptional(`${base}/package.json`)
  if (manifest !== undefined) {
    for (const entry of parsePackageJsonScriptPorts(manifest)) {
      push(entry.port, `package.json: scripts.${entry.name}`)
    }
  }
  return hints
}
