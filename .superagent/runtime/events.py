"""Validated, append-only workflow events."""

import datetime
import json
import math
import os
from pathlib import Path
import re
import stat
import uuid

EVENT_TYPES = (
    "workflow_started", "workflow_completed", "workflow_failed", "task_started",
    "task_completed", "agent_started", "agent_completed", "file_modified",
    "warning", "error", "human_approval_required", "human_approval_granted",
    "human_approval_denied", "token_usage",
)
SAFE_ID = re.compile(r"^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,127}$")
MAX_RECORD_BYTES = 16384
STRING_FIELDS = {"workflow_id": 128, "task_id": 128, "agent": 128,
                 "message": 4000, "file": 1024, "approval": 1024,
                 "status": 1024, "model": 256}
NUMBER_FIELDS = {"tokens_input", "tokens_output", "duration_ms", "plan_revision"}


def load_config(root):
    with (Path(root) / ".superagent/config/config.yaml").open(encoding="utf-8") as file:
        return json.load(file)


def create_event(event_type, fields=None, max_bytes=MAX_RECORD_BYTES):
    if event_type not in EVENT_TYPES:
        raise ValueError(f'Unknown event type "{event_type}".')
    if fields is None:
        fields = {}
    if not isinstance(fields, dict):
        raise ValueError("Event fields must be an object.")
    unknown = set(fields) - set(STRING_FIELDS) - NUMBER_FIELDS - {"level", "cost_usd", "cost_basis"}
    if unknown:
        raise ValueError(f"Unknown event field: {sorted(unknown)[0]}.")
    event = {"id": str(uuid.uuid4()),
             "timestamp": datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z"),
             "event": event_type}
    for key, maximum in STRING_FIELDS.items():
        value = fields.get(key)
        if value is None or value == "":
            continue
        if not isinstance(value, str) or len(value) > maximum or "\0" in value:
            raise ValueError(f"{key} must be a string of at most {maximum} characters.")
        if key in ("workflow_id", "task_id", "agent") and not SAFE_ID.fullmatch(value):
            raise ValueError(f"{key} contains unsupported characters.")
        event[key] = value
    for key in NUMBER_FIELDS:
        if key in fields:
            value = fields[key]
            if type(value) is not int or value < 0 or value > 9007199254740991:
                raise ValueError(f"{key} must be a non-negative integer.")
            if key == "plan_revision" and value == 0:
                raise ValueError("plan_revision must be positive.")
            event[key] = value
    if "cost_usd" in fields:
        value = fields["cost_usd"]
        if type(value) not in (int, float) or not math.isfinite(value) or value < 0:
            raise ValueError("cost_usd must be a non-negative number.")
        event["cost_usd"] = value
    for key, values in (("level", ("info", "warning", "error")),
                        ("cost_basis", ("provider_reported", "configured_estimate"))):
        if key in fields:
            if fields[key] not in values:
                raise ValueError(f"Invalid {key}.")
            event[key] = fields[key]
    required = []
    if event_type.startswith("workflow_"):
        required = ["workflow_id"]
    elif event_type.startswith("task_"):
        required = ["workflow_id", "task_id"]
    elif event_type.startswith("agent_") or event_type == "token_usage":
        required = ["workflow_id", "agent"]
    elif event_type == "file_modified":
        required = ["workflow_id", "file"]
    elif event_type.startswith("human_approval_"):
        required = ["workflow_id", "approval"]
    elif event_type in ("warning", "error"):
        required = ["message"]
    if any(not event.get(key) for key in required):
        raise ValueError(f'{event_type} requires {" and ".join(required)}.')
    if type(max_bytes) is not int or not 512 <= max_bytes <= 1048576:
        raise ValueError("maxBytes must be from 512 to 1048576.")
    if len((json.dumps(event, ensure_ascii=False, separators=(",", ":")) + "\n").encode()) > max_bytes:
        raise ValueError(f"Event exceeds the {max_bytes}-byte record limit.")
    return event


