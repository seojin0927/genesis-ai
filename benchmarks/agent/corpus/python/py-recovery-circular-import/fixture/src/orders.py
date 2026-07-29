from .pricing import Money
def format_order(amount: Money) -> str: return f'order:{amount.cents}'
