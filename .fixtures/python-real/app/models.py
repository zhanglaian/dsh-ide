"""声明索引夹具：一个模块里多个类 + 嵌套类。

真实项目的 `models.py` 往往一屏放三四个类，模型类里还会再嵌一层值对象。
文件搜索只能看到 `models.py`，类搜索要能直接跳到 `Order`。
"""


class AuditMixin:
    """审计字段混入。"""

    class Snapshot:
        """嵌套类：序列化时用的快照。"""


class Order(AuditMixin):
    """订单。"""

    class Line:
        """订单行（嵌套类）。"""

    class Total:
        """金额小计（同层再嵌一个）。"""

    def total(self) -> int:
        return 0


class Customer:
    """客户。"""
