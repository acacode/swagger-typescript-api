# /// script
# dependencies = ["jsonschema-rs==0.67.0"]
# ///

import json
import sys
from functools import cache
from pathlib import Path

from jsonschema_rs import Draft4Validator, Draft202012Validator, Registry, validator_at

drafts = {"4": Draft4Validator, "2020-12": Draft202012Validator}
options = {"validate_formats": False, "offline": True}
schemas = Path(__file__).resolve().parents[2] / "vendor" / "openapi"


@cache
def base_validator(version):
    def read(suffix):
        return json.loads((schemas / f"{version}{suffix}.json").read_bytes())

    resources = [read(suffix) for suffix in ("", "-dialect", "-meta")]
    registry = Registry([(resource["$id"], resource) for resource in resources])
    return Draft202012Validator(read("-schema-base"), registry=registry, **options)


def validator_for(batch):
    if "base" in batch:
        return base_validator(batch["base"])
    if "document" in batch:
        uri = "https://example.invalid/openapi.json"
        registry = Registry([], openapi=[(uri, batch["document"])])
        return validator_at(uri, batch["pointer"], registry=registry, **options)
    return drafts[batch.get("draft", "2020-12")](batch["schema"], **options)


for line in sys.stdin:
    batch = json.loads(line)
    validator = validator_for(batch)
    print(json.dumps([validator.is_valid(item) for item in batch["instances"]]), flush=True)
