import unittest

from words import title_words


class TestTitleWords(unittest.TestCase):
    def test_basic(self):
        self.assertEqual(title_words("hello WORLD"), "Hello World")
        self.assertEqual(title_words("  foo   bar "), "Foo Bar")
        self.assertEqual(title_words(""), "")

    def test_single(self):
        self.assertEqual(title_words("a"), "A")


if __name__ == "__main__":
    unittest.main()
