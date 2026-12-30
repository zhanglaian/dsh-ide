// W7：runs 领域注册面（`devtoolsRunDomain` + `devtoolsRunAnchors`）的装配测试。
// v1 语言 / 构建 / 工具链注册面已删除；这里钉住新领域服务随插件 scope 回收、
// core 自动播种、注册/注销语义。
import assert from 'node:assert/strict'
import test from 'node:test'

import { RunDomainPlugin } from '../lib/domain/service.js'
import { RunDomainRegistry } from '../lib/domain/run-domain.js'
import { RunAnchorRegistry } from '@zhangzhian/dsh-ide-shared/run-anchor'

function fakeContext() {
  const services = new Map()
  const disposers = []
  const ctx = {
    provide(name, value) {
      services.set(name, value)
      return () => {
        services.delete(name)
      }
    },
    effect(setup) {
      const dispose = setup()
      disposers.push(typeof dispose === 'function' ? dispose : () => {})
      return dispose
    },
  }
  return {
    ctx,
    services,
    unload() {
      for (const dispose of disposers.reverse()) dispose()
      disposers.length = 0
    },
  }
}

const anchor = {
  id: 'fake',
  want: 'fake',
  matches: (file) => file.endsWith('.fake'),
  materialize: async () => ({ ok: false, reason: 'not needed' }),
}

test('★ RunDomainPlugin provide devtoolsRunDomain + devtoolsRunAnchors；core 已播种', () => {
  const host = fakeContext()
  RunDomainPlugin.apply(host.ctx, {})
  const domain = host.services.get('devtoolsRunDomain')
  const anchors = host.services.get('devtoolsRunAnchors')
  assert.ok(domain instanceof RunDomainRegistry)
  assert.ok(anchors instanceof RunAnchorRegistry)
  assert.equal(domain.runType('npm-script')?.via, 'command')
  assert.equal(domain.via('source')?.argvAtLaunch, true)
  assert.equal(domain.devLoop('jvm'), undefined)
  const off = anchors.register(anchor)
  assert.equal(anchors.anchorFor('a.fake', 'fake'), anchor)
  off()
  assert.equal(anchors.anchorFor('a.fake', 'fake'), undefined)
})

test('★ 领域注册：runTypes/vias/devLoops 可登记并查询；注销幂等、重复 id 抛', () => {
  const domain = new RunDomainRegistry()
  const off = domain.register({
    id: 'probe',
    runTypes: [{ id: 'probe-run', label: 'Probe', via: 'probe', recordKind: 'probe' }],
    vias: [{ id: 'probe', label: 'Probe', mode: 'spawn' }],
    devLoops: [{ id: 'probe-loop', label: 'Probe loop', runTypes: ['probe-run'], strategies: ['restart'] }],
  })
  assert.equal(domain.runType('probe-run')?.recordKind, 'probe')
  assert.equal(domain.via('probe')?.mode, 'spawn')
  assert.equal(domain.devLoopForRunType('probe-run')?.id, 'probe-loop')
  assert.throws(
    () => domain.register({ id: 'dup', runTypes: [{ id: 'probe-run', label: 'Dup', via: 'probe' }] }),
    /already registered/u,
  )
  off()
  off()
  assert.equal(domain.runType('probe-run'), undefined)
  assert.equal(domain.via('probe'), undefined)
  assert.equal(domain.devLoop('probe-loop'), undefined)
  // core 模板不受影响
  assert.equal(domain.runType('command')?.via, 'command')
})

test('★ 插件停用后服务消失；重新挂载拿到干净的新注册表', () => {
  const first = fakeContext()
  RunDomainPlugin.apply(first.ctx, {})
  const firstDomain = first.services.get('devtoolsRunDomain')
  firstDomain.register({ id: 'probe', vias: [{ id: 'probe', label: 'Probe', mode: 'spawn' }] })
  first.unload()
  assert.equal(first.services.has('devtoolsRunDomain'), false)
  assert.equal(first.services.has('devtoolsRunAnchors'), false)

  const second = fakeContext()
  RunDomainPlugin.apply(second.ctx, {})
  const secondDomain = second.services.get('devtoolsRunDomain')
  assert.ok(secondDomain instanceof RunDomainRegistry)
  assert.notEqual(secondDomain, firstDomain)
  assert.equal(secondDomain.via('probe'), undefined)
})

test('★ 插件名与形状', () => {
  assert.equal(RunDomainPlugin.name, 'dsh-ide-runs/run-domain')
  assert.equal(typeof RunDomainPlugin.apply, 'function')
})
