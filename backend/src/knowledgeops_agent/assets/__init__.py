"""只保存计算资产的元数据，正文独立于工作区与材料索引。"""


class AssetError(Exception):
    def __init__(self, status, code, **details):
        super().__init__(code)
        self.status, self.code, self.details = status, code, details
