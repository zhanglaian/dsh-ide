/**
 * CDP 断点增强（`condition` / `hitCondition` / `logMessage`）的校验与编译。
 *
 * ## 为什么编译成一条条件表达式
 *
 * CDP 的断点只有 `condition`：没有命中次数，也没有日志点。这里把三者合成
 * **一条 JavaScript 条件表达式**，交给 `Debugger.setBreakpointByUrl`（Node）
 * 或 `Debugger.setBreakpoint`（浏览器）的 `condition` 字段，由 V8 在命中点
 * 自己求值：
 *
 * - 条件不成立 / 命中次数不满足：表达式返回 `false`，V8 **根本不产生
 *   `Debugger.paused`**。不做「先停下来、再自动 `Debugger.resume`」——那种
 *   做法会漏事件、漏暂停、并在异步恢复期间卡住会话状态。
 * - 命中次数：表达式在 `globalThis` 的一个唯一计数器上累加（**先求条件，
 *   通过后才累加**，与 Java / JDI 的文档一致）。计数键每次安装 / 原地替换
 *   都换新，替换后从 1 重新计数。
 * - 日志点：通过 `Runtime.addBinding` 注册的回调把 `{ category, text }`
 *   JSON 发回调试器，`CdpSession` 监听 `Runtime.bindingCalled` 后翻成
 *   `{ kind: 'output' }` 事件；表达式返回 `false`，所以日志点从不暂停。
 *
 * ## 语义
 *
 * - 条件：JS 真值判断（`if (!(condition)) return false`），可读局部变量 /
 *   闭包变量；表达式求值抛错时写一条 `error` 输出并返回 `true`（暂停，
 *   不静默误过——与 JDI 一致）。说明：V8 对 ESM 模块顶层的 `let`/`const`
 *   绑定在断点条件里可能报 `Cannot access 'x' from debugger`，函数内局部
 *   变量不受影响；这是 V8 的限制，表现为可读 error 输出 + 暂停。
 * - 命中次数：从 1 开始计数；支持 `>= N`、`> N`、`== N`（以及 JDI 同款
 *   别名 `= N`）、`<= N`、`< N`、`!= N`、`% N`（N 的倍数）与裸整数 `N`
 *   （等价 `>= N`）。非法表达式在安装时被拒绝（`invalid hit condition …`）。
 * - 日志点：`{ expr }` 插值，`{{` / `}}` 表示字面花括号；不含占位符时按
 *   字面文本输出。值格式化：字符串原样，其余值优先 `JSON.stringify`，
 *   否则 `String(value)`。模板里的表达式在命中时求值，失败写一条 `error`
 *   输出并继续（日志点不暂停）。模板结构 / 表达式语法在安装时校验。
 * - 条件与命中次数 / 日志同时存在：**条件先通过，再计数 / 输出**；条件
 *   抛错时输出 error 并暂停，不输出日志、不计数到「通过」。
 */

/** 归一化后的断点配置（空串 / 纯空白字段已省略）。 */
export interface CdpBreakpointSpec {
  readonly condition?: string
  readonly hitCondition?: string
  readonly logMessage?: string
}

/** 断点位置上的原始增强字段（`DebugSourcePosition` 的子集）。 */
export interface BreakpointSpecInput {
  readonly condition?: string | undefined
  readonly hitCondition?: string | undefined
  readonly logMessage?: string | undefined
}

/** 命中次数条件（解析结果）。 */
export interface HitCondition {
  readonly op: '>=' | '>' | '==' | '<=' | '<' | '!=' | '%'
  readonly value: number
}

/** 归一化结果：成功带 spec，失败带可直接展示的原因。 */
export type NormalizedBreakpointSpec =
  | { readonly ok: true; readonly spec: CdpBreakpointSpec }
  | { readonly ok: false; readonly error: string }

/** 命中条件失败时的统一提示（与 JDI 的文案保持同一口径）。 */
export const HIT_CONDITION_EXPECTATION =
  'expected N or >= N, > N, == N, <= N, < N, != N, % N (N is a positive integer)'

