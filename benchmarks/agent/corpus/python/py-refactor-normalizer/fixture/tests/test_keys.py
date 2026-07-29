import unittest
from src.identifiers import normalize_identifier
from src.users import user_key
from src.projects import project_key
class KeyTest(unittest.TestCase):
    def test_keys(self):
        self.assertEqual(user_key(' Ada '), 'user:ada')
        self.assertEqual(project_key(' X '), 'project:x')
        self.assertEqual(normalize_identifier(' Z '), 'z')
        with self.assertRaises(ValueError): user_key(' ')
if __name__ == '__main__': unittest.main()
