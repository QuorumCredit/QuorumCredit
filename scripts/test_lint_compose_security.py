#!/usr/bin/env python3
"""Unit tests for scripts/lint_compose_security.py.

Run with: python3 -m unittest scripts/test_lint_compose_security.py
"""

import unittest
from pathlib import Path

import lint_compose_security as lint


class ElasticsearchSecurityTests(unittest.TestCase):
    def test_flags_security_disabled_in_list_form(self):
        services = {
            "elasticsearch": {
                "image": "docker.elastic.co/elasticsearch/elasticsearch:8.19.26",
                "environment": ["discovery.type=single-node", "xpack.security.enabled=false"],
            }
        }
        errors = lint.check_services("x.yml", services, require_bound_ports=False)
        self.assertEqual(len(errors), 1)
        self.assertIn("xpack.security.enabled=false", errors[0])

    def test_flags_security_disabled_in_mapping_form(self):
        services = {"es": {"environment": {"xpack.security.enabled": "FALSE"}}}
        errors = lint.check_services("x.yml", services, require_bound_ports=False)
        self.assertEqual(len(errors), 1)

    def test_accepts_security_enabled(self):
        services = {"es": {"environment": ["xpack.security.enabled=true"]}}
        self.assertEqual(lint.check_services("x.yml", services, require_bound_ports=False), [])


class PortBindingTests(unittest.TestCase):
    def test_flags_port_without_host_address(self):
        services = {"prom": {"ports": ["9090:9090"]}}
        errors = lint.check_services("x.yml", services, require_bound_ports=True)
        self.assertEqual(len(errors), 1)
        self.assertIn("all interfaces", errors[0])

    def test_flags_explicit_wildcard_address(self):
        services = {"prom": {"ports": ["0.0.0.0:9090:9090"]}}
        errors = lint.check_services("x.yml", services, require_bound_ports=True)
        self.assertEqual(len(errors), 1)

    def test_accepts_loopback_address(self):
        services = {"prom": {"ports": ["127.0.0.1:9090:9090"]}}
        self.assertEqual(lint.check_services("x.yml", services, require_bound_ports=True), [])

    def test_accepts_env_driven_address_with_loopback_default(self):
        services = {"es": {"ports": ["${OBS_BIND_ADDRESS:-127.0.0.1}:9200:9200"]}}
        self.assertEqual(lint.check_services("x.yml", services, require_bound_ports=True), [])

    def test_flags_env_driven_wildcard_default(self):
        services = {"es": {"ports": ["${OBS_BIND_ADDRESS:-0.0.0.0}:9200:9200"]}}
        errors = lint.check_services("x.yml", services, require_bound_ports=True)
        self.assertEqual(len(errors), 1)

    def test_flags_env_driven_address_without_default(self):
        # An unset ${VAR} with no default expands to an empty address (all interfaces).
        services = {"es": {"ports": ["${OBS_BIND_ADDRESS}:9200:9200"]}}
        errors = lint.check_services("x.yml", services, require_bound_ports=True)
        self.assertEqual(len(errors), 1)

    def test_udp_and_container_only_ports(self):
        services = {
            "jaeger": {"ports": ["127.0.0.1:6831:6831/udp", "16686"]},
        }
        self.assertEqual(lint.check_services("x.yml", services, require_bound_ports=True), [])

    def test_port_rule_is_skipped_when_not_required(self):
        services = {"app": {"ports": ["4000:4000"]}}
        self.assertEqual(lint.check_services("x.yml", services, require_bound_ports=False), [])


class RedisAuthTests(unittest.TestCase):
    def test_flags_redis_without_auth(self):
        services = {"redis": {"image": "redis:7-alpine"}}
        errors = lint.check_services("x.yml", services, require_bound_ports=False)
        self.assertEqual(len(errors), 1)
        self.assertIn("requirepass", errors[0])

    def test_accepts_redis_with_requirepass(self):
        services = {
            "redis": {
                "image": "redis:7-alpine",
                "command": ["sh", "-c", "exec redis-server --requirepass \"$$REDIS_PASSWORD\""],
            }
        }
        self.assertEqual(lint.check_services("x.yml", services, require_bound_ports=False), [])

    def test_flags_redis_published_on_all_interfaces(self):
        services = {
            "redis": {
                "image": "redis:7-alpine",
                "command": "redis-server --requirepass secret",
                "ports": ["6379:6379"],
            }
        }
        errors = lint.check_services("x.yml", services, require_bound_ports=False)
        self.assertEqual(len(errors), 1)
        self.assertIn("127.0.0.1", errors[0])

    def test_accepts_redis_bound_to_loopback(self):
        services = {
            "redis": {
                "image": "redis:7-alpine",
                "command": "redis-server --requirepass secret",
                "ports": ["127.0.0.1:6379:6379"],
            }
        }
        self.assertEqual(lint.check_services("x.yml", services, require_bound_ports=False), [])


class RepositoryFilesTests(unittest.TestCase):
    """The compose files shipped in this repository must pass the lint."""

    def test_repository_compose_files_pass(self):
        # TODO(#2323): add "server/docker-compose.yml" back once Redis requires auth.
        for rel in ["docker-compose.observability.yml"]:
            with self.subTest(file=rel):
                path = Path(lint.REPO_ROOT) / rel
                self.assertEqual(lint.lint_file(path), [])


if __name__ == "__main__":
    unittest.main()
