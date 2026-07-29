import unittest
from src.batch import Batch
class BatchTest(unittest.TestCase):
    def test_isolation(self):
        first, second = Batch(), Batch(); first.add('x')
        self.assertEqual(second.snapshot(), [])
        copy = first.snapshot(); copy.append('y')
        self.assertEqual(first.snapshot(), ['x'])
if __name__ == '__main__': unittest.main()
