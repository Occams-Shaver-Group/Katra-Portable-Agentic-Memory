"""Load SKILL.md runbooks and build the closed skill catalog for the model."""
from __future__ import annotations

from pathlib import Path


def parse_skill_markdown(path: str | Path) -> dict:
    path = Path(path)
    text = path.read_text(encoding="utf-8")
    if not text.startswith("---\n"):
        raise ValueError("SKILL.md must start with frontmatter: %s" % path)
    try:
        front, body = text[4:].split("\n---\n", 1)
    except ValueError as exc:
        raise ValueError("unterminated frontmatter: %s" % path) from exc
    fields: dict[str, str] = {}
    for line in front.splitlines():
        if not line.strip() or line.lstrip().startswith("#"):
            continue
        if ":" not in line:
            raise ValueError("malformed frontmatter line in %s: %r" % (path, line))
        key, value = line.split(":", 1)
        key, value = key.strip(), value.strip()
        if key in fields:
            raise ValueError("duplicate frontmatter key %s in %s" % (key, path))
        fields[key] = value
    for required in ("name", "title", "category", "risk", "executable", "when"):
        if not fields.get(required):
            raise ValueError("missing %s in %s" % (required, path))
    if fields["risk"] not in ("readonly", "mutating"):
        raise ValueError("invalid risk in %s: %s" % (path, fields["risk"]))
    if fields["executable"].lower() not in ("true", "false"):
        raise ValueError("executable must be true/false in %s" % path)
    skill = dict(fields)
    skill["executable"] = fields["executable"].lower() == "true"
    skill["path"] = str(path)
    skill["body"] = body.strip()
    return skill


def load_catalog(skills_dir: str | Path) -> list[dict]:
    root = Path(skills_dir)
    if not root.is_dir():
        raise ValueError("skills directory not found: %s" % root)
    skills: list[dict] = []
    for skill_file in sorted(root.glob("*/SKILL.md")):
        skills.append(parse_skill_markdown(skill_file))
    names = [s["name"] for s in skills]
    if len(names) != len(set(names)):
        raise ValueError("duplicate skill names in %s" % root)
    for skill in skills:
        if skill["name"] != Path(skill["path"]).parent.name:
            raise ValueError(
                "skill name %s does not match folder %s"
                % (skill["name"], Path(skill["path"]).parent.name)
            )
    return sorted(skills, key=lambda s: s["name"])


def executable_catalog(skills: list[dict]) -> dict[str, dict]:
    return {s["name"]: s for s in skills if s["executable"]}


def catalog_text(skills: list[dict], max_per_line: int = 140) -> str:
    lines = []
    for skill in skills:
        if not skill["executable"]:
            continue
        risk = "MUT" if skill["risk"] == "mutating" else "RO"
        line = "%s [%s] %s" % (skill["name"], risk, skill["when"])
        lines.append(line[:max_per_line])
    return "\n".join(lines)
