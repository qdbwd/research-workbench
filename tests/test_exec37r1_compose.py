"""Round 1: dev Compose must not shadow reloadable sandbox dotenv settings."""

from pathlib import Path

import yaml


class ComposeLoader(yaml.SafeLoader):
    pass


def _compose_tag(loader, node):
    if isinstance(node, yaml.MappingNode):
        return loader.construct_mapping(node, deep=True)
    if isinstance(node, yaml.SequenceNode):
        return loader.construct_sequence(node, deep=True)
    return loader.construct_scalar(node)


ComposeLoader.add_constructor("!override", _compose_tag)
ComposeLoader.add_constructor("!reset", _compose_tag)


def test_r1_b_p1_2_dev_does_not_shadow_sandbox_dotenv():
    root = Path(__file__).resolve().parents[1]
    dev = yaml.load((root / "compose.dev.yaml").read_text(), Loader=ComposeLoader)
    base = yaml.load((root / "compose.yaml").read_text(), Loader=ComposeLoader)
    environment = dev["services"]["dev"]["environment"]
    assert environment["KNOWLEDGEOPS_DEV_CONFIG_SOURCE"] == "dotenv-v2"
    assert not {key for key in environment if key.startswith("SANDBOX_")}
    assert set(base["services"]["sandbox"]["environment"]) >= {"SANDBOX_ENABLED", "SANDBOX_TOKEN"}
    assert set(dev["services"]["dev"]["networks"]) == {"app_net", "sandbox_net"}


def test_r1_b_p1_2_dev_env_is_reloaded_between_starts(tmp_path):
    from scripts.dev import build_environment

    config = tmp_path / ".env"
    def write(enabled, timeout):
        config.write_text(
            f"POSTGRES_PASSWORD=fictional-test-password\nSANDBOX_ENABLED={enabled}\n"
            f"SANDBOX_URL=http://sandbox:8090\nSANDBOX_DEFAULT_TIMEOUT_SECONDS={timeout}\n",
            encoding="utf-8",
        )

    inherited = {"KNOWLEDGEOPS_DEV_CONTAINER": "1", "KNOWLEDGEOPS_DEV_CONFIG_SOURCE": "dotenv-v2"}
    write("false", 30)
    first = build_environment(config, inherited)
    write("true", 47)
    second = build_environment(config, inherited)
    assert (first["SANDBOX_ENABLED"], first["SANDBOX_DEFAULT_TIMEOUT_SECONDS"]) == ("false", "30")
    assert (second["SANDBOX_ENABLED"], second["SANDBOX_DEFAULT_TIMEOUT_SECONDS"]) == ("true", "47")
