#!/usr/bin/env python3
"""
Antigravity conversation transcript and SQLite metadata parser.
Provides single-pass streaming parsing for token usage, compaction events,
and authoritative per-step model attribution (Gemini & Claude) via SQLite gen_metadata.
Zero-dependency using Python standard library.
"""

from __future__ import annotations

import json
import os
import re
import sqlite3
from datetime import datetime, timedelta, timezone
from typing import Any

from pricing import compute_step_cost, resolve_db_model_name

# Default Timezone: UTC+8
DEFAULT_TZ = timezone(timedelta(hours=8))
DEFAULT_BASE_DIR = os.path.expanduser("~/.gemini/antigravity")

_MODEL_CHANGE_RE = re.compile(
    r"<USER_SETTINGS_CHANGE>\s*The user changed setting `Model Selection`\s+from\s+[^\n]+?\s+to\s+([^\n]+?)\.(?:\s+No need|\s*</USER_SETTINGS_CHANGE>|\s*$)"
)

_WORKFLOW_AGENT_LOG_RE = re.compile(
    r"\[agent:([^\]]+)\]\s*([^:\r\n]*?):\s*\w+\s*\(([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\)",
    re.IGNORECASE,
)


def parse_parent_reference_blob(blob: bytes | None) -> tuple[str, int]:
    """Extract (parent_cascade_id, fork_step_index) from parent_references protobuf row."""
    if not blob:
        return "", -1
    parent_cascade_id = ""
    fork_step_index = -1
    try:
        for fn, wt, val in parse_proto(blob):
            if fn == 2 and wt == 0:
                fork_step_index = _to_signed64(val)
            elif fn == 6 and wt == 2 and isinstance(val, (bytes, bytearray)):
                parent_cascade_id = val.decode("utf-8", errors="ignore").strip()
    except Exception:
        return "", -1
    return parent_cascade_id, fork_step_index


def load_conversation_fork_info(
    conv_id: str, base_dirs: list[str] | str | None = None
) -> tuple[str, int]:
    """Return (fork_parent_id, fork_step_index) if conv_id is a forked /btw side conversation."""
    if not base_dirs:
        dirs = [DEFAULT_BASE_DIR]
    elif isinstance(base_dirs, str):
        dirs = [base_dirs]
    else:
        dirs = list(base_dirs)

    for bdir in dirs:
        db_path = os.path.join(bdir, "conversations", f"{conv_id}.db")
        if not os.path.exists(db_path):
            continue
        try:
            conn = sqlite3.connect(db_path)
            cur = conn.cursor()
            fork_parent = ""
            fork_step = -1
            for (blob,) in cur.execute("SELECT data FROM parent_references ORDER BY idx ASC"):
                pid, fstep = parse_parent_reference_blob(blob)
                if pid and pid != conv_id:
                    fork_parent = pid
                    if fstep > fork_step:
                        fork_step = fstep
            conn.close()
            return fork_parent, fork_step
        except Exception:
            pass
    return "", -1


def parse_datetime(dt_str: str | None) -> datetime | None:
    """Parse ISO datetime string and convert to UTC+8."""
    if not dt_str:
        return None
    clean = dt_str.replace("Z", "+00:00")
    try:
        dt = datetime.fromisoformat(clean)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return dt.astimezone(DEFAULT_TZ)
    except Exception:
        return None


def extract_model_change(content: str | None) -> str | None:
    """Extract updated model selection strictly from <USER_SETTINGS_CHANGE> block."""
    if not content or "<USER_SETTINGS_CHANGE>" not in content:
        return None
    m = _MODEL_CHANGE_RE.search(content)
    if m:
        to_m = m.group(1).strip()
        if to_m and len(to_m) <= 64 and "comment" not in to_m.lower():
            return to_m
    return None


def decode_varint(data: bytes, offset: int) -> tuple[int, int]:
    """Decode a variable-length integer from protobuf bytes."""
    res = 0
    shift = 0
    l = len(data)
    while offset < l:
        b = data[offset]
        offset += 1
        res |= (b & 0x7F) << shift
        if not (b & 0x80):
            break
        shift += 7
    return res, offset


def parse_proto(data: bytes) -> list[tuple[int, int, Any]]:
    """Parse minimal protobuf wire format."""
    fields = []
    offset = 0
    l = len(data)
    while offset < l:
        tag, offset = decode_varint(data, offset)
        wire_type = tag & 0x07
        field_num = tag >> 3
        if wire_type == 0:
            val, offset = decode_varint(data, offset)
            fields.append((field_num, wire_type, val))
        elif wire_type == 1:
            offset += 8
            if offset > l:
                break
            fields.append((field_num, wire_type, None))
        elif wire_type == 2:
            length, offset = decode_varint(data, offset)
            if offset + length > l:
                break
            val = data[offset : offset + length]
            offset += length
            fields.append((field_num, wire_type, val))
        elif wire_type == 5:
            offset += 4
            if offset > l:
                break
            fields.append((field_num, wire_type, None))
        else:
            break
    return fields


