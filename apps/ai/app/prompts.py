"""Versioned prompt registry.

Prompts live in version control as YAML (prompts/<id>/<version>.yaml) with an owner, a change
rationale and a status. prompts/active.yaml pins which version each environment runs, so a
rollback is a one-line, reviewed change (or an AI_PROMPT_PIN_<ID> env override in an incident).
"""
from __future__ import annotations

import os
import re
from dataclasses import dataclass
from pathlib import Path

import yaml


class PromptError(RuntimeError):
    pass


@dataclass(frozen=True)
class Prompt:
    id: str
    version: str
    owner: str
    status: str
    system: str
    user: str
    max_tokens: int
    temperature: float

    def render(self, **variables: str) -> tuple[str, str]:
        """Substitute {{name}} placeholders. A missing variable is an error; extras are ignored
        so older prompt versions can be rolled back to without changing calling code."""
        needed = set(re.findall(r"\{\{(\w+)\}\}", self.system + self.user))
        if not needed <= set(variables):
            raise PromptError(f"prompt {self.id}@{self.version} needs {sorted(needed - set(variables))}")

        def fill(template: str) -> str:
            # Single pass, so a variable's value is never re-interpreted as a template.
            return re.sub(r"\{\{(\w+)\}\}", lambda m: str(variables[m.group(1)]), template)

        return fill(self.system), fill(self.user)


class PromptRegistry:
    def __init__(self, directory: str | Path, environment: str = "development"):
        self.dir = Path(directory)
        self.environment = environment
        pins = yaml.safe_load((self.dir / "active.yaml").read_text()) if (self.dir / "active.yaml").exists() else {}
        self._pins: dict[str, str] = {**pins.get("default", {}), **pins.get(environment, {})}
        self._cache: dict[tuple[str, str], Prompt] = {}

    def active_version(self, prompt_id: str) -> str:
        override = os.getenv(f"AI_PROMPT_PIN_{prompt_id.upper()}")
        version = override or self._pins.get(prompt_id)
        if not version:
            raise PromptError(f"no active version pinned for prompt '{prompt_id}'")
        return version

    def get(self, prompt_id: str, version: str | None = None) -> Prompt:
        version = version or self.active_version(prompt_id)
        key = (prompt_id, version)
        if key not in self._cache:
            if not re.fullmatch(r"[a-z_]+", prompt_id) or not re.fullmatch(r"\d+\.\d+\.\d+", version):
                raise PromptError("invalid prompt id or version")
            path = self.dir / prompt_id / f"{version}.yaml"
            if not path.exists():
                raise PromptError(f"prompt {prompt_id}@{version} not found")
            raw = yaml.safe_load(path.read_text())
            if raw.get("status") != "approved":
                raise PromptError(f"prompt {prompt_id}@{version} is not approved")
            self._cache[key] = Prompt(
                id=raw["id"], version=raw["version"], owner=raw["owner"], status=raw["status"],
                system=raw["system"].strip(), user=raw["user"].strip(),
                max_tokens=int(raw.get("max_tokens", 600)), temperature=float(raw.get("temperature", 0.0)),
            )
        return self._cache[key]

    def all_versions(self) -> list[tuple[str, str]]:
        out = []
        for d in sorted(p for p in self.dir.iterdir() if p.is_dir()):
            out.extend((d.name, f.stem) for f in sorted(d.glob("*.yaml")))
        return out