/** 日志模板的一段：字面文本或 `{expr}` 占位表达式。 */
export type LogTemplatePart =
  | { readonly kind: 'literal'; readonly text: string }
  | { readonly kind: 'expression'; readonly source: string }

/** 日志模板解析结果。 */
export type LogTemplateResult =
  | { readonly ok: true; readonly parts: readonly LogTemplatePart[] }
  | { readonly ok: false; readonly error: string }

/**
 * 解析命中次数条件。
 *
 * @param raw - 用户输入的命中次数表达式。
 * @returns 解析后的操作符 + 正整数，或可读错误。
 */
export function parseHitCondition(raw: string): { readonly ok: true; readonly hit: HitCondition } | { readonly ok: false; readonly error: string } {
  const text = raw.trim()
  let op: HitCondition['op'] = '>='
  let number = text
  for (const prefix of ['>=', '<=', '==', '!=', '>', '<', '=', '%']) {
    if (text.startsWith(prefix)) {
      op = prefix === '=' ? '==' : (prefix as HitCondition['op'])
      number = text.slice(prefix.length).trim()
      break
    }
  }
  const invalid = (): { readonly ok: false; readonly error: string } => ({
    ok: false,
    error: `invalid hit condition ${JSON.stringify(text)}: ${HIT_CONDITION_EXPECTATION}`,
  })
  if (number === '' || !/^[0-9]+$/u.test(number)) return invalid()
  const value = Number(number)
  if (!Number.isSafeInteger(value) || value <= 0) return invalid()
  return { ok: true, hit: { op, value } }
}

/**
 * 解析日志消息模板（`{expr}` 插值，`{{` / `}}` 转义）。
 *
 * 安装时校验：未闭合的 `{`、空表达式、表达式语法错误都给可读失败，避免
 * 等到命中时才发现模板写坏。表达式由 V8 在命中时求值（与条件同一套作用域）。
 *
 * @param template - 原样保留空白 / 缩进的日志模板。
 * @returns 分段结果或可读错误。
 */
export function parseLogTemplate(template: string): LogTemplateResult {
  const parts: LogTemplatePart[] = []
  let literal = ''
  const flush = (): void => {
    if (literal !== '') {
      parts.push({ kind: 'literal', text: literal })
      literal = ''
    }
  }
  let i = 0
  while (i < template.length) {
    const c = template[i]
    if (c === '{') {
      if (template[i + 1] === '{') {
        literal += '{'
        i += 2
        continue
      }
      const end = closingBraceIndex(template, i + 1)
      if (end < 0) return { ok: false, error: "unclosed '{' in log message" }
      const source = template.slice(i + 1, end).trim()
      if (source === '') return { ok: false, error: 'empty expression in log message' }
      try {
        // 只做语法检查：不执行、也不查找变量（变量只有命中时才有意义）。
        new Function(`return (\n${source}\n);`)
      } catch (cause) {
        return {
          ok: false,
          error: `invalid expression in log message {${source}}: ${messageOf(cause)}`,
        }
      }
      flush()
      parts.push({ kind: 'expression', source })
      i = end + 1
      continue
    }
    if (c === '}' && template[i + 1] === '}') {
      literal += '}'
      i += 2
      continue
    }
    literal += c
    i += 1
  }
  flush()
  return { ok: true, parts }
}

/**
 * 校验并归一化一个断点位置的增强字段。
 *
 * - `condition`：去掉首尾空白；空 → 省略。
 * - `hitCondition`：去掉首尾空白；空 → 省略；否则解析并校验。
 * - `logMessage`：全空白 → 省略；有效消息**保留原样**（缩进 / 空格有意义）。
 *
 * @param at - 断点位置上的可选增强字段。
 * @returns 归一化 spec 或可读错误。
 */
