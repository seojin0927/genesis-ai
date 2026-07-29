import unittest
from src.service import ApiService
class ServiceTest(unittest.TestCase):
    def test_limit(self):
        now = [0.0]
        service = ApiService(limit=2, window_seconds=10, clock=lambda: now[0])
        self.assertEqual(service.handle('a'), 'ok:a')
        service.handle('a')
        with self.assertRaises(RuntimeError): service.handle('a')
        self.assertEqual(service.handle('b'), 'ok:b')
        now[0] = 10
        self.assertEqual(service.handle('a'), 'ok:a')
if __name__ == '__main__': unittest.main()
