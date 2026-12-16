"""The bench tools call the app's functions with arguments those functions still take."""

import ast
import importlib
import inspect
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def stale_arguments(source: str):
    """Keyword arguments that functions imported by name from app.* no longer take: (function, argument)."""
    tree = ast.parse(source)
    imported = {}
    for node in ast.walk(tree):
        if isinstance(node, ast.ImportFrom) and (node.module or "").startswith("app."):
            for name in node.names:
                imported[name.asname or name.name] = (node.module, name.name)
    stale = []
    for node in ast.walk(tree):
        if not (isinstance(node, ast.Call) and isinstance(node.func, ast.Name) and node.func.id in imported):
            continue
        module, name = imported[node.func.id]
        params = inspect.signature(getattr(importlib.import_module(module), name)).parameters
        if any(p.kind is p.VAR_KEYWORD for p in params.values()):
            continue
        stale += [(name, k.arg) for k in node.keywords if k.arg and k.arg not in params]
    return stale


class BenchToolsTest(unittest.TestCase):
    def test_llm_bench_matches_the_app(self):
        source = (ROOT / "tools" / "llm_bench.py").read_text(encoding="utf-8")
        self.assertIn("generate_meeting_summary(", source)
        self.assertEqual(stale_arguments(source), [])

    def test_a_removed_argument_is_found(self):
        source = "from app.ollama_client import generate_meeting_summary\ngenerate_meeting_summary([], {}, local_only=True)\n"
        self.assertEqual(stale_arguments(source), [("generate_meeting_summary", "local_only")])


if __name__ == "__main__":
    unittest.main()
