/**
 * Java / jdtls 1.54 的「修改签名 Change Signature」两步协议（provider 私有扩展操作）。
 *
 * 背景：jdtls 1.54 把 `refactor.change.signature` 动作暴露成一条
 * `java.action.applyRefactoringCommand` 命令，但它的 `workspace/executeCommand`
 * **不实现**这个命令（实测 -32601 No delegateCommandHandler —— 该命令在 VS Code
 * Java 插件里由客户端扩展实现）。jdtls 自己提供了两个私有 LSP 请求：
 * - `java/getChangeSignatureInfo`：给定 CodeActionParams → 方法名 / 返回类型 /
 *   可见性 / 参数（类型、名字、默认值、originalIndex）/ 异常；
 * - `java/getRefactorEdit`：command = `changeSignature` + 8 个 commandArguments
 *   → `{ edit: WorkspaceEdit }`（真实编辑，含调用点更新）。
 *
 * 本文件只声明这两个扩展操作与表单的构建 / 解析；通用调用链（引擎白名单、
 * 超时/取消、WorkspaceEdit 安全转换、编辑器表单）都在核心，不认 Java。
 */
import type {
  LanguageServerOperation,
  LanguageServerRefactorForm,
} from '@zhangzhian/dsh-ide-shared/language-v2'
import {
  REFACTOR_FORM_APPLY_OPERATION,
  REFACTOR_FORM_PREPARE_OPERATION,
} from '@zhangzhian/dsh-ide-shared/language-v2'

/** jdtls `java/getChangeSignatureInfo` 返回的参数项（字段名与 Gson 序列化一致）。 */
export interface JdtlsChangeSignatureParameter {
  readonly type: string
  readonly name: string
  readonly defaultValue: string
  readonly originalIndex: number
}

/** jdtls `java/getChangeSignatureInfo` 返回的异常项。 */
export interface JdtlsChangeSignatureException {
  readonly type: string
  readonly typeHandleIdentifier?: string
}

/** jdtls `java/getChangeSignatureInfo` 结果（只列本流程用到的字段）。 */
export interface JdtlsChangeSignatureInfo {
  readonly methodIdentifier: string
  readonly modifier: string
  readonly returnType: string
  readonly methodName: string
  readonly parameters: readonly JdtlsChangeSignatureParameter[]
  readonly exceptions: readonly JdtlsChangeSignatureException[]
  readonly errorMessage?: string
}

/** prepare 表单的字段 id（apply 时从 values 里按这些键取）。 */
export const CHANGE_SIGNATURE_FIELDS = Object.freeze({
  methodName: 'methodName',
  returnType: 'returnType',
  modifier: 'modifier',
  parameters: 'parameters',
  exceptions: 'exceptions',
})

function recordOf(value: unknown): Readonly<Record<string, unknown>> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : undefined
}

