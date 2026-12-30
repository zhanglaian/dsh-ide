// **Follow Agent 的事件解析纯函数**（`follow/agent-activity.ts`）。
//
// 钉住白名单与容错：根 tool/call 的 arguments 是 JSON 字符串、PTC 是对象；
// apply_patch 多文件/移动、str_replace_editor 的读写分支；未知工具不能"猜"路径；
// 结果 meta 只取路径、不保留 `read.meta.lines` 这类大字段。
import assert from 'node:assert/strict'
import test from 'node:test'

const {
  parseToolArguments,
  parseApplyPatchPaths,
  fileTargetsOfToolCall,
  fileTargetsFromResultMeta,
} = await import('../../.scratch/client/client/follow/agent-activity.js')

test('parseToolArguments：JSON 字符串 / 对象都接受；损坏 / 空 / 数组 / 原始值拒绝', () => {
  assert.deepEqual(parseToolArguments('{"file_path":"src/a.ts","offset":3}'), {
    file_path: 'src/a.ts',
    offset: 3,
  })
  assert.deepEqual(parseToolArguments({ path: 'x' }), { path: 'x' })
  assert.equal(parseToolArguments(''), undefined)
  assert.equal(parseToolArguments('{bad json'), undefined)
  assert.equal(parseToolArguments('null'), undefined)
  assert.equal(parseToolArguments('[]'), undefined)
  assert.equal(parseToolArguments('"text"'), undefined)
  assert.equal(parseToolArguments(null), undefined)
  assert.equal(parseToolArguments([]), undefined)
  assert.equal(parseToolArguments(42), undefined)
})

test('根 tool/call 白名单：read（含 offset 行号）/ write / edit', () => {
  assert.deepEqual(
    fileTargetsOfToolCall('read', JSON.stringify({ file_path: 'src/a.ts', offset: 12 })),
    [{ tool: 'read', path: 'src/a.ts', kind: 'read', line: 12 }],
  )
  assert.deepEqual(
    fileTargetsOfToolCall('read', JSON.stringify({ file_path: '/abs/b.ts' })),
    [{ tool: 'read', path: '/abs/b.ts', kind: 'read' }],
  )
  // offset 非正数 / 非数字不产生行号。
  assert.deepEqual(
    fileTargetsOfToolCall('read', JSON.stringify({ file_path: 'a.ts', offset: 0 })),
    [{ tool: 'read', path: 'a.ts', kind: 'read' }],
  )
  assert.deepEqual(fileTargetsOfToolCall('write', JSON.stringify({ file_path: 'w.ts' })), [
    { tool: 'write', path: 'w.ts', kind: 'write' },
  ])
  assert.deepEqual(fileTargetsOfToolCall('edit', JSON.stringify({ file_path: 'e.ts' })), [
    { tool: 'edit', path: 'e.ts', kind: 'write' },
  ])
})

test('PTC 子调用参数已是对象（无需 JSON.parse）', () => {
  assert.deepEqual(fileTargetsOfToolCall('read', { file_path: 'ptc/read.ts', offset: 4 }), [
    { tool: 'read', path: 'ptc/read.ts', kind: 'read', line: 4 },
  ])
  assert.deepEqual(fileTargetsOfToolCall('edit', { file_path: 'ptc/edit.ts' }), [
    { tool: 'edit', path: 'ptc/edit.ts', kind: 'write' },
  ])
})

test('apply_patch：Add / Update / Move to / Delete 全部解析出来，去重保序', () => {
  const patch = [
    '*** Begin Patch',
    '*** Add File: src/new.ts',
    '+export const x = 1',
    '*** Update File: src/a.ts',
    '@@',
    '-old',
    '+new',
    '*** Move to: src/b.ts',
    '*** End Patch',
    '*** Delete File: src/old.ts',
    '*** Add File: src/new.ts',
  ].join('\n')
  assert.deepEqual(parseApplyPatchPaths(patch), [
    'src/new.ts',
    'src/a.ts',
    'src/b.ts',
    'src/old.ts',
  ])
  assert.deepEqual(
    fileTargetsOfToolCall('apply_patch', { input: '*** Update File: a.ts\n@@\n' }),
    [{ tool: 'apply_patch', path: 'a.ts', kind: 'write' }],
  )
  assert.deepEqual(
    fileTargetsOfToolCall('apply_patch', JSON.stringify({ input: '*** Update File: a.ts' })),
    [{ tool: 'apply_patch', path: 'a.ts', kind: 'write' }],
  )
  // 解析失败 / 非字符串不猜。
  assert.deepEqual(fileTargetsOfToolCall('apply_patch', { input: 'not a patch' }), [])
  assert.deepEqual(fileTargetsOfToolCall('apply_patch', { input: 42 }), [])
  assert.deepEqual(fileTargetsOfToolCall('apply_patch', {}), [])
})

