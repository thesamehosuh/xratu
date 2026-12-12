#!/usr/bin/env python3
"""Run the plugin against real Hermes and a real isolated Xratu headless service."""
import argparse
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile

parser = argparse.ArgumentParser()
parser.add_argument("--xratu-source", type=Path, required=True)
parser.add_argument("--catalog", action="store_true", help="Install one Git package through Hermes in a fresh profile")
args = parser.parse_args()
root = Path(__file__).resolve().parents[1]
entry = args.xratu_source.resolve() / "out/desktop/host/headless-server.cjs"
if not entry.is_file():
    raise SystemExit("Build Xratu with npm run build:desktop before running the live fixture")
environment = {**os.environ, "XRATU_HEADLESS_ENTRY": str(entry)}
fixture = subprocess.Popen(["node", str(root / "tests/server-fixture.mjs")], env=environment,
                           stdout=subprocess.PIPE, text=True, encoding="utf-8")
try:
    while True:
        line = fixture.stdout.readline()
        if not line:
            raise SystemExit("Xratu test fixture did not start")
        try:
            ready = json.loads(line)
        except json.JSONDecodeError:
            continue
        if "dataDir" in ready:
            break
    with tempfile.TemporaryDirectory(prefix="hermes-xratu-home-") as temp:
        home = Path(temp)
        config = ""
        if args.catalog:
            environment["HERMES_HOME"] = str(home)
        else:
            plugin = home / "plugins/model-providers/xratu"
            plugin.parent.mkdir(parents=True)
            shutil.copytree(root, plugin, ignore=shutil.ignore_patterns(".git", "node_modules", "__pycache__"))
            shutil.copytree(root / "controls", home / "plugins/xratu-controls")
            config = "plugins:\n  enabled: [xratu-controls]\n"
        (home / "config.yaml").write_text(config + "xratu:\n  data_dir: " + json.dumps(ready["dataDir"])
            + "\n  project_path: " + json.dumps(ready["projectPath"]) + "\n  timeout_seconds: 20\n", encoding="utf-8")
        environment.update({"XRATU_HERMES_TEST_HOME": str(home), "XRATU_TEST_ROOT": ready["root"],
                            "XRATU_TEST_DATA_DIR": ready["dataDir"], "XRATU_TEST_PROJECT": ready["projectPath"]})

        def hermes(*arguments):
            subprocess.run(["hermes", *arguments], env=environment, check=True)

        def check_catalog(state):
            environment["XRATU_CATALOG_STATE"] = state
            hermes("--run-module", "unittest", "discover", "-v", "-s", str(root / "tests"), "-p", "catalog_lifecycle.py")

        if args.catalog:
            repo = args.xratu_source.resolve() / "out/hermes-catalog/xratu.git"
            hermes("plugins", "install", repo.as_uri(), "--enable", "--yes-deps")
            check_catalog("enabled")
        hermes("--run-module", "unittest", "discover", "-v", "-s", str(root / "tests"), "-p", "test_*.py")
        if args.catalog:
            hermes("plugins", "disable", "xratu")
            check_catalog("disabled")
            hermes("plugins", "enable", "xratu", "--no-allow-tool-override")
            check_catalog("enabled")
            hermes("plugins", "remove", "xratu")
            check_catalog("removed")
finally:
    fixture.terminate()
    try:
        fixture.wait(timeout=10)
    except subprocess.TimeoutExpired:
        fixture.kill()
        fixture.wait()