def extract_tokens_from_meta(meta: bytes | None) -> tuple[int, int, int]:
    """Extract (input_tokens, cache_read_tokens, output_tokens) from protobuf metadata BLOB."""
    if not meta:
        return 0, 0, 0
    try:
        top_fields = parse_proto(meta)
        for fn, wt, val in top_fields:
            if fn == 9 and wt == 2 and isinstance(val, (bytes, bytearray)):
                sub = dict((s[0], s[2]) for s in parse_proto(val) if s[1] == 0)
                return sub.get(2, 0), sub.get(5, 0), sub.get(3, 0)
    except Exception:
        pass
    return 0, 0, 0


def _to_signed64(val: int) -> int:
    """Convert unsigned 64-bit varint value to signed 64-bit integer."""
    return val - (1 << 64) if val >= (1 << 63) else val


def _parse_proto_seconds(blob: bytes | None) -> float | None:
    """Decode google.protobuf.Duration or google.protobuf.Timestamp bytes into seconds."""
    if not blob:
        return None
    sec = 0
    nanos = 0
    has_field = False
    for fn, wt, val in parse_proto(blob):
        if wt == 0:
            if fn == 1:
                sec = _to_signed64(val)
                has_field = True
            elif fn == 2:
                nanos = _to_signed64(val)
                has_field = True
    if not has_field:
        return None
    total = sec + nanos / 1_000_000_000.0
    return total if total >= 0.0 else 0.0


def compute_speed_metrics(steps: list[dict[str, Any]]) -> dict[str, Any]:
    """
    Compute aggregated latency and throughput metrics across a collection of step dicts.
    Uses duration-weighted ratios to prevent single-chunk burst distortion.
    """
    timed_steps = [
        s
        for s in steps
        if s.get("has_tokens")
        and s.get("total_duration_s") is not None
        and s["total_duration_s"] > 0
    ]
    ttft_vals = [s["ttft_s"] for s in timed_steps if s.get("ttft_s") is not None]
    avg_ttft_s = (sum(ttft_vals) / len(ttft_vals)) if ttft_vals else 0.0

    stream_steps = [
        s
        for s in timed_steps
        if s.get("stream_s") is not None
        and s["stream_s"] >= 0.5
        and s.get("response_tokens", 0) > 0
    ]
    sum_stream_tokens = sum(s["response_tokens"] for s in stream_steps)
    sum_stream_sec = sum(s["stream_s"] for s in stream_steps)
    stream_tps = (sum_stream_tokens / sum_stream_sec) if sum_stream_sec > 0 else 0.0

    e2e_steps = [s for s in timed_steps if s.get("output_tokens", 0) > 0]
    sum_e2e_tokens = sum(s["output_tokens"] for s in e2e_steps)
    sum_e2e_sec = sum(s["total_duration_s"] for s in e2e_steps)
    e2e_tps = (sum_e2e_tokens / sum_e2e_sec) if sum_e2e_sec > 0 else 0.0

    return {
        "timed_steps": len(timed_steps),
        "avg_ttft_s": avg_ttft_s,
        "stream_duration_s": sum_stream_sec,
        "total_duration_s": sum_e2e_sec,
        "stream_tps": stream_tps,
        "e2e_tps": e2e_tps,
    }


def _parse_gen_metadata_detail(blob: bytes | None) -> dict[str, Any] | None:
    """
    Parse a row from gen_metadata table including model, token split, and timing durations.
    """
    if not blob:
        return None
    try:
        for fn, wt, val in parse_proto(blob):
            if fn == 1 and wt == 2 and isinstance(val, (bytes, bytearray)):
                bot_id: str | None = None
                backend_model: str | None = None
                model_enum: int | None = None
                thinking_tokens = 0
                response_tokens = 0
                ttft_s: float | None = None
                stream_s: float | None = None

                for sfn, swt, sval in parse_proto(val):
                    if sfn == 3 and swt == 0:
                        model_enum = sval
                    elif sfn == 4 and swt == 2 and isinstance(sval, (bytes, bytearray)):
                        for f4n, f4wt, f4val in parse_proto(sval):
                            if f4n == 1 and f4wt == 0 and model_enum is None:
                                model_enum = f4val
                            elif f4n == 7 and f4wt == 2 and isinstance(f4val, (bytes, bytearray)):
                                bot_id = f4val.decode("utf-8", errors="ignore")
                            elif f4n == 9 and f4wt == 0:
                                thinking_tokens = f4val
                            elif f4n == 10 and f4wt == 0:
                                response_tokens = f4val
                    elif sfn == 11 and swt == 2 and isinstance(sval, (bytes, bytearray)):
                        ttft_s = _parse_proto_seconds(sval)
                    elif sfn == 12 and swt == 2 and isinstance(sval, (bytes, bytearray)):
                        stream_s = _parse_proto_seconds(sval)
                    elif sfn == 19 and swt == 2 and isinstance(sval, (bytes, bytearray)):
                        backend_model = sval.decode("utf-8", errors="ignore")

                return {
                    "bot_id": bot_id,
                    "backend_model": backend_model,
                    "model_enum": model_enum,
                    "thinking_tokens": thinking_tokens,
                    "response_tokens": response_tokens,
                    "ttft_s": ttft_s,
                    "stream_s": stream_s,
                }
    except Exception:
        pass
    return None


