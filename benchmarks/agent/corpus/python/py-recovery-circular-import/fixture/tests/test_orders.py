import unittest
from src.orders import format_order
from src.pricing import Money, calculate_total
class OrderTest(unittest.TestCase):
    def test_total(self):
        total = calculate_total([10, 20])
        self.assertEqual(total, Money(30))
        self.assertEqual(format_order(total), 'order:30')
if __name__ == '__main__': unittest.main()
