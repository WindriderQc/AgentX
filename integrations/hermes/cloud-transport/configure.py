"""Materialize a dedicated Hermes profile with only a loopback relay credential."""
import argparse
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile
from urllib.parse import urlsplit

import yaml


def render(template, routes, key):
    model = template["model"]
    endpoint = model["base_url"]
    parsed = urlsplit(endpoint)
    if (model["provider"] != "openai-codex" or model["default"] != "agentx-primary"
            or not parsed.port or endpoint != f"http://127.0.0.1:{parsed.port}"
            or template["fallback_providers"] or not re.fullmatch(r"[a-zA-Z0-9_-]{32,}", key)):
        raise ValueError("A dedicated, empty relay template and a local relay key are required")
    main = routes["main"]
    if main["provider"] != "openai" or not main["id"]:
        raise ValueError("Missing subscription route")
    model.update(default=main["id"], context_length=main["context"])
    if backup := routes.get("backup"):
        if (backup["provider"] == "openai" and backup.get("endpoint") == "https://chatgpt.com/backend-api/codex"
                and backup["id"] != main["id"]):
            provider = "openai-codex"
        elif backup["provider"] == "openrouter" and backup["id"].endswith(":free"):
            provider = "openrouter"
        else:
            raise ValueError("Metered fallback is not admitted")
        template["fallback_providers"].append({
            "provider": provider, "model": backup["id"], "base_url": endpoint, "key_env": "RELAY_KEY"
        })
    # One local API key. The subscription owner rotates OAuth outside this profile.
    pool = {"id": "relay", "label": "relay", "auth_type": "api_key", "priority": 0, "source": "manual",
            "access_token": key, "base_url": endpoint}
    return template, {"version": 1, "credential_pool": {"openai-codex": [pool]}}


def put(path, contents):
    with tempfile.NamedTemporaryFile("w", dir=path.parent, delete=False) as handle:
        handle.write(contents)
    os.replace(handle.name, path)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("home", type=Path)
    parser.add_argument("--hermes", metavar="OWNER_CONFIG")
    parser.add_argument("legacy", nargs="*", metavar="SDK_ROOT_CONFIG_AGENT")
    args = parser.parse_args()
    if args.hermes is not None:
        if args.legacy or not Path(args.hermes).is_absolute():
            parser.error("Choose a single absolute Hermes owner configuration")
        source = ["--hermes", args.hermes]
    elif len(args.legacy) == 3:
        source = args.legacy
    else:
        parser.error("Choose --hermes OWNER_CONFIG or SDK_ROOT CONFIG AGENT")
    template = yaml.safe_load((args.home / "config.yaml.template").read_text())
    routes = json.loads(subprocess.check_output([
        "node", str(Path(__file__).with_name("server.cjs")), *source, "--describe"]))
    config, auth = render(template, routes, os.environ["RELAY_KEY"])
    path = args.home / "auth.json"
    if path.exists():
        previous = json.loads(path.read_text())
        pool = previous.get("credential_pool", {})
        if (previous.get("providers") or set(pool) != {"openai-codex"} or len(pool["openai-codex"]) != 1
                or pool["openai-codex"][0].get("id") != "relay" or pool["openai-codex"][0].get("refresh_token")):
            raise ValueError("Refusing to replace an unrelated credential store")
    put(path, json.dumps(auth))
    put(args.home / "config.yaml", yaml.safe_dump(config))


if __name__ == "__main__":
    main()