def event_path(root, relative, create_parent=False):
    root = Path(root).resolve(strict=True)
    if not isinstance(relative, str) or not relative or Path(relative).is_absolute():
        raise ValueError("Configured event path must be a non-empty repository-relative path.")
    file = root / relative
    package = root / ".superagent"
    if not package.is_dir() or package.is_symlink() or not file.resolve().is_relative_to(package.resolve()) or file.resolve() == package.resolve():
        raise ValueError("Configured event path must stay inside .superagent.")
    if create_parent:
        file.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    if not file.parent.exists():
        return None
    if not file.parent.resolve().is_relative_to(package.resolve()):
        raise ValueError("Event directory resolves outside .superagent.")
    try:
        info = file.lstat()
    except FileNotFoundError:
        return file if create_parent else None
    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
        raise ValueError("Event log must be a regular, non-linked file.")
    return file


def append_event(root, event_type, fields):
    config = load_config(root)
    if not config["events"].get("enabled"):
        raise ValueError("Event recording is disabled.")
    fields = dict(fields)
    if event_type == "token_usage":
        if "cost_usd" in fields:
            fields.setdefault("cost_basis", "provider_reported")
        else:
            pricing = config.get("models", {}).get("pricing_usd_per_million_tokens", {}).get(fields.get("model"))
            if pricing and type(fields.get("tokens_input")) is int and type(fields.get("tokens_output")) is int:
                fields["cost_usd"] = (fields["tokens_input"] * pricing["input"] + fields["tokens_output"] * pricing["output"]) / 1000000
                fields["cost_basis"] = "configured_estimate"
    event = create_event(event_type, fields, config["events"].get("max_record_bytes", MAX_RECORD_BYTES))
    file = event_path(root, config["events"]["path"], create_parent=True)
    flags = os.O_WRONLY | os.O_CREAT | os.O_APPEND | getattr(os, "O_NOFOLLOW", 0)
    fd = os.open(file, flags, 0o600)
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
            raise ValueError("Event log must be a regular, non-linked file.")
        data = (json.dumps(event, ensure_ascii=False, separators=(",", ":")) + "\n").encode()
        if os.write(fd, data) != len(data):
            raise OSError("Incomplete event log write.")
    finally:
        os.close(fd)
    return event


def read_events(root, limit=None):
    config = load_config(root)
    count = limit if limit is not None else config["events"].get("max_history", 1000)
    if type(count) is not int or not 1 <= count <= 10000:
        raise ValueError("Event limit must be from 1 to 10000.")
    file = event_path(root, config["events"]["path"])
    if file is None:
        return []
    fd = os.open(file, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0))
    with os.fdopen(fd, encoding="utf-8") as stream:
        info = os.fstat(stream.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
            raise ValueError("Event log must be a regular, non-linked file.")
        from collections import deque
        lines = deque((line for line in stream if line.strip()), maxlen=count)
    result = []
    for line in lines:
        if len(line.encode()) > config["events"].get("max_record_bytes", MAX_RECORD_BYTES):
            raise ValueError("Event exceeds the record limit.")
        try:
            event = json.loads(line)
            if not isinstance(event, dict):
                raise ValueError("Event record must be an object.")
            identifier, timestamp, event_type = event["id"], event["timestamp"], event["event"]
            if not isinstance(identifier, str) or not SAFE_ID.fullmatch(identifier):
                raise ValueError("Event record needs a valid id and timestamp.")
            parsed = datetime.datetime.strptime(timestamp, "%Y-%m-%dT%H:%M:%S.%fZ")
            if parsed.strftime("%Y-%m-%dT%H:%M:%S.") + f"{parsed.microsecond // 1000:03d}Z" != timestamp:
                raise ValueError("Event record needs a valid id and timestamp.")
            create_event(event_type, {k: v for k, v in event.items() if k not in ("id", "timestamp", "event")},
                         config["events"].get("max_record_bytes", MAX_RECORD_BYTES))
        except (ValueError, KeyError, TypeError) as error:
            raise ValueError(f"Invalid event log record: {error}") from error
        result.append(event)
    return result