def _parse_gen_metadata_row(blob: bytes | None) -> tuple[str | None, str | None, int | None]:
    """
    Parse a row from gen_metadata table.
    Returns: (bot_id, backend_model_str, model_enum_int)
    """
    detail = _parse_gen_metadata_detail(blob)
    if not detail:
        return None, None, None
    return detail["bot_id"], detail["backend_model"], detail["model_enum"]


def load_conversation_db_step_details(
    conv_id: str, base_dirs: list[str] | str | None = None
) -> dict[int, dict[str, Any]]:
    """
    Query conversations/<conv_id>.db to retrieve authoritative per-step token counts,
    thinking vs response token split, TTFT/streaming durations, and exact model attribution.
    """
    if not base_dirs:
        dirs = [DEFAULT_BASE_DIR]
    elif isinstance(base_dirs, str):
        dirs = [base_dirs]
    else:
        dirs = list(base_dirs)

    for bdir in dirs:
        db_path = os.path.join(bdir, "conversations", f"{conv_id}.db")
        if not os.path.exists(db_path):
            continue
        try:
            conn = sqlite3.connect(db_path)
            cur = conn.cursor()

            fork_parent_id = ""
            fork_step_index = -1
            try:
                for (pr_blob,) in cur.execute("SELECT data FROM parent_references ORDER BY idx ASC"):
                    pid, fstep = parse_parent_reference_blob(pr_blob)
                    if pid and pid != conv_id:
                        fork_parent_id = pid
                        if fstep > fork_step_index:
                            fork_step_index = fstep
            except Exception:
                pass
            has_fork_cutoff = bool(fork_parent_id and fork_step_index >= 0)

            # 1. Map bot_id -> parsed gen_metadata details
            bot_to_gen: dict[str, dict[str, Any]] = {}
            fallback_gen_model: str | None = None
            try:
                for (blob,) in cur.execute("SELECT data FROM gen_metadata WHERE data IS NOT NULL"):
                    g = _parse_gen_metadata_detail(blob)
                    if not g:
                        continue
                    backend_m = g["backend_model"]
                    gen_enum = g["model_enum"]
                    if backend_m and fallback_gen_model is None:
                        fallback_gen_model = resolve_db_model_name(backend_m, gen_enum)
                    if g["bot_id"]:
                        bot_to_gen[g["bot_id"]] = g
            except Exception:
                pass

            # 2. Parse step_type IN (15=PLANNER_RESPONSE, 23=CHECKPOINT) rows in steps table
            result: dict[int, dict[str, Any]] = {}
            last_resolved_model: str | None = fallback_gen_model
            cur.execute(
                "SELECT idx, step_type, metadata FROM steps WHERE step_type IN (15, 23) AND metadata IS NOT NULL ORDER BY idx ASC;"
            )
            for idx, st_code, meta in cur.fetchall():
                if not meta:
                    continue
                if has_fork_cutoff and idx <= fork_step_index:
                    continue
                inp, cache, out = 0, 0, 0
                thinking, response = 0, 0
                step_enum: int | None = None
                bot_id: str | None = None
                ts_created: float | None = None
                ts_first: float | None = None
                ts_done: float | None = None

                for fn, wt, val in parse_proto(meta):
                    if fn == 11 and wt == 0:
                        step_enum = val
                    elif fn == 1 and wt == 2 and isinstance(val, (bytes, bytearray)):
                        ts_created = _parse_proto_seconds(val)
                    elif fn == 6 and wt == 2 and isinstance(val, (bytes, bytearray)):
                        ts_first = _parse_proto_seconds(val)
                    elif fn == 7 and wt == 2 and isinstance(val, (bytes, bytearray)):
                        ts_done = _parse_proto_seconds(val)
                    elif fn == 9 and wt == 2 and isinstance(val, (bytes, bytearray)):
                        for sfn, swt, sval in parse_proto(val):
                            if swt == 0:
                                if sfn == 1 and step_enum is None:
                                    step_enum = sval
                                elif sfn == 2:
                                    inp = sval
                                elif sfn == 5:
                                    cache = sval
                                elif sfn == 3:
                                    out = sval
                                elif sfn == 9:
                                    thinking = sval
                                elif sfn == 10:
                                    response = sval
                            elif sfn == 7 and swt == 2 and isinstance(sval, (bytes, bytearray)):
                                bot_id = sval.decode("utf-8", errors="ignore")

                g = bot_to_gen.get(bot_id) if bot_id else None
                backend_m = g["backend_model"] if g else None
                gen_enum = g["model_enum"] if g else None
                eff_enum = step_enum if step_enum is not None else gen_enum
                resolved_model = resolve_db_model_name(backend_m, eff_enum)
                if resolved_model is None:
                    resolved_model = last_resolved_model or fallback_gen_model
                elif st_code == 15:
                    last_resolved_model = resolved_model

                if thinking == 0 and response == 0 and g:
                    thinking = g["thinking_tokens"]
                    response = g["response_tokens"]

                ttft_s = g["ttft_s"] if (g and g["ttft_s"] is not None) else None
                stream_s = g["stream_s"] if (g and g["stream_s"] is not None) else None

                if st_code == 15:
                    if ttft_s is None and ts_created and ts_first and ts_first >= ts_created:
                        ttft_s = ts_first - ts_created
                    if stream_s is None and ts_first and ts_done and ts_done >= ts_first:
                        stream_s = ts_done - ts_first

                valid_ts = ts_created if (ts_created is not None and ts_created >= 1577836800.0) else None

                result[idx] = {
                    "step_type": st_code,
                    "timestamp_s": valid_ts,
                    "input_tokens": inp,
                    "cache_read_tokens": cache,
                    "output_tokens": out,
                    "thinking_tokens": thinking,
                    "response_tokens": response,
                    "ttft_s": ttft_s,
                    "stream_s": stream_s,
                    "model": resolved_model,
                }

            conn.close()
            return result
        except Exception:
            pass
    return {}


