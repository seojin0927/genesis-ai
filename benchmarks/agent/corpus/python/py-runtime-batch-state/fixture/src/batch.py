class Batch:
    def __init__(self, items: list[str] = []):
        self.items = items
    def add(self, item: str) -> None: self.items.append(item)
    def snapshot(self) -> list[str]: return self.items
