from __future__ import annotations

import socket

import pytest
from support import FakeServer, fake_layer_for, fixture_meta, fixture_records

from crimemap.arcgis import Layer

# Variables the CLI reads for its defaults. A test run inside GitHub Actions
# must not append fixture refreshes to the real job summary, nor pick up a
# developer's data directory.
AMBIENT_ENV = ("GITHUB_STEP_SUMMARY", "CRIMEMAP_DATA_DIR")


@pytest.fixture(autouse=True)
def hermetic_env(monkeypatch):
    for name in AMBIENT_ENV:
        monkeypatch.delenv(name, raising=False)


@pytest.fixture(autouse=True)
def no_network(monkeypatch):
    """Fail loudly if anything under test reaches for the real network."""

    def refuse(*args, **kwargs):
        raise AssertionError("tests must not open network connections; inject a fake instead")

    monkeypatch.setattr(socket, "getaddrinfo", refuse)
    monkeypatch.setattr(socket.socket, "connect", refuse)


@pytest.fixture
def records() -> list[dict]:
    return fixture_records()


@pytest.fixture
def server(records) -> FakeServer:
    return FakeServer(records, fixture_meta())


@pytest.fixture
def layer(server) -> Layer:
    return fake_layer_for(server)