def load_conversation_db_step_info(
    conv_id: str, base_dirs: list[str] | str | None = None
) -> dict[int, tuple[int, int, int, str | None]]:
    """
    Query conversations/<conv_id>.db to retrieve authoritative per-step token counts
    and exact model attribution (combining gen_metadata backend model ID and steps enum ID).
    Returns: dict mapping step_index -> (input_tokens, cache_read_tokens, output_tokens, model_display_name)
    """
    details = load_conversation_db_step_details(conv_id, base_dirs)
    return {
        idx: (
            d["input_tokens"],
            d["cache_read_tokens"],
            d["output_tokens"],
            d["model"],
        )
        for idx, d in details.items()
    }


def load_conversation_db_tokens(
    conv_id: str, base_dirs: list[str] | str | None = None
) -> dict[int, tuple[int, int, int]]:
    """Backward-compatible helper returning step_index -> (input_tokens, cache_read_tokens, output_tokens)."""
    step_info = load_conversation_db_step_info(conv_id, base_dirs)
    return {
        idx: (inp, cache, out)
        for idx, (inp, cache, out, _) in step_info.items()
        if inp or cache or out
    }


class TranscriptScanner:
    """Scans and parses Antigravity session metadata, SQLite generation records, and JSONL transcripts."""

    def __init__(self, base_dirs: list[str] | str | None = None):
        if not base_dirs:
            self.base_dirs = [DEFAULT_BASE_DIR]
        elif isinstance(base_dirs, str):
            self.base_dirs = [base_dirs]
        else:
            self.base_dirs = list(base_dirs)

        self.conv_meta: dict[str, dict[str, Any]] = {}
        self.db_step_detail_cache: dict[str, dict[int, dict[str, Any]]] = {}
        self.db_step_cache: dict[str, dict[int, tuple[int, int, int, str | None]]] = {}
        self.fork_info_cache: dict[str, tuple[str, int]] = {}
        self.load_metadata()

    def _get_fork_info(self, conv_id: str) -> tuple[str, int]:
        if conv_id not in self.fork_info_cache:
            self.fork_info_cache[conv_id] = load_conversation_fork_info(conv_id, self.base_dirs)
        return self.fork_info_cache[conv_id]

    def load_metadata(self) -> None:
        """Read conversation metadata from conversation_summaries.db, conversation_parents, and brain workflow/subagent logs."""
        cp_parents: dict[str, str] = {}
        wf_links: dict[str, dict[str, str]] = {}
        sa_links: dict[str, dict[str, str]] = {}

        for bdir in self.base_dirs:
            brain_dir = os.path.join(bdir, "brain")
            if os.path.exists(brain_dir):
                try:
                    for pid in os.listdir(brain_dir):
                        sys_dir = os.path.join(brain_dir, pid, ".system_generated")
                        tasks_dir = os.path.join(sys_dir, "tasks")
                        if os.path.isdir(tasks_dir):
                            for tf in os.listdir(tasks_dir):
                                if not tf.endswith(".log"):
                                    continue
                                try:
                                    with open(os.path.join(tasks_dir, tf), "r", encoding="utf-8", errors="ignore") as lfp:
                                        content = lfp.read()
                                    if "[agent:" not in content:
                                        continue
                                    for m in _WORKFLOW_AGENT_LOG_RE.finditer(content):
                                        cid = m.group(3)
                                        if cid and cid != pid:
                                            wf_links[cid] = {
                                                "parent_id": pid,
                                                "agent_name": m.group(1).strip() or "workflow",
                                                "label": m.group(2).strip(),
                                            }
                                except Exception:
                                    pass
                        sa_dir = os.path.join(sys_dir, "subagents")
                        if os.path.isdir(sa_dir):
                            for sf in os.listdir(sa_dir):
                                if not sf.endswith(".json"):
                                    continue
                                try:
                                    with open(os.path.join(sa_dir, sf), "r", encoding="utf-8", errors="ignore") as sfp:
                                        sdata = json.load(sfp)
                                    cid = str(sdata.get("conversationId") or sf[:-5]).strip()
                                    if cid and cid != pid:
                                        desc = sdata.get("subagentDescriptor") or {}
                                        sa_links[cid] = {
                                            "parent_id": pid,
                                            "agent_name": str(desc.get("typeName") or "subagent").strip(),
                                            "role": str(desc.get("role") or "").strip(),
                                        }
                                except Exception:
                                    pass
                except Exception:
                    pass

            db_path = os.path.join(bdir, "conversation_summaries.db")
            if not os.path.exists(db_path):
                continue
            try:
                conn = sqlite3.connect(db_path)
                cur = conn.cursor()
                try:
                    for c_id, p_id in cur.execute("SELECT conversation_id, parent_id FROM conversation_parents"):
                        if c_id and p_id and c_id != p_id:
                            cp_parents[c_id] = p_id
                except Exception:
                    pass
                cur.execute(
                    """
                    SELECT conversation_id, title, preview, parent_conversation_id,
                           nesting_depth, agent_name, killed, project_id,
                           workspace_uris, last_modified_time
                    FROM conversation_summaries
                    """
                )
                for row in cur.fetchall():
                    (
                        cid,
                        title,
                        prev,
                        parent_id,
                        depth,
                        agent_name,
                        killed,
                        proj_id,
                        wuris,
                        lmt,
                    ) = row
                    ws_clean = "outside-workspace"
                    if wuris:
                        ws_clean = os.path.basename(wuris.strip("[]\"'").split(",")[-1]) or "outside-workspace"

                    wf = wf_links.get(cid)
                    sa = sa_links.get(cid)
                    cp_pid = cp_parents.get(cid, "")
                    eff_parent = (parent_id or "") or (wf["parent_id"] if wf else "") or (sa["parent_id"] if sa else "") or cp_pid
                    if eff_parent == cid:
                        eff_parent = ""

                    if wf:
                        eff_agent = f"workflow:{wf['agent_name']}"
                        eff_title = title or (f"[Workflow · {wf['agent_name']}] {wf['label']}" if wf["label"] else "(Workflow Agent)")
                        is_derived = True
                    elif agent_name or sa:
                        raw_ag = agent_name or (sa["agent_name"] if sa else "subagent")
                        eff_agent = raw_ag
                        eff_title = title or (f"[Subagent · {raw_ag}] {sa['role']}" if (sa and sa["role"]) else "(Subagent Session)")
                        is_derived = True
                    elif cp_pid:
                        eff_agent = "side_query"
                        eff_title = title or "(Side Query)"
                        is_derived = True
                    else:
                        eff_agent = "main"
                        eff_title = title or "(Untitled Session)"
                        is_derived = bool(eff_parent) or (depth > 0)

                    self.conv_meta[cid] = {
                        "title": eff_title,
                        "preview": prev or "",
                        "parent_id": eff_parent,
                        "is_subagent": is_derived,
                        "depth": depth,
                        "agent_name": eff_agent,
                        "killed": bool(killed),
                        "project_id": proj_id or "outside-of-project",
                        "workspace": ws_clean,
                        "in_db": True,
                    }
                conn.close()
            except Exception:
                pass

        # Backfill workflow, subagent, and conversation_parents entries absent from conversation_summaries
        for cid, wf in wf_links.items():
            if cid not in self.conv_meta:
                self.conv_meta[cid] = {
                    "title": f"[Workflow · {wf['agent_name']}] {wf['label']}" if wf["label"] else f"Workflow ({cid[:8]})",
                    "preview": "",
                    "parent_id": wf["parent_id"],
                    "is_subagent": True,
                    "depth": 1,
                    "agent_name": f"workflow:{wf['agent_name']}",
                    "killed": False,
                    "project_id": "outside-of-project",
                    "workspace": "outside-workspace",
                    "in_db": False,
                }
        for cid, sa in sa_links.items():
            if cid not in self.conv_meta:
                self.conv_meta[cid] = {
                    "title": f"[Subagent · {sa['agent_name']}] {sa['role']}" if sa["role"] else f"Subagent ({cid[:8]})",
                    "preview": "",
                    "parent_id": sa["parent_id"],
                    "is_subagent": True,
                    "depth": 1,
                    "agent_name": sa["agent_name"],
                    "killed": False,
                    "project_id": "outside-of-project",
                    "workspace": "outside-workspace",
                    "in_db": False,
                }
        for cid, pid in cp_parents.items():
            if cid not in self.conv_meta:
                self.conv_meta[cid] = {
                    "title": f"Side Query ({cid[:8]})",
                    "preview": "",
                    "parent_id": pid,
                    "is_subagent": True,
                    "depth": 1,
                    "agent_name": "side_query",
                    "killed": False,
                    "project_id": "outside-of-project",
                    "workspace": "outside-workspace",
                    "in_db": False,
                }

        # Inherit parent workspace when child has outside-workspace
        for meta in self.conv_meta.values():
            if meta["workspace"] == "outside-workspace" and meta["parent_id"]:
                cur_pid = meta["parent_id"]
                seen: set[str] = set()
                for _ in range(8):
                    if not cur_pid or cur_pid in seen:
                        break
                    seen.add(cur_pid)
                    pmeta = self.conv_meta.get(cur_pid)
                    if not pmeta:
                        break
                    if pmeta["workspace"] != "outside-workspace":
                        meta["workspace"] = pmeta["workspace"]
                        break
                    cur_pid = pmeta["parent_id"]

    def _get_db_step_details(self, conv_id: str) -> dict[int, dict[str, Any]]:
        if conv_id not in self.db_step_detail_cache:
            self.db_step_detail_cache[conv_id] = load_conversation_db_step_details(conv_id, self.base_dirs)
        return self.db_step_detail_cache[conv_id]

    def _get_db_step_info(self, conv_id: str) -> dict[int, tuple[int, int, int, str | None]]:
        if conv_id not in self.db_step_cache:
            details = self._get_db_step_details(conv_id)
            self.db_step_cache[conv_id] = {
                idx: (
                    d["input_tokens"],
                    d["cache_read_tokens"],
                    d["output_tokens"],
                    d["model"],
                )
                for idx, d in details.items()
            }
        return self.db_step_cache[conv_id]

    def scan(
        self,
        start_dt: datetime | None = None,
        end_dt: datetime | None = None,
    ) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
        """
        Scan conversation transcripts and resolve authoritative per-step models & tokens.
        Returns: (all_conversations_summary, all_filtered_steps)
        """
        all_convs: list[dict[str, Any]] = []
        all_steps: list[dict[str, Any]] = []

        # Fast file mtime lower-bound cutoff (with 1-hour safety buffer) when start_dt is specified
        min_mtime = (start_dt.timestamp() - 3600.0) if start_dt else None

        for bdir in self.base_dirs:
            brain_dir = os.path.join(bdir, "brain")
            convs_dir = os.path.join(bdir, "conversations")

            candidate_ids: set[str] = set()
            if os.path.exists(brain_dir):
                for entry in os.listdir(brain_dir):
                    if os.path.isdir(os.path.join(brain_dir, entry)):
                        candidate_ids.add(entry)
            if os.path.exists(convs_dir):
                for fname in os.listdir(convs_dir):
                    if fname.endswith(".db"):
                        candidate_ids.add(fname[:-3])

            for entry in sorted(candidate_ids):
                tf = os.path.join(brain_dir, entry, ".system_generated", "logs", "transcript.jsonl")
                db_file = os.path.join(convs_dir, f"{entry}.db")
                has_tf = os.path.exists(tf)
                has_db = os.path.exists(db_file)
                if not has_tf and not has_db:
                    continue

                if min_mtime is not None:
                    latest_mtime = 0.0
                    for p in (tf, db_file):
                        if os.path.exists(p):
                            try:
                                latest_mtime = max(latest_mtime, os.path.getmtime(p))
                            except OSError:
                                pass
                    if latest_mtime > 0.0 and latest_mtime < min_mtime:
                        continue

                fork_parent_id, fork_step_index = self._get_fork_info(entry) if has_db else ("", -1)
                has_fork_cutoff = bool(fork_parent_id and fork_step_index >= 0)

                base_meta = self.conv_meta.get(entry)
                if base_meta:
                    meta = dict(base_meta)
                    if fork_parent_id and not meta.get("parent_id"):
                        meta["parent_id"] = fork_parent_id
                        meta["is_subagent"] = True
                        if meta.get("agent_name") == "main":
                            meta["agent_name"] = "side_query"
                else:
                    parent_ws = "outside-workspace"
                    if fork_parent_id and fork_parent_id in self.conv_meta:
                        parent_ws = self.conv_meta[fork_parent_id].get("workspace", "outside-workspace")
                    meta = {
                        "title": f"Side Query ({entry[:8]})" if fork_parent_id else "(Untitled Session)",
                        "preview": "",
                        "parent_id": fork_parent_id,
                        "is_subagent": bool(fork_parent_id),
                        "depth": 1 if fork_parent_id else 0,
                        "agent_name": "side_query" if fork_parent_id else "main",
                        "killed": False,
                        "project_id": "outside-of-project",
                        "workspace": parent_ws,
                        "in_db": False,
                    }

                # Load authoritative SQLite step models, token split, timestamps & checkpoints
                db_step_details = self._get_db_step_details(entry)

                # Determine initial fallback model if step 0 precedes any planner step
                init_m = "Gemini 3.8 Flash (High)"
                for _, detail_row in sorted(db_step_details.items()):
                    if detail_row["model"]:
                        init_m = detail_row["model"]
                        break

                conv_steps: list[dict[str, Any]] = []
                seen_token_step_pos: dict[int, int] = {}
                seen_all_indices: set[int] = set()
                current_model = init_m
                first_dt: datetime | None = None
                last_dt: datetime | None = None

                if has_tf:
                    with open(tf, "r", encoding="utf-8", errors="ignore") as fp:
                        for line in fp:
                            line = line.strip()
                            if not line:
                                continue
                            try:
                                s = json.loads(line)
                            except Exception:
                                continue

                            st_type = s.get("type", "UNKNOWN")
                            content = s.get("content", "")

                            if st_type == "USER_INPUT":
                                changed_m = extract_model_change(content)
                                if changed_m:
                                    current_model = changed_m

                            dt = parse_datetime(s.get("created_at"))
                            st_index = s.get("step_index", 0)
                            if has_fork_cutoff and isinstance(st_index, int) and st_index <= fork_step_index:
                                continue
                            inp = int(s.get("input_tokens", 0) or 0)
                            cache = int(s.get("cache_read_tokens", 0) or 0)
                            out = int(s.get("output_tokens", 0) or 0)
                            has_tokens = "input_tokens" in s or "output_tokens" in s or "cache_read_tokens" in s

                            thinking_tok = 0
                            response_tok = 0
                            ttft_s: float | None = None
                            stream_s: float | None = None

                            # Resolve authoritative model, tokens, thinking/response split & timing from SQLite DB
                            if st_index in db_step_details:
                                d = db_step_details[st_index]
                                if d["model"]:
                                    current_model = d["model"]
                                if dt is None and d.get("timestamp_s") is not None:
                                    dt = datetime.fromtimestamp(d["timestamp_s"], tz=DEFAULT_TZ)
                                if (st_type == "PLANNER_RESPONSE" or st_type == "CHECKPOINT") and (
                                    d["input_tokens"] or d["cache_read_tokens"] or d["output_tokens"]
                                ):
                                    if not has_tokens:
                                        inp, cache, out = d["input_tokens"], d["cache_read_tokens"], d["output_tokens"]
                                        has_tokens = True
                                    thinking_tok = d["thinking_tokens"]
                                    response_tok = d["response_tokens"]
                                    ttft_s = d["ttft_s"]
                                    stream_s = d["stream_s"]

                            if dt:
                                if first_dt is None or dt < first_dt:
                                    first_dt = dt
                                if last_dt is None or dt > last_dt:
                                    last_dt = dt

                            if has_tokens and out > 0 and thinking_tok == 0 and response_tok == 0:
                                response_tok = out

                            total_duration_s = (
                                (ttft_s + stream_s)
                                if (ttft_s is not None and stream_s is not None)
                                else None
                            )
                            stream_tps = (
                                (response_tok / stream_s)
                                if (stream_s is not None and stream_s >= 0.5 and response_tok > 0)
                                else None
                            )
                            e2e_tps = (
                                (out / total_duration_s)
                                if (total_duration_s is not None and total_duration_s > 0 and out > 0)
                                else None
                            )

                            cin, cca, cout, ctot = (
                                compute_step_cost(inp, cache, out, current_model)
                                if has_tokens
                                else (0.0, 0.0, 0.0, 0.0)
                            )

                            tool_calls = [
                                tc.get("name", "unknown")
                                for tc in (s.get("tool_calls", []) or [])
                                if isinstance(tc, dict)
                            ]

                            step_item = {
                                "conv_id": entry,
                                "step_index": st_index,
                                "type": st_type,
                                "dt": dt,
                                "model": current_model,
                                "input_tokens": inp,
                                "cache_read_tokens": cache,
                                "output_tokens": out,
                                "thinking_tokens": thinking_tok,
                                "response_tokens": response_tok,
                                "ttft_s": ttft_s,
                                "stream_s": stream_s,
                                "total_duration_s": total_duration_s,
                                "stream_tps": stream_tps,
                                "e2e_tps": e2e_tps,
                                "has_tokens": has_tokens,
                                "cost_input": cin,
                                "cost_cache": cca,
                                "cost_output": cout,
                                "cost_total": ctot,
                                "tool_calls": tool_calls,
                                "status": s.get("status", "DONE"),
                            }

                            # Deduplicate retried PLANNER_RESPONSE lines sharing the same step_index in JSONL
                            if has_tokens and st_type in ("PLANNER_RESPONSE", "CHECKPOINT") and st_index in seen_token_step_pos:
                                conv_steps[seen_token_step_pos[st_index]] = step_item
                            else:
                                if has_tokens and st_type in ("PLANNER_RESPONSE", "CHECKPOINT"):
                                    seen_token_step_pos[st_index] = len(conv_steps)
                                conv_steps.append(step_item)
                            seen_all_indices.add(st_index)

                # Backfill any SQLite steps missing from truncated or absent transcript.jsonl
                db_mtime_dt: datetime | None = None
                if has_db:
                    try:
                        db_mtime_dt = datetime.fromtimestamp(os.path.getmtime(db_file), tz=DEFAULT_TZ)
                    except OSError:
                        pass

                for st_index, d in sorted(db_step_details.items()):
                    if st_index in seen_all_indices:
                        continue
                    st_code = d.get("step_type", 15)
                    st_type = "CHECKPOINT" if st_code == 23 else "PLANNER_RESPONSE"
                    inp = d["input_tokens"]
                    cache = d["cache_read_tokens"]
                    out = d["output_tokens"]
                    has_tokens = bool(inp or cache or out)
                    if st_code == 15 and not has_tokens:
                        continue

                    ts_s = d.get("timestamp_s")
                    dt = datetime.fromtimestamp(ts_s, tz=DEFAULT_TZ) if ts_s is not None else db_mtime_dt
                    if dt:
                        if first_dt is None or dt < first_dt:
                            first_dt = dt
                        if last_dt is None or dt > last_dt:
                            last_dt = dt

                    step_model = d["model"] or current_model or init_m
                    thinking_tok = d["thinking_tokens"]
                    response_tok = d["response_tokens"]
                    if has_tokens and out > 0 and thinking_tok == 0 and response_tok == 0:
                        response_tok = out
                    ttft_s = d["ttft_s"]
                    stream_s = d["stream_s"]
                    total_duration_s = (
                        (ttft_s + stream_s) if (ttft_s is not None and stream_s is not None) else None
                    )
                    stream_tps = (
                        (response_tok / stream_s)
                        if (stream_s is not None and stream_s >= 0.5 and response_tok > 0)
                        else None
                    )
                    e2e_tps = (
                        (out / total_duration_s)
                        if (total_duration_s is not None and total_duration_s > 0 and out > 0)
                        else None
                    )
                    cin, cca, cout, ctot = (
                        compute_step_cost(inp, cache, out, step_model)
                        if has_tokens
                        else (0.0, 0.0, 0.0, 0.0)
                    )
                    conv_steps.append(
                        {
                            "conv_id": entry,
                            "step_index": st_index,
                            "type": st_type,
                            "dt": dt,
                            "model": step_model,
                            "input_tokens": inp,
                            "cache_read_tokens": cache,
                            "output_tokens": out,
                            "thinking_tokens": thinking_tok,
                            "response_tokens": response_tok,
                            "ttft_s": ttft_s,
                            "stream_s": stream_s,
                            "total_duration_s": total_duration_s,
                            "stream_tps": stream_tps,
                            "e2e_tps": e2e_tps,
                            "has_tokens": has_tokens,
                            "cost_input": cin,
                            "cost_cache": cca,
                            "cost_output": cout,
                            "cost_total": ctot,
                            "tool_calls": [],
                            "status": "DONE",
                        }
                    )

                if not conv_steps:
                    continue

                conv_steps.sort(key=lambda x: x["step_index"])

                # Compute compaction events on the complete merged step timeline
                compact_events: list[dict[str, Any]] = []
                cum_in = 0
                cum_cache = 0
                cum_out = 0
                interval_steps = 0
                last_planner_ctx = 0

                for step_item in conv_steps:
                    interval_steps += 1
                    cum_in += step_item["input_tokens"]
                    cum_cache += step_item["cache_read_tokens"]
                    cum_out += step_item["output_tokens"]

                    if step_item["type"] == "PLANNER_RESPONSE" and step_item["has_tokens"]:
                        last_planner_ctx = step_item["input_tokens"] + step_item["cache_read_tokens"]
                    elif step_item["type"] == "CHECKPOINT":
                        compact_events.append(
                            {
                                "step_index": step_item["step_index"],
                                "dt": step_item["dt"],
                                "model": step_item["model"],
                                "steps_since_last": interval_steps,
                                "tokens_since_last": cum_in + cum_cache + cum_out,
                                "context_size_at_checkpoint": last_planner_ctx,
                            }
                        )
                        cum_in = 0
                        cum_cache = 0
                        cum_out = 0
                        interval_steps = 0

                filtered_steps: list[dict[str, Any]] = []
                for st in conv_steps:
                    st_dt = st["dt"]
                    if start_dt and (st_dt is None or st_dt < start_dt):
                        continue
                    if end_dt and (st_dt is None or st_dt > end_dt):
                        continue
                    filtered_steps.append(st)

                if not filtered_steps:
                    continue

                all_steps.extend(filtered_steps)
                speed_info = compute_speed_metrics(filtered_steps)

                conv_summary = {
                    "conv_id": entry,
                    "title": meta["title"],
                    "is_subagent": meta["is_subagent"],
                    "parent_id": meta.get("parent_id", ""),
                    "agent_name": meta.get("agent_name", ""),
                    "killed": meta["killed"],
                    "in_db": meta["in_db"],
                    "workspace": meta["workspace"],
                    "first_dt": first_dt,
                    "last_dt": last_dt,
                    "step_count": len(filtered_steps),
                    "token_step_count": sum(1 for s in filtered_steps if s["has_tokens"]),
                    "input_tokens": sum(s["input_tokens"] for s in filtered_steps),
                    "cache_read_tokens": sum(s["cache_read_tokens"] for s in filtered_steps),
                    "output_tokens": sum(s["output_tokens"] for s in filtered_steps),
                    "thinking_tokens": sum(s["thinking_tokens"] for s in filtered_steps),
                    "response_tokens": sum(s["response_tokens"] for s in filtered_steps),
                    "avg_ttft_s": speed_info["avg_ttft_s"],
                    "stream_tps": speed_info["stream_tps"],
                    "e2e_tps": speed_info["e2e_tps"],
                    "cost_total": sum(s["cost_total"] for s in filtered_steps),
                    "compact_events": [
                        ce
                        for ce in compact_events
                        if (not start_dt or (ce["dt"] and ce["dt"] >= start_dt))
                        and (not end_dt or (ce["dt"] and ce["dt"] <= end_dt))
                    ],
                }
                all_convs.append(conv_summary)

        return all_convs, all_steps