test('str_replace_editor：view 是读，create / str_replace / insert 是写，其它命令忽略', () => {
  assert.deepEqual(
    fileTargetsOfToolCall('str_replace_editor', { command: 'view', path: '/abs/a.ts' }),
    [{ tool: 'str_replace_editor', path: '/abs/a.ts', kind: 'read' }],
  )
  for (const command of ['create', 'str_replace', 'insert']) {
    assert.deepEqual(
      fileTargetsOfToolCall('str_replace_editor', { command, path: '/abs/a.ts' }),
      [{ tool: 'str_replace_editor', path: '/abs/a.ts', kind: 'write' }],
    )
  }
  assert.deepEqual(
    fileTargetsOfToolCall('str_replace_editor', { command: 'undo_edit', path: '/abs/a.ts' }),
    [],
  )
  assert.deepEqual(fileTargetsOfToolCall('str_replace_editor', { command: 'view' }), [])
})

test('非白名单工具一律忽略（即使参数里有 path / file_path）', () => {
  for (const name of ['bash', 'glob', 'grep', 'run_code', 'web_fetch', 'custom_tool']) {
    assert.deepEqual(
      fileTargetsOfToolCall(name, JSON.stringify({ path: '/ws/a.ts', file_path: '/ws/a.ts' })),
      [],
      `${name} 不该被当成文件工具`,
    )
  }
  // 参数不是对象 / 路径是空串也忽略。
  assert.deepEqual(fileTargetsOfToolCall('read', JSON.stringify({ file_path: '   ' })), [])
  assert.deepEqual(fileTargetsOfToolCall('read', JSON.stringify({ file_path: 1 })), [])
  assert.deepEqual(fileTargetsOfToolCall('read', '{bad'), [])
})

test('结果 meta：read 用 canonical meta.path（保留调用行号，不保留 lines）', () => {
  const base = [{ tool: 'read', path: 'src/a.ts', kind: 'read', line: 12 }]
  const lines = Array.from({ length: 2000 }, (_, index) => `line ${String(index)}`)
  const meta = { path: '/ws/src/a.ts', offset: 12, lines, totalLines: 4321, lang: 'typescript' }
  const result = fileTargetsFromResultMeta(base, meta)
  assert.deepEqual(result, [{ tool: 'read', path: '/ws/src/a.ts', kind: 'read', line: 12 }])
  assert.deepEqual(Object.keys(result[0]).sort(), ['kind', 'line', 'path', 'tool'])
  assert.equal(JSON.stringify(result).includes('line 1999'), false, 'meta.lines 不该被保留')
  // 原数组不被修改。
  assert.equal(base[0].path, 'src/a.ts')
  // 调用没带行号时用 meta.offset 补上。
  assert.deepEqual(
    fileTargetsFromResultMeta([{ tool: 'read', path: 'a.ts', kind: 'read' }], { path: '/ws/a.ts', offset: 5 }),
    [{ tool: 'read', path: '/ws/a.ts', kind: 'read', line: 5 }],
  )
})

test('结果 meta：write / edit 的 diffs 给出 canonical 路径；apply_patch 多文件按 diffs 补齐', () => {
  assert.deepEqual(
    fileTargetsFromResultMeta([{ tool: 'edit', path: 'src/a.ts', kind: 'write' }], {
      path: '/ws/src/a.ts',
      diffs: [{ path: '/ws/src/a.ts', oldText: 'old', newText: 'new' }],
    }),
    [{ tool: 'edit', path: '/ws/src/a.ts', kind: 'write' }],
  )
  assert.deepEqual(
    fileTargetsFromResultMeta(
      [
        { tool: 'apply_patch', path: 'a.ts', kind: 'write' },
        { tool: 'apply_patch', path: 'b.ts', kind: 'write' },
      ],
      {
        diffs: [
          { path: '/ws/a.ts', oldText: '', newText: 'x' },
          { path: '/ws/b.ts', oldText: 'y', newText: '' },
        ],
        stopped: false,
      },
    ),
    [
      { tool: 'apply_patch', path: '/ws/a.ts', kind: 'write' },
      { tool: 'apply_patch', path: '/ws/b.ts', kind: 'write' },
    ],
  )
  // diffs 为空数组时退回 meta.path。
  assert.deepEqual(
    fileTargetsFromResultMeta([{ tool: 'write', path: 'a.ts', kind: 'write' }], {
      path: '/ws/a.ts',
      diffs: [],
    }),
    [{ tool: 'write', path: '/ws/a.ts', kind: 'write' }],
  )
})

test('结果 meta：没有 meta / 非对象 / 无路径字段时沿用参数目标；多目标不被单个 meta.path 覆盖', () => {
  const base = [{ tool: 'str_replace_editor', path: '/abs/a.ts', kind: 'write' }]
  assert.deepEqual(fileTargetsFromResultMeta(base, undefined), base)
  assert.deepEqual(fileTargetsFromResultMeta(base, null), base)
  assert.deepEqual(fileTargetsFromResultMeta(base, 'text'), base)
  assert.deepEqual(fileTargetsFromResultMeta(base, []), base)
  assert.deepEqual(fileTargetsFromResultMeta(base, { lines: ['x'] }), base)
  const multi = [
    { tool: 'apply_patch', path: 'a.ts', kind: 'write' },
    { tool: 'apply_patch', path: 'b.ts', kind: 'write' },
  ]
  assert.deepEqual(fileTargetsFromResultMeta(multi, { path: '/ws/a.ts' }), multi)
  assert.deepEqual(fileTargetsFromResultMeta([], { path: '/ws/a.ts' }), [])
})