function stringOf(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

const PARAMETER_NAME = /^[A-Za-z_$][A-Za-z0-9_$]*$/u
const EXCEPTION_TYPE_NAME = /^[A-Za-z_$][A-Za-z0-9_$]*(?:\.[A-Za-z_$][A-Za-z0-9_$]*)*$/u

/** 一条参数行：`Type name` 或 `Type name = default`（默认值用于已有调用点）。 */
export interface ParsedParameterLine {
  readonly type: string
  readonly name: string
  readonly defaultValue: string
}

/**
 * 解析参数 textarea（每行一个参数）。
 *
 * @returns 解析结果或第一条可读错误（带行号）。
 */
export function parseParameterLines(
  text: string,
): { readonly ok: true; readonly lines: readonly ParsedParameterLine[] } | { readonly ok: false; readonly message: string } {
  const lines: ParsedParameterLine[] = []
  const seen = new Set<string>()
  const rawLines = text.split(/\r?\n/u)
  for (let index = 0; index < rawLines.length; index += 1) {
    const raw = (rawLines[index] ?? '').trim()
    if (raw === '') continue
    const lineNumber = index + 1
    const equals = raw.indexOf('=')
    const declaration = (equals === -1 ? raw : raw.slice(0, equals)).trim()
    const defaultValue = equals === -1 ? '' : raw.slice(equals + 1).trim()
    if (equals !== -1 && defaultValue === '') {
      return { ok: false, message: `Parameter line ${String(lineNumber)} has an empty default value after "="` }
    }
    // 名字在最后：`Map<String, Integer> counts` → type=`Map<String, Integer>`, name=`counts`
    const lastSpace = declaration.lastIndexOf(' ')
    if (lastSpace === -1) {
      return { ok: false, message: `Parameter line ${String(lineNumber)} must look like "Type name"` }
    }
    const type = declaration.slice(0, lastSpace).trim()
    const name = declaration.slice(lastSpace + 1).trim()
    if (type === '' || name === '') {
      return { ok: false, message: `Parameter line ${String(lineNumber)} must look like "Type name"` }
    }
    if (!PARAMETER_NAME.test(name)) {
      return { ok: false, message: `Parameter line ${String(lineNumber)} has an invalid parameter name "${name}"` }
    }
    if (seen.has(name)) {
      return { ok: false, message: `Parameter line ${String(lineNumber)} repeats the parameter name "${name}"` }
    }
    seen.add(name)
    lines.push({ type, name, defaultValue })
  }
  return { ok: true, lines }
}

/**
 * 解析异常列表 textarea（每行一个全限定或已导入的异常类型；留空 = 不声明异常）。
 *
 * @returns 解析结果或第一条可读错误（带行号）。
 */
export function parseExceptionLines(
  text: string,
): { readonly ok: true; readonly types: readonly string[] } | { readonly ok: false; readonly message: string } {
  const types: string[] = []
  const seen = new Set<string>()
  const rawLines = text.split(/\r?\n/u)
  for (let index = 0; index < rawLines.length; index += 1) {
    const type = (rawLines[index] ?? '').trim()
    if (type === '') continue
    const lineNumber = index + 1
    if (!EXCEPTION_TYPE_NAME.test(type)) {
      return {
        ok: false,
        message: `Exception line ${String(lineNumber)} must be a Java exception type name (for example java.io.IOException)`,
      }
    }
    if (seen.has(type)) {
      return { ok: false, message: `Exception line ${String(lineNumber)} repeats the exception type "${type}"` }
    }
    seen.add(type)
    types.push(type)
  }
  return { ok: true, types }
}

function infoOf(value: unknown): JdtlsChangeSignatureInfo | undefined {
  const record = recordOf(value)
  if (record === undefined) return undefined
  const methodIdentifier = stringOf(record.methodIdentifier)
  const methodName = stringOf(record.methodName)
  const returnType = stringOf(record.returnType)
  if (methodIdentifier === undefined || methodName === undefined || returnType === undefined) return undefined
  const modifier = stringOf(record.modifier) ?? ''
  const parameters: JdtlsChangeSignatureParameter[] = []
  if (Array.isArray(record.parameters)) {
    for (const raw of record.parameters) {
      const item = recordOf(raw)
      if (item === undefined) continue
      const type = stringOf(item.type)
      const name = stringOf(item.name)
      if (type === undefined || name === undefined) continue
      parameters.push({
        type,
        name,
        defaultValue: stringOf(item.defaultValue) ?? '',
        originalIndex:
          typeof item.originalIndex === 'number' && Number.isInteger(item.originalIndex)
            ? item.originalIndex
            : parameters.length,
      })
    }
  }
  const exceptions: JdtlsChangeSignatureException[] = []
  if (Array.isArray(record.exceptions)) {
    for (const raw of record.exceptions) {
      const item = recordOf(raw)
      if (item === undefined) continue
      const type = stringOf(item.type)
      if (type === undefined) continue
      const handle = stringOf(item.typeHandleIdentifier)
      exceptions.push({ type, ...(handle === undefined ? {} : { typeHandleIdentifier: handle }) })
    }
  }
  return { methodIdentifier, modifier, returnType, methodName, parameters, exceptions }
}

function parametersText(parameters: readonly JdtlsChangeSignatureParameter[]): string {
  return parameters
    .map((parameter) => {
      const base = `${parameter.type} ${parameter.name}`
      return parameter.defaultValue.trim() === '' ? base : `${base} = ${parameter.defaultValue}`
    })
    .join('\n')
}

/** prepare 输入 → `java/getChangeSignatureInfo` 的 CodeActionParams。 */
function codeActionParamsOf(
  input: Readonly<Record<string, unknown>>,
  lspUri: (uri: string) => string,
): Record<string, unknown> {
  const uri = stringOf(input.uri)
  const range = recordOf(input.range)
  if (uri === undefined || uri === '' || range === undefined) {
    throw new Error('change signature requires a document uri and range')
  }
  const action = recordOf(input.action)
  const only = stringOf(action?.kind)
  return {
    textDocument: { uri: lspUri(uri) },
    range,
    context: {
      diagnostics: [],
      triggerKind: 1,
      ...(only === undefined ? {} : { only: [only] }),
    },
  }
}

const MODIFIERS: readonly { readonly value: string; readonly label: string }[] = Object.freeze([
  { value: 'public', label: 'public' },
  { value: 'protected', label: 'protected' },
  { value: 'private', label: 'private' },
  { value: '', label: 'package-private' },
])

/** prepare 的 `java/getChangeSignatureInfo` 结果 → 通用表单（或 `{ error }`）。 */
function formOf(raw: unknown): { readonly form?: LanguageServerRefactorForm; readonly error?: string } {
  const record = recordOf(raw)
  if (record === undefined) return { error: 'The Java language server returned no change signature information' }
  const errorMessage = stringOf(record.errorMessage)
  if (errorMessage !== undefined && errorMessage.trim() !== '') return { error: errorMessage }
  const info = infoOf(record)
  if (info === undefined) {
    return { error: 'The Java language server did not return change signature information for this location' }
  }
  return {
    form: {
      title: `Change Signature — ${info.methodName}`,
      description:
        'Edit the method signature. Parameters: one per line as "Type name" or "Type name = default" (defaults are used at existing call sites). Exceptions: one Java exception type per line; leave empty to remove throws.',
      fields: [
        {
          id: CHANGE_SIGNATURE_FIELDS.methodName,
          label: 'Method name',
          kind: 'text',
          value: info.methodName,
        },
        {
          id: CHANGE_SIGNATURE_FIELDS.returnType,
          label: 'Return type',
          kind: 'text',
          value: info.returnType,
        },
        {
          id: CHANGE_SIGNATURE_FIELDS.modifier,
          label: 'Visibility',
          kind: 'select',
          value: MODIFIERS.some((option) => option.value === info.modifier) ? info.modifier : '',
          options: MODIFIERS,
        },
        {
          id: CHANGE_SIGNATURE_FIELDS.parameters,
          label: 'Parameters',
          kind: 'textarea',
          value: parametersText(info.parameters),
          placeholder: 'int a\nint b\nString tag = "default"',
        },
        {
          id: CHANGE_SIGNATURE_FIELDS.exceptions,
          label: 'Thrown exceptions',
          kind: 'textarea',
          value: info.exceptions.map((exception) => exception.type).join('\n'),
          placeholder: 'java.io.IOException\njava.sql.SQLException',
        },
      ],
      state: { info },
    },
  }
}

/** apply 输入 → `java/getRefactorEdit` 参数（解析失败抛可读错误，由引擎包成 invalid-request）。 */
function refactorEditParamsOf(
  input: Readonly<Record<string, unknown>>,
  lspUri: (uri: string) => string,
): Record<string, unknown> {
  const codeActionParams = codeActionParamsOf(input, lspUri)
  const state = recordOf(input.state)
  const info = infoOf(state?.info)
  if (info === undefined) throw new Error('change signature state is missing or invalid')
  const values = recordOf(input.values)
  if (values === undefined) throw new Error('change signature requires form values')
  const methodName = (stringOf(values[CHANGE_SIGNATURE_FIELDS.methodName]) ?? '').trim()
  const returnType = (stringOf(values[CHANGE_SIGNATURE_FIELDS.returnType]) ?? '').trim()
  let modifier = stringOf(values[CHANGE_SIGNATURE_FIELDS.modifier]) ?? ''
  if (modifier === 'default') modifier = ''
  if (methodName === '') throw new Error('Method name must not be empty')
  if (returnType === '') throw new Error('Return type must not be empty')
  if (!MODIFIERS.some((option) => option.value === modifier)) {
    throw new Error(`Unsupported visibility "${modifier}"`)
  }
  const parsed = parseParameterLines(stringOf(values[CHANGE_SIGNATURE_FIELDS.parameters]) ?? '')
  if (!parsed.ok) throw new Error(parsed.message)
  const originalByName = new Map(info.parameters.map((parameter) => [parameter.name, parameter]))
  const parameters = parsed.lines.map((line) => {
    const original = originalByName.get(line.name)
    if (original !== undefined) {
      return {
        type: line.type,
        name: line.name,
        defaultValue: line.defaultValue === '' ? original.defaultValue : line.defaultValue,
        originalIndex: original.originalIndex,
      }
    }
    return {
      type: line.type,
      name: line.name,
      defaultValue: line.defaultValue,
      originalIndex: -1,
    }
  })
  const options = recordOf(input.options)
  const tabSize =
    typeof options?.tabSize === 'number' && Number.isInteger(options.tabSize) && options.tabSize > 0
      ? options.tabSize
      : 4
  const insertSpaces = typeof options?.insertSpaces === 'boolean' ? options.insertSpaces : true
  const exceptionsValue = stringOf(values[CHANGE_SIGNATURE_FIELDS.exceptions])
  const parsedExceptions =
    exceptionsValue === undefined
      ? { ok: true as const, types: info.exceptions.map((exception) => exception.type) }
      : parseExceptionLines(exceptionsValue)
  if (!parsedExceptions.ok) throw new Error(parsedExceptions.message)
  const originalExceptionByType = new Map(info.exceptions.map((exception) => [exception.type, exception]))
  const exceptions = parsedExceptions.types.map((type) => {
    const original =
      originalExceptionByType.get(type) ??
      info.exceptions.find((exception) => exception.type.endsWith(`.${type}`))
    return original === undefined
      ? { type }
      : {
          type: original.type,
          ...(original.typeHandleIdentifier === undefined
            ? {}
            : { typeHandleIdentifier: original.typeHandleIdentifier }),
        }
  })
  return {
    command: 'changeSignature',
    commandArguments: [
      info.methodIdentifier,
      false,
      methodName,
      modifier,
      returnType,
      parameters,
      exceptions,
      false,
    ],
    context: codeActionParams,
    options: { tabSize, insertSpaces },
  }
}

/**
 * Java provider 声明的两个扩展操作：
 * - `dsh.refactor.prepareForm` → `java/getChangeSignatureInfo` → 通用表单；
 * - `dsh.refactor.applyForm` → `java/getRefactorEdit` → `{ edit: WorkspaceEdit | null }`。
 */
export const JAVA_CHANGE_SIGNATURE_OPERATIONS: readonly LanguageServerOperation[] = Object.freeze([
  {
    id: REFACTOR_FORM_PREPARE_OPERATION,
    method: 'java/getChangeSignatureInfo',
    params: (input, context) => {
      // 同一条 code action 列表里还有 Introduce Parameter / Move 等命令类动作；
      // 只有 Change Signature 走这个表单流程（其余由客户端回落到普通执行）。
      const action = recordOf(input.action)
      const command = recordOf(action?.command)
      const args = command?.arguments
      const isChangeSignature =
        stringOf(action?.kind) === 'refactor.change.signature' ||
        (stringOf(command?.command) === 'java.action.applyRefactoringCommand' &&
          Array.isArray(args) &&
          args[0] === 'changeSignature')
      if (!isChangeSignature) throw new Error('this operation only handles change signature actions')
      return codeActionParamsOf(input, context.lspUri)
    },
    result: (value) => formOf(value),
  },
  {
    id: REFACTOR_FORM_APPLY_OPERATION,
    method: 'java/getRefactorEdit',
    params: (input, context) => refactorEditParamsOf(input, context.lspUri),
    result: (value, context) => {
      const record = recordOf(value)
      if (record === undefined || record.edit === undefined || record.edit === null) {
        return {
          edit: null,
          message:
            'The Java language server did not produce a change signature edit (the change may be invalid or have no effect)',
        }
      }
      const edit = context.workspaceEdit(record.edit)
      return edit === null
        ? { edit: null, message: 'The Java language server returned an empty change signature edit' }
        : { edit }
    },
  },
])
