"""Profile-scoped configuration, resolved for each request rather than at import."""

from dataclasses import dataclass
from pathlib import Path
import shutil

from agent.runtime_cwd import resolve_agent_cwd
from agent.secret_scope import get_secret
from hermes_cli.config import load_config_readonly
from hermes_constants import get_hermes_home

from . import enabled_here

MODES = {"plan", "ask", "auto-edit", "auto", "full"}
ENGINES = {"xratu", "claude", "codex", "opencode", "antigravity"}


@dataclass(frozen=True)
class Settings:
    node: str
    options: dict
    profile: str
    timeout: float


def load_settings() -> Settings:
    if not enabled_here():
        raise RuntimeError("Xratu is not enabled in this Hermes profile")
    raw = load_config_readonly().get("xratu", {})
    if not isinstance(raw, dict):
        raise ValueError("config.yaml: xratu must be a mapping")
    allowed = {"url", "data_dir", "project_path", "project_id", "connection_id", "engine_id",
               "mode", "thinking_level", "timeout_seconds", "node_command", "auto_start", "server_command", "model_metadata"}
    unknown = set(raw) - allowed
    if unknown:
        raise ValueError(f"Unknown xratu setting(s): {', '.join(sorted(unknown))}")
    for name in allowed - {"timeout_seconds", "auto_start", "model_metadata"}:
        if name in raw and (not isinstance(raw[name], str) or not raw[name].strip()):
            raise ValueError(f"xratu.{name} must be a nonempty string")
    if 'model_metadata' in raw and not isinstance(raw['model_metadata'],dict):
        raise ValueError('xratu.model_metadata must be a mapping')
    mode, engine = raw.get("mode", "ask"), raw.get("engine_id", "xratu")
    if mode not in MODES or engine not in ENGINES:
        raise ValueError("Invalid xratu.mode or xratu.engine_id")
    timeout = raw.get("timeout_seconds", 900)
    if isinstance(timeout, bool) or not isinstance(timeout, (int, float)) or not 1 <= timeout <= 86400:
        raise ValueError("xratu.timeout_seconds must be between 1 and 86400")
    command = raw.get('node_command', 'node')
    if ('/' in command or '\\' in command) and not Path(command).expanduser().is_absolute():
        raise ValueError('xratu.node_command must be a command name or an absolute path')
    node = shutil.which(str(Path(command).expanduser()) if '/' in command or '\\' in command else command)
    if not node:
        raise RuntimeError("Node.js 22+ is required; set xratu.node_command to its absolute path")
    auto_start = raw.get('auto_start', True)
    if not isinstance(auto_start, bool):
        raise ValueError('xratu.auto_start must be true or false')
    options = {"mode": mode, "engineId": engine, "projectPath": str(resolve_agent_cwd().resolve())}
    options['autoStart'] = auto_start
    options['serverCommand'] = shutil.which(raw.get('server_command', 'xratu')) or raw.get('server_command', 'xratu')
    for key, wire in {"url": "url", "data_dir": "dataDir", "project_path": "projectPath",
                      "project_id": "projectId", "connection_id": "connectionId",
                      "thinking_level": "thinkingLevel"}.items():
        if key in raw:
            options[wire] = str(Path(raw[key]).expanduser().resolve()) if key in {"data_dir", "project_path"} else raw[key]
    if options.get('thinkingLevel') == 'default':
        options['thinkingLevel'] = None
    # Use Hermes' bound secret scope. The helper never inherits ambient XRATU_* values.
    token = get_secret("XRATU_TOKEN")
    if token:
        options["token"] = token
    return Settings(node, options, str(get_hermes_home().resolve()), float(timeout))
