import unittest
from src.pagination import paginate
class PaginationTest(unittest.TestCase):
    def test_pages(self):
        self.assertEqual(paginate([1,2,3,4], 1, 2), [1,2])
        self.assertEqual(paginate([1,2,3,4], 3, 2), [])
        with self.assertRaises(ValueError): paginate([1], 1, 0)
if __name__ == '__main__': unittest.main()
