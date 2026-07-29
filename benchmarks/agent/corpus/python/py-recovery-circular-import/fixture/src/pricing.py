from dataclasses import dataclass
from .orders import format_order
@dataclass(frozen=True)
class Money: cents: int
def calculate_total(values: list[int]) -> Money: return Money(sum(values))