export function normalizeBreakpointSpec(at: BreakpointSpecInput): NormalizedBreakpointSpec {
  const condition = typeof at.condition === 'string' ? at.condition.trim() : ''
  const hitCondition = typeof at.hitCondition === 'string' ? at.hitCondition.trim() : ''
  const logMessage = typeof at.logMessage === 'string' && at.logMessage.trim() !== '' ? at.logMessage : ''
  if (condition !== '') {
    try {
      // 只做语法检查：条件在命中时由 V8 在断点栈帧上求值（引用变量 / 抛错不影响安装）。
      new Function(`return (\n${condition}\n);`)
    } catch (cause) {
      return {
        ok: false,
        error: `invalid condition expression ${JSON.stringify(condition)}: ${messageOf(cause)}`,
      }
    }
  }
  if (hitCondition !== '') {
    const parsed = parseHitCondition(hitCondition)
    if (!parsed.ok) return { ok: false, error: parsed.error }
  }
  if (logMessage !== '') {
    const parsed = parseLogTemplate(logMessage)
    if (!parsed.ok) return { ok: false, error: parsed.error }
  }
  return {
    ok: true,
    spec: {
      ...(condition === '' ? {} : { condition }),
      ...(hitCondition === '' ? {} : { hitCondition }),
      ...(logMessage === '' ? {} : { logMessage }),
    },
  }
}

/** 两份 spec 是否逐字段相同（浏览器后端判断重复安装是否可跳过用）。 */
export function sameBreakpointSpec(a: CdpBreakpointSpec, b: CdpBreakpointSpec): boolean {
  return a.condition === b.condition && a.hitCondition === b.hitCondition && a.logMessage === b.logMessage
}

/** 编译断点条件表达式的参数。 */
export interface CompileBreakpointConditionOptions {
  /** `Runtime.addBinding` 注册的回调名（唯一；JS 标识符）。 */
  readonly bindingName: string
  /** 命中次数计数器键；`spec.hitCondition` 存在时必填（每次安装 / 替换换新）。 */
  readonly counterKey?: string | undefined
  /** 出错信息前缀里的位置（`path:line`）。 */
  readonly location: string
}

/**
 * 把断点增强字段编译成一条 CDP `condition` 表达式。
 *
 * @returns 没有条件 / 命中次数 / 日志点时 `undefined`（普通断点不发 condition）。
 */
export function compileBreakpointCondition(
  spec: CdpBreakpointSpec,
  options: CompileBreakpointConditionOptions,
): string | undefined {
  const hasCondition = spec.condition !== undefined && spec.condition !== ''
  const hasHit = spec.hitCondition !== undefined && spec.hitCondition !== ''
  const hasLog = spec.logMessage !== undefined && spec.logMessage !== ''
  if (!hasCondition && !hasHit && !hasLog) return undefined
  if (hasHit && options.counterKey === undefined) {
    throw new Error('compileBreakpointCondition: hitCondition requires a counterKey')
  }
  const binding = JSON.stringify(options.bindingName)
  const lines: string[] = []
  lines.push('(function(){')
  lines.push(`var L=globalThis[${binding}];`)
  if (hasLog) {
    // 值格式化：字符串原样；其余优先 JSON（对象 / 数组可读），否则 String。
    lines.push(
      'var F=function(v){try{if(typeof v==="string")return v;var j=JSON.stringify(v);return j===undefined?String(v):j;}catch(_){return String(v);}};',
    )
  }
  if (hasCondition) {
    const cond = JSON.stringify(`${options.location} condition error: `)
    lines.push(`try{if(!(\n${spec.condition}\n))return false;}catch(e){`)
    lines.push(
      `try{if(typeof L==="function"){L(JSON.stringify({category:"error",text:${cond}+String((e&&e.message)||e)}));}}catch(_){}`,
    )
    lines.push('return true;}')
  }
  if (hasHit) {
    const parsed = parseHitCondition(spec.hitCondition ?? '')
    if (!parsed.ok) throw new Error(parsed.error)
    const key = JSON.stringify(options.counterKey ?? '')
    const test = hitTestExpression(parsed.hit, 'c.n')
    lines.push(
      `var c=globalThis[${key}];if(!c){c={n:0};globalThis[${key}]=c;}c.n+=1;if(!(${test}))return false;`,
    )
  }
  if (hasLog) {
    const parsed = parseLogTemplate(spec.logMessage ?? '')
    if (!parsed.ok) throw new Error(parsed.error)
    const text = logTextExpression(parsed.parts)
    const prefix = JSON.stringify(`${options.location} log message error: `)
    lines.push(`try{L(JSON.stringify({category:"log",text:${text}}));}catch(e){`)
    lines.push(
      `try{if(typeof L==="function"){L(JSON.stringify({category:"error",text:${prefix}+String((e&&e.message)||e)}));}}catch(_){}`,
    )
    lines.push('}')
    lines.push('return false;')
  }
  if (!hasLog) lines.push('return true;')
  lines.push('})()')
  return lines.join('\n')
}

