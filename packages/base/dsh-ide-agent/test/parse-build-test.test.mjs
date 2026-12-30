/**
 * `/ide build` 与 `/ide test` 语法、帮助/提示/Skill 文案单测。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  IDE_COMMAND_DESCRIPTION,
  IDE_COMMAND_HINT,
  IDE_HELP_TEXT,
  IDE_SKILL_CONTENT,
  parseIdeCommand,
} from '../lib/index.js'

test('parses /ide build grammar', () => {
  assert.deepEqual(parseIdeCommand('build'), { ok: true, command: { kind: 'build-modules' } })
  assert.deepEqual(parseIdeCommand('build modules'), { ok: true, command: { kind: 'build-modules' } })
  assert.deepEqual(parseIdeCommand('build modules src/App.java'), {
    ok: true,
    command: { kind: 'build-modules', path: 'src/App.java' },
  })
  assert.deepEqual(parseIdeCommand('build modules "src/my file.java"'), {
    ok: true,
    command: { kind: 'build-modules', path: 'src/my file.java' },
  })
  assert.deepEqual(parseIdeCommand('build classpath'), { ok: true, command: { kind: 'build-classpath' } })
  assert.deepEqual(parseIdeCommand('build classpath --unit app'), {
    ok: true,
    command: { kind: 'build-classpath', unit: 'app' },
  })
  assert.deepEqual(parseIdeCommand('build classpath --path src/App.java'), {
    ok: true,
    command: { kind: 'build-classpath', path: 'src/App.java' },
  })
  assert.deepEqual(parseIdeCommand('build classpath --unit=app'), {
    ok: true,
    command: { kind: 'build-classpath', unit: 'app' },
  })
  assert.deepEqual(parseIdeCommand('build classpath --path="src/my file.java"'), {
    ok: true,
    command: { kind: 'build-classpath', path: 'src/my file.java' },
  })
  assert.deepEqual(parseIdeCommand('build compile'), { ok: true, command: { kind: 'build-compile' } })
  assert.deepEqual(parseIdeCommand('build compile --unit app'), {
    ok: true,
    command: { kind: 'build-compile', unit: 'app' },
  })
  assert.deepEqual(parseIdeCommand('build compile --path src/App.java'), {
    ok: true,
    command: { kind: 'build-compile', path: 'src/App.java' },
  })
  assert.deepEqual(parseIdeCommand('build status build-1'), {
    ok: true,
    command: { kind: 'build-status', buildId: 'build-1' },
  })
  assert.deepEqual(parseIdeCommand('build cancel build-1'), {
    ok: true,
    command: { kind: 'build-cancel', buildId: 'build-1' },
  })
})

test('rejects malformed /ide build input with readable errors', () => {
  const cases = [
    ['build nope', /Unknown \/ide build subcommand "nope"/],
    ['build modules a b', /Too many arguments for \/ide build modules/],
    ['build modules ""', /Path must not be empty/],
    ['build classpath --unit', /Missing value for --unit/],
    ['build classpath --unit --path foo', /Missing value for --unit/],
    ['build classpath --unit a --unit b', /Duplicate --unit/],
    ['build classpath --path a --path b', /Duplicate --path/],
    ['build classpath --unit a --path b', /either --unit or --path/],
    ['build classpath app', /Unexpected argument for \/ide build classpath: "app"/],
    ['build classpath --foo bar', /Unexpected argument for \/ide build classpath: "--foo"/],
    ['build classpath --unit=', /Missing value for --unit/],
    ['build compile --path=', /Missing value for --path/],
    ['build status', /Usage: \/ide build status <buildId>/],
    ['build status a b', /Too many arguments for \/ide build status/],
    ['build status ""', /Usage: \/ide build status <buildId>/],
    ['build cancel', /Usage: \/ide build cancel <buildId>/],
    ['build cancel a b', /Too many arguments for \/ide build cancel/],
  ]
  for (const [rawInput, pattern] of cases) {
    const parsed = parseIdeCommand(rawInput)
    assert.equal(parsed.ok, false, rawInput)
    assert.match(parsed.message, pattern, rawInput)
  }
})

test('parses /ide test grammar', () => {
  assert.deepEqual(parseIdeCommand('test list'), { ok: true, command: { kind: 'test-list' } })
  assert.deepEqual(parseIdeCommand('test list src'), {
    ok: true,
    command: { kind: 'test-list', path: 'src' },
  })
  assert.deepEqual(parseIdeCommand('test list src java'), {
    ok: true,
    command: { kind: 'test-list', path: 'src', languageId: 'java' },
  })
  assert.deepEqual(parseIdeCommand('test list . java'), {
    ok: true,
    command: { kind: 'test-list', path: '.', languageId: 'java' },
  })
  assert.deepEqual(parseIdeCommand('test list --language java'), {
    ok: true,
    command: { kind: 'test-list', languageId: 'java' },
  })
  assert.deepEqual(parseIdeCommand('test list --path src --language java'), {
    ok: true,
    command: { kind: 'test-list', path: 'src', languageId: 'java' },
  })
  assert.deepEqual(parseIdeCommand('test list --path=src --language=java'), {
    ok: true,
    command: { kind: 'test-list', path: 'src', languageId: 'java' },
  })
  assert.deepEqual(parseIdeCommand('test list --path "src/my tests"'), {
    ok: true,
    command: { kind: 'test-list', path: 'src/my tests' },
  })
  assert.deepEqual(parseIdeCommand('test run python#test'), {
    ok: true,
    command: { kind: 'test-run', providerId: 'python#test', items: [] },
  })
  assert.deepEqual(parseIdeCommand('test run python#test a,b c'), {
    ok: true,
    command: { kind: 'test-run', providerId: 'python#test', items: ['a', 'b', 'c'] },
  })
  assert.deepEqual(parseIdeCommand('test run python#test a b,a'), {
    ok: true,
    command: { kind: 'test-run', providerId: 'python#test', items: ['a', 'b'] },
  })
  assert.deepEqual(parseIdeCommand('test run python#test "test with space"'), {
    ok: true,
    command: { kind: 'test-run', providerId: 'python#test', items: ['test with space'] },
  })
  assert.deepEqual(parseIdeCommand('test result test-1'), {
    ok: true,
    command: { kind: 'test-result', runId: 'test-1' },
  })
  assert.deepEqual(parseIdeCommand('test cancel test-1'), {
    ok: true,
    command: { kind: 'test-cancel', runId: 'test-1' },
  })
})

test('rejects malformed /ide test input with readable errors', () => {
  const cases = [
    ['test', /Missing \/ide test subcommand/],
    ['test nope', /Unknown \/ide test subcommand "nope"/],
    ['test list a b c', /Too many arguments for \/ide test list/],
    ['test list --path', /Missing value for --path/],
    ['test list --language', /Missing value for --language/],
    ['test list --path src --path other', /Duplicate --path/],
    ['test list --language java --language py', /Duplicate --language/],
    ['test list --path src extra', /Unexpected argument for \/ide test list: "extra"/],
    ['test list --foo', /Unexpected argument for \/ide test list: "--foo"/],
    ['test list ""', /Path must not be empty/],
    ['test list src ""', /Language id must not be empty/],
    ['test run', /Usage: \/ide test run <providerId> \[items...\]/],
    ['test run ""', /Usage: \/ide test run <providerId>/],
    ['test run p ""', /Test item ids must be non-empty/],
    ['test run p ,', /Test item ids must be non-empty/],
    ['test result', /Usage: \/ide test result <runId>/],
    ['test result a b', /Too many arguments for \/ide test result/],
    ['test cancel', /Usage: \/ide test cancel <runId>/],
    ['test cancel a b', /Too many arguments for \/ide test cancel/],
  ]
  for (const [rawInput, pattern] of cases) {
    const parsed = parseIdeCommand(rawInput)
    assert.equal(parsed.ok, false, rawInput)
    assert.match(parsed.message, pattern, rawInput)
  }
})

test('/ide help, description, hint and skill document the build/test commands', () => {
  for (const needle of [
    '/ide status',
    '/ide problems [path]',
    '/ide lsp logs <providerId> [lines]',
    '/ide build [modules [path]]',
    '/ide build classpath [--unit <unit> | --path <path>]',
    '/ide build compile [--unit <unit> | --path <path>]',
    '/ide build status <buildId>',
    '/ide build cancel <buildId>',
    '/ide test list [path] [languageId]',
    '/ide test run <providerId> [items...]',
    '/ide test result <runId>',
    '/ide test cancel <runId>',
    'no model message is created',
  ]) {
    assert.ok(IDE_HELP_TEXT.includes(needle), `help must mention ${needle}`)
  }
  assert.match(IDE_COMMAND_DESCRIPTION, /diagnostics/i)
  assert.match(IDE_COMMAND_DESCRIPTION, /build/i)
  assert.match(IDE_COMMAND_DESCRIPTION, /test/i)
  assert.match(IDE_COMMAND_HINT, /build/)
  assert.match(IDE_COMMAND_HINT, /test/)
  for (const needle of [
    '/ide build compile',
    '/ide build status <buildId>',
    '/ide build cancel <buildId>',
    '/ide test list',
    '/ide test run <providerId> [items...]',
    '/ide test result <runId>',
    '/ide test cancel <runId>',
    'devtoolsBuildAgent',
    'testDiscover',
    'testRun',
    'testCancel',
  ]) {
    assert.ok(IDE_SKILL_CONTENT.includes(needle), `skill must mention ${needle}`)
  }
  assert.doesNotMatch(IDE_SKILL_CONTENT, /人类命令也\*\*尚未提供\*\*/)
  assert.ok(IDE_SKILL_CONTENT.includes('尚未提供'))
})
