#!/usr/bin/env python3
"""Lint Docker Compose files for unsafe defaults.

Rules (issues #2321 and #2323):

* No service may set ``xpack.security.enabled=false`` (Elasticsearch auth off).
* In files listed in ``REQUIRE_BOUND_PORTS``, every published port must name an
  explicit host address. A port with no host address, or one bound to
  ``0.0.0.0`` / ``::``, is rejected. An environment-driven address such as
  ``${OBS_BIND_ADDRESS:-127.0.0.1}`` counts as explicit, so a deployment can opt
  out by setting the variable.
* A Redis service must require authentication (``requirepass`` or an ACL file),
  and any published Redis port must bind to loopback only.

Usage: ``python3 scripts/lint_compose_security.py [compose_file ...]``.
With no arguments it checks ``COMPOSE_FILES`` relative to the repository root.
"""

import re
import sys
from pathlib import Path

import yaml

REPO_ROOT = Path(__file__).resolve().parent.parent

COMPOSE_FILES = [
    "docker-compose.observability.yml",
    "server/docker-compose.yml",
]

# Files where every published port must bind to an explicit host address.
REQUIRE_BOUND_PORTS = {"docker-compose.observability.yml"}

LOOPBACK_ADDRESSES = {"127.0.0.1", "::1"}
WILDCARD_ADDRESSES = {"", "0.0.0.0", "::"}

# ${VAR} or ${VAR:-default}. An unset ${VAR} with no default expands to "",
# which binds on all interfaces, so it is treated the same as an empty default.
ENV_REF = re.compile(r"^\$\{[A-Za-z_][A-Za-z0-9_]*(?::-(?P<default>[^}]*))?\}$")


def _effective_host_ip(host_ip):
    """Resolve an env-driven host address to the value compose will bind to.

    Returns the address string. ``${VAR:?msg}`` (required) is returned as-is
    because compose refuses to start when it is unset.
    """
    match = ENV_REF.match(host_ip.strip())
    if match:
        return match.group("default") or ""
    return host_ip


def _env_items(environment):
    """Normalise a compose ``environment`` block (list or mapping) to a dict."""
    if environment is None:
        return {}
    if isinstance(environment, dict):
        return {str(k): ("" if v is None else str(v)) for k, v in environment.items()}
    items = {}
    for entry in environment:
        text = str(entry)
        if "=" in text:
            key, value = text.split("=", 1)
            items[key] = value
        else:
            items[text] = ""
    return items


def _split_port_spec(spec):
    """Split a short-syntax port spec on colons that are not inside ``${...}``."""
    # Drop the protocol suffix (e.g. "/udp") before splitting.
    body = str(spec).split("/", 1)[0]
    return re.split(r":(?![^{]*\})", body)


def _host_address(port):
    """Return (published, host_ip) for a port entry; host_ip is None when absent."""
    if isinstance(port, dict):
        published = port.get("published")
        host_ip = port.get("host_ip")
        return published is not None, None if host_ip is None else str(host_ip)
    parts = _split_port_spec(port)
    if len(parts) == 1:
        return False, None  # container port only: not published
    if len(parts) == 2:
        return True, None  # "host:container" with no address
    return True, parts[0]  # "ip:host:container"


def _command_text(command):
    if command is None:
        return ""
    if isinstance(command, list):
        return " ".join(str(part) for part in command)
    return str(command)


def check_services(path_label, services, require_bound_ports):
    """Return a list of human-readable error strings for one compose file."""
    errors = []
    for name, svc in (services or {}).items():
        if not isinstance(svc, dict):
            continue
        env = _env_items(svc.get("environment"))
        if env.get("xpack.security.enabled", "").lower() == "false":
            errors.append(
                f"{path_label}: service '{name}' sets xpack.security.enabled=false; "
                "Elasticsearch must run with security enabled"
            )

        image = str(svc.get("image", ""))
        ports = svc.get("ports") or []

        if require_bound_ports:
            for port in ports:
                published, host_ip = _host_address(port)
                if not published:
                    continue
                if host_ip is None:
                    errors.append(
                        f"{path_label}: service '{name}' publishes port {port!r} on all "
                        "interfaces; bind it to an explicit address such as 127.0.0.1"
                    )
                elif _effective_host_ip(host_ip).strip() in WILDCARD_ADDRESSES:
                    errors.append(
                        f"{path_label}: service '{name}' binds port {port!r} to "
                        f"'{host_ip}' (all interfaces); bind to 127.0.0.1 instead"
                    )

        if image.split("/")[-1].startswith("redis"):
            command = _command_text(svc.get("command"))
            if "requirepass" not in command and "--aclfile" not in command:
                errors.append(
                    f"{path_label}: redis service '{name}' has no requirepass or ACL "
                    "file; unauthenticated Redis must not be exposed"
                )
            for port in ports:
                published, host_ip = _host_address(port)
                if published and (
                    host_ip is None
                    or _effective_host_ip(host_ip).strip() not in LOOPBACK_ADDRESSES
                ):
                    errors.append(
                        f"{path_label}: redis service '{name}' publishes port {port!r}; "
                        "publish Redis only on 127.0.0.1 or not at all"
                    )
    return errors


def _label(path):
    """Repo-relative label for a path when possible, else the path as given."""
    resolved = Path(path).resolve()
    try:
        return resolved.relative_to(REPO_ROOT).as_posix()
    except ValueError:
        return str(path)


def _requires_bound_ports(path):
    """True when ``path`` is one of REQUIRE_BOUND_PORTS (matched by path suffix)."""
    posix = Path(path).resolve().as_posix()
    return any(posix == entry or posix.endswith("/" + entry) for entry in REQUIRE_BOUND_PORTS)


def lint_file(path):
    """Lint one compose file and return its error list."""
    with open(path, "r", encoding="utf-8") as handle:
        document = yaml.safe_load(handle) or {}
    return check_services(
        _label(path), document.get("services"), _requires_bound_ports(path)
    )


def main(argv):
    paths = [Path(p) for p in argv] or [REPO_ROOT / p for p in COMPOSE_FILES]
    failed = False
    for path in paths:
        errors = lint_file(path)
        if errors:
            failed = True
            for error in errors:
                print(f"ERROR: {error}", file=sys.stderr)
        else:
            print(f"OK: {path} passed compose security lint.")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
