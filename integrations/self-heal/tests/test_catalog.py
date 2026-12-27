import tempfile
import unittest
from pathlib import Path

from helpers import ROOT, write_temp_skill

from selfheal.actions import HANDLERS
from selfheal.catalog import (catalog_text, executable_catalog, load_catalog,
                              parse_skill_markdown)

SKILLS_DIR = ROOT / "skills-md"


class TestCatalog(unittest.TestCase):
    def test_real_catalog_loads_all_runbooks(self):
        skills = load_catalog(SKILLS_DIR)
        names = {s["name"] for s in skills}
        expected = {
            "host-health-triage", "tailnet-network-doctor",
            "docker-service-recovery", "katra-health-recovery",
            "storage-nvme-guard", "boot-forensics-capture",
            "backup-archive-check", "safe-recovery-ladder",
            "incident-reporting", "untrusted-data-guard",
            "safe-reboot", "wait-and-recheck",
        }
        self.assertTrue(expected.issubset(names))
        for skill in skills:
            self.assertIn(skill["risk"], ("readonly", "mutating"))
            self.assertEqual(skill["name"], Path(skill["path"]).parent.name)

    def test_every_executable_skill_has_a_handler_and_vice_versa(self):
        skills = load_catalog(SKILLS_DIR)
        ex = executable_catalog(skills)
        self.assertEqual(set(ex), set(HANDLERS))

    def test_advisory_skills_are_not_in_model_catalog(self):
        skills = load_catalog(SKILLS_DIR)
        text = catalog_text(skills)
        for advisory in ("safe-recovery-ladder", "incident-reporting",
                         "untrusted-data-guard"):
            self.assertNotIn(advisory, text)
        for ex in ("tailnet-network-doctor", "katra-health-recovery",
                   "boot-forensics-capture"):
            self.assertIn(ex, text)

    def test_parser_rejects_bad_frontmatter(self):
        with tempfile.TemporaryDirectory() as tmp:
            p = Path(tmp) / "bad" / "SKILL.md"
            p.parent.mkdir()
            p.write_text("---\nname: bad\n---\n\nbody\n")
            with self.assertRaises(ValueError):
                parse_skill_markdown(p)
            p2 = Path(tmp) / "bad2" / "SKILL.md"
            p2.parent.mkdir()
            p2.write_text(
                "---\nname: bad2\ntitle: X\ncategory: x\nrisk: nope\n"
                "executable: true\nwhen: x\n---\n\nbody\n")
            with self.assertRaises(ValueError):
                parse_skill_markdown(p2)

    def test_duplicate_skill_names_and_folder_mismatch_rejected(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            write_temp_skill(root, "a", "same")
            write_temp_skill(root, "b", "same")
            with self.assertRaises(ValueError):
                load_catalog(root)
            root2 = Path(tmp) / "r2"
            write_temp_skill(root2, "a", "other")
            with self.assertRaises(ValueError):
                load_catalog(root2)

    def test_boolean_executable_values_are_strict(self):
        with tempfile.TemporaryDirectory() as tmp:
            p = write_temp_skill(Path(tmp), "a", executable="yes")
            with self.assertRaises(ValueError):
                parse_skill_markdown(p)


if __name__ == "__main__":
    unittest.main()
