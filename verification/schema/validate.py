# /// script
# dependencies = ["jsonschema-rs==0.66.1"]
# ///

import json
import sys

from jsonschema_rs import Draft4Validator, Draft202012Validator

drafts = {"4": Draft4Validator, "2020-12": Draft202012Validator}

for line in sys.stdin:
    batch = json.loads(line)
    validator = drafts[batch["draft"]](
        batch["schema"], validate_formats=False, offline=True
    )
    print(json.dumps([validator.is_valid(item) for item in batch["instances"]]), flush=True)