/** 命中次数比较（`% N` 是 N 的倍数；裸整数在解析时归一成 `>=`）。 */
function hitTestExpression(hit: HitCondition, count: string): string {
  switch (hit.op) {
    case '>=':
      return `${count} >= ${String(hit.value)}`
    case '>':
      return `${count} > ${String(hit.value)}`
    case '==':
      return `${count} === ${String(hit.value)}`
    case '<=':
      return `${count} <= ${String(hit.value)}`
    case '<':
      return `${count} < ${String(hit.value)}`
    case '!=':
      return `${count} !== ${String(hit.value)}`
    case '%':
      return `${count} % ${String(hit.value)} === 0`
  }
}

/** 日志模板分段 → 产出字符串的 JS 表达式（用 F 格式化值）。 */
function logTextExpression(parts: readonly LogTemplatePart[]): string {
  const segments = parts.map((part) =>
    part.kind === 'literal' ? JSON.stringify(part.text) : `F((${part.source}))`,
  )
  if (segments.length === 0) return '""'
  return segments.join(' + ')
}

/**
 * 生成一个唯一的 `Runtime.addBinding` 回调名（合法 JS 标识符）。
 *
 * @param suffix - 可选的随机 / 序号后缀（测试可注入确定性名字）。
 * @returns 形如 `__dshDebugBp_ab12cd34` 的绑定名。
 */
export function createDebugBindingName(suffix?: string): string {
  const tail =
    suffix !== undefined && suffix !== ''
      ? suffix
      : `${Math.random().toString(36).slice(2, 10)}${Date.now().toString(36).slice(-4)}`
  return `__dshDebugBp_${tail.replace(/[^A-Za-z0-9_]/gu, '_')}`
}

/** 扫描 `{` 之后匹配的 `}`（支持嵌套花括号、字符串 / 模板字面量与注释）。 */
function closingBraceIndex(template: string, from: number): number {
  let depth = 0
  let quote: '"' | "'" | '`' | undefined
  let escaped = false
  for (let i = from; i < template.length; i += 1) {
    const c = template[i]
    if (quote !== undefined) {
      if (escaped) {
        escaped = false
        continue
      }
      if (c === '\\') {
        escaped = true
        continue
      }
      if (c === quote) quote = undefined
      // 模板字面量里的 ${...} 仍可能出现嵌套反引号；按最外层反引号收尾即可覆盖常见写法。
      continue
    }
    if (c === '"' || c === "'" || c === '`') {
      quote = c
      continue
    }
    if (c === '/' && template[i + 1] === '/') {
      // 行注释：跳到行尾（保留换行后的表达式）。
      const newline = template.indexOf('\n', i + 2)
      if (newline < 0) return -1
      i = newline
      continue
    }
    if (c === '/' && template[i + 1] === '*') {
      const close = template.indexOf('*/', i + 2)
      if (close < 0) return -1
      i = close + 1
      continue
    }
    if (c === '{') {
      depth += 1
      continue
    }
    if (c === '}') {
      if (depth === 0) return i
      depth -= 1
    }
  }
  return -1
}

/** 异常 → 可读一句话。 */
function messageOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause)
}
