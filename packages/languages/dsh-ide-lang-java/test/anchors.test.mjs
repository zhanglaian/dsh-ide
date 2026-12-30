/**
 * Java 运行锚点扫描（从 shared 迁回 lang-java 后）。
 *
 * 这里钉住 gutter 与宿主 materialize 共用的行号 / 主类 / Spring Boot 事实。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

const { javaAnchorMarks, javaRunAnchors } = await import('../lib/anchors.js')

const SPRING_JAVA = `package com.shop.order;

import org.springframework.boot.SpringApplication;

@SpringBootApplication
public class OrderServiceApplication {
    public static void main(String[] args) {
        SpringApplication.run(OrderServiceApplication.class, args);
    }
}
`

const PLAIN_JAVA = `package com.shop.tool;

public class Tool {
    public static void main(String[] args) {
        System.out.println("hi");
    }
}
`

const NOT_RUNNABLE = `package com.shop.tool;

public final class Util {
    private Util() {}
    public static int add(int a, int b) { return a + b; }
}
`

test('Spring Boot 类：锚点落在类声明行，主类带包名', () => {
  const anchors = javaRunAnchors('OrderServiceApplication.java', SPRING_JAVA)
  assert.equal(anchors.length, 1)
  assert.equal(anchors[0].line, 6)
  assert.equal(anchors[0].mainClass, 'com.shop.order.OrderServiceApplication')
  assert.equal(anchors[0].springBoot, true)
  assert.equal(anchors[0].primary, true)
})

test('普通 main：锚点落在 main 方法行，不是类声明行', () => {
  const anchors = javaRunAnchors('Tool.java', PLAIN_JAVA)
  assert.equal(anchors.length, 1)
  assert.equal(anchors[0].line, 4)
  assert.equal(anchors[0].mainClass, 'com.shop.tool.Tool')
  assert.equal(anchors[0].springBoot, false)
})

test('没有 main 也没有 boot 注解：不给锚点；非 .java 文件不给锚点', () => {
  assert.deepEqual(javaRunAnchors('Util.java', NOT_RUNNABLE), [])
  assert.deepEqual(javaRunAnchors('OrderServiceApplication.kt', SPRING_JAVA), [])
})

test('gutter 通用锚点：kind=java + 主类 + 同一行号', () => {
  assert.deepEqual(javaAnchorMarks('Tool.java', PLAIN_JAVA), [
    {
      kind: 'java',
      line: 4,
      label: "Run 'Tool'",
      primary: true,
      mainClass: 'com.shop.tool.Tool',
    },
  ])
})
