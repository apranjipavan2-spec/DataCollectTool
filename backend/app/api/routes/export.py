"""Export endpoints — CSV, Stata .dta, and Google Sheets for form submissions."""

import csv
import io
import logging

logger = logging.getLogger(__name__)
from datetime import datetime, timedelta, timezone
from typing import Optional

try:
    import pandas as pd
    HAS_PANDAS = True
except ImportError:
    HAS_PANDAS = False

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from fastapi.responses import StreamingResponse, JSONResponse
from sqlalchemy.orm import Session

from app.core.database import get_db
from app.core.deps import require_supervisor
from app.core.security import verify_api_key
from app.models.api_key import ApiKey
from app.models.form import Form
from app.models.submission import Submission
from app.models.user import User
from app.services.field_encrypt import decrypt_identifiers
from fastapi import Query as _Query

router = APIRouter()


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------

def _flatten(data: dict, parent_key: str = "", sep: str = "__") -> dict:
    """Recursively flatten nested dicts/lists into dot-separated keys.

    Scalar lists (multi-select answers) collapse into one comma-joined
    column under the question's own key, so exported columns match the
    form's question count. Lists of dicts (repeat groups) still explode
    one column set per index since each entry has its own sub-fields.
    """
    items: dict = {}
    for k, v in data.items():
        key = f"{parent_key}{sep}{k}" if parent_key else k
        if isinstance(v, dict):
            items.update(_flatten(v, key, sep))
        elif isinstance(v, list):
            if v and all(isinstance(elem, dict) for elem in v):
                for i, elem in enumerate(v):
                    items.update(_flatten(elem, f"{key}__{i}", sep))
            else:
                items[key] = ", ".join(str(elem) for elem in v)
        else:
            items[key] = v
    return items


def _query_submissions(
    db: Session,
    form_id: str,
    tenant_id: str,
    date_from: Optional[datetime],
    date_to: Optional[datetime],
    status: Optional[str],
    received_from: Optional[datetime] = None,
    received_to: Optional[datetime] = None,
):
    """Build a filtered query for submissions.

    date_* filter on local_created_at (the phone's clock, when the interview
    happened); received_* on server_received_at (when it reached the server),
    so an incremental pull never misses an interview synced days late."""
    q = db.query(Submission).filter(
        Submission.form_id == form_id,
        Submission.tenant_id == tenant_id,
        Submission.is_duplicate == False,  # noqa: E712 — confirmed duplicates excluded from every export
    )
    if date_from:
        q = q.filter(Submission.local_created_at >= date_from)
    if date_to:
        q = q.filter(Submission.local_created_at <= date_to)
    if received_from:
        q = q.filter(Submission.server_received_at >= received_from)
    if received_to:
        q = q.filter(Submission.server_received_at <= received_to)
    if status:
        q = q.filter(Submission.status == status)
    return q.all()


def _parse_iso(name: str, value: Optional[str]) -> Optional[datetime]:
    """ISO date/datetime query param → datetime (naive = UTC), 422 if malformed."""
    if not value:
        return None
    try:
        dt = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        raise HTTPException(status_code=422, detail=f"Invalid {name} format — use ISO, e.g. 2026-10-01")
    return dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)


def _build_enumerator_map(db: Session, tenant_id: str) -> dict:
    """Return {user_id_uuid: name} for all users in the tenant."""
    users = db.query(User).filter(User.tenant_id == tenant_id).all()
    return {u.id: u.name or u.phone for u in users}


def _build_rows(subs: list, enumerator_map: dict, form_schema: dict | None = None) -> list[dict]:
    """Convert submission ORM objects into flat dicts for export."""
    # Respondent name — the Form Builder identifier field(s) if set, else a
    # label/name guess (same logic the submissions list and media gallery
    # use), so exports carry the same "who is this row" column as the UI.
    from app.api.routes.submissions import _respondent_fields, _identifier_fields, _respondent_label
    respondent_fields = _respondent_fields(form_schema or {}, _identifier_fields(form_schema or {}))

    # Only emit GPS columns when the form actually has a GPS question — otherwise
    # every export carries 6 always-empty gps_* columns for forms that never ask for it.
    has_gps_field = any(c.startswith("gps_") for c in _meta_columns(form_schema))

    rows = []
    for s in subs:
        flat = _flatten(decrypt_identifiers(s.data_json or {}, form_schema))
        row = {
            "submission_id": str(s.id),
            "respondent": (_respondent_label(flat, respondent_fields) or "") if respondent_fields else "",
            "enumerator_id": str(s.enumerator_id) if s.enumerator_id else "",
            "enumerator_name": enumerator_map.get(s.enumerator_id, ""),
            "form_version": s.form_version or "",
            "status": s.status or "",
        }
        if has_gps_field:
            row.update({
                "gps_open_lat": (s.gps_open or {}).get("lat"),
                "gps_open_lng": (s.gps_open or {}).get("lng"),
                "gps_open_accuracy": (s.gps_open or {}).get("accuracy"),
                "gps_submit_lat": (s.gps_submit or {}).get("lat"),
                "gps_submit_lng": (s.gps_submit or {}).get("lng"),
                "gps_submit_accuracy": (s.gps_submit or {}).get("accuracy"),
            })
        row["local_created_at"] = str(s.local_created_at) if s.local_created_at else ""
        row["server_received_at"] = str(s.server_received_at) if s.server_received_at else ""
        row.update(flat)
        rows.append(row)
    return rows


_META_COLUMNS = [
    "submission_id", "respondent", "enumerator_id", "enumerator_name", "form_version",
    "status", "gps_open_lat", "gps_open_lng", "gps_open_accuracy",
    "gps_submit_lat", "gps_submit_lng", "gps_submit_accuracy",
    "local_created_at", "server_received_at",
]


def _meta_columns(form_schema: dict | None) -> list[str]:
    """_META_COLUMNS, minus the gps_* columns when the form has no GPS question."""
    has_gps_field = any(
        f.get("type") == "gps"
        for sec in (form_schema or {}).get("sections", [])
        for f in sec.get("fields", [])
    )
    if has_gps_field:
        return _META_COLUMNS
    return [c for c in _META_COLUMNS if not c.startswith("gps_")]


def _order_columns(present_keys: list[str], meta_cols: list[str], schema_fields: list[str]) -> list[str]:
    """Column order for an export: fixed meta columns, then questions in
    questionnaire order, then any leftover data_json keys not in the current
    schema (e.g. repeat-group sub-fields, or a question removed since some
    exported submissions were collected) in their original first-seen order —
    never left in arbitrary dict order."""
    present = set(present_keys)
    ordered = [c for c in meta_cols if c in present]
    ordered += [f for f in schema_fields if f in present and f not in meta_cols]
    seen = set(ordered)
    ordered += [k for k in present_keys if k not in seen]
    return ordered


def _sanitize_stata_colname(name: str) -> str:
    """Stata variable names: max 32 chars, alphanumeric + underscore, start with letter/underscore."""
    clean = "".join(c if c.isalnum() or c == "_" else "_" for c in name)
    if clean and clean[0].isdigit():
        clean = "_" + clean
    return clean[:32]


# ---------------------------------------------------------------------------
# CSV export
# ---------------------------------------------------------------------------

def _field_key(field: dict) -> str:
    """The data_json key a schema field actually corresponds to.

    Modern schemas (form builder, XLSForm import) give every field a random
    UUID `id` plus a separate mnemonic `name` — data_json is keyed by `name`.
    Some older/seed schemas have no `name` at all and use `id` as the
    mnemonic key directly, so fall back to `id` when `name` is absent.
    """
    return field.get("name") or field.get("id", "")


def _iter_schema_fields(form_schema: dict):
    """Yield every field dict in a form schema, depth-first through
    subsections — mirrors the frontend's getAllFieldsInOrder (formUtils.ts)
    so a field nested in a subsection isn't invisible to backend schema reads."""
    def walk(sections):
        for s in sections or []:
            yield from s.get("fields", [])
            if s.get("subsections"):
                yield from walk(s["subsections"])
    yield from walk((form_schema or {}).get("sections", []))


def _all_schema_field_names(form_schema: dict) -> list[str]:
    """All field names in a form schema, in document order, deduplicated."""
    names: list[str] = []
    seen: set[str] = set()
    for f in _iter_schema_fields(form_schema):
        name = _field_key(f)
        if name and name not in seen:
            names.append(name)
            seen.add(name)
    return names


def _build_label_maps(form_schema: dict) -> tuple[dict, dict]:
    """Returns (name_to_label, name_to_option_labels) from a form json_schema.

    Keyed by the field's actual data_json key (see _field_key) — a lookup by
    the schema's internal `id` alone never matches modern-schema forms.
    """
    name_to_label: dict = {}
    name_to_options: dict = {}
    for f in _iter_schema_fields(form_schema):
        fname = _field_key(f)
        if fname:
            name_to_label[fname] = f.get("label", fname)
            opts = f.get("options", [])
            if opts:
                name_to_options[fname] = {o.get("value", ""): o.get("label", o.get("value", "")) for o in opts}
    return name_to_label, name_to_options


def _pad_missing_schema_fields(rows: list[dict], form_schema: dict | None) -> None:
    """Ensure every schema question has a key in every row (blank if nobody
    in this export ever answered it), so that question still appears as its
    own column instead of silently vanishing — e.g. a question whose skip
    logic never evaluates true for anyone in the exported set, or one added
    to the form after the earliest exported submissions. No-op if every
    schema field already appears in at least one row."""
    schema_fields = _all_schema_field_names(form_schema or {})
    if not schema_fields or not rows:
        return
    present: set[str] = set()
    for row in rows:
        present.update(row.keys())
    missing = [f for f in schema_fields if f not in present]
    if not missing:
        return
    for row in rows:
        for f in missing:
            row.setdefault(f, "")


def _decode_row_values(rows: list[dict], name_to_options: dict) -> list[dict]:
    """Decode choice-field values to their option labels, in place on copies.

    Values are plain strings after `_flatten` — including multi-select answers,
    which `_flatten` already comma-joins under the field's own key. Splitting on
    ", " and decoding each token independently handles both single- and
    multi-select uniformly. Column keys are never touched here.
    """
    if not name_to_options:
        return rows
    decoded = []
    for row in rows:
        new_row = dict(row)
        for k, opts in name_to_options.items():
            v = new_row.get(k)
            if isinstance(v, str) and v:
                new_row[k] = ", ".join(opts.get(part.strip(), part.strip()) for part in v.split(", "))
        decoded.append(new_row)
    return decoded


@router.get("/{form_id}/csv")
def export_csv(
    form_id: str,
    date_from: Optional[datetime] = Query(None),
    date_to: Optional[datetime] = Query(None),
    status: Optional[str] = Query(None),
    labels: bool = Query(True, description="Use field labels as column headers and decode choice values"),
    user: dict = Depends(require_supervisor),
    db: Session = Depends(get_db),
):
    """Export submissions as CSV. Human-readable headers + decoded choice values by default; ?labels=false for raw field codes/values."""
    form = db.query(Form).filter(
        Form.id == form_id, Form.tenant_id == user["tenant_id"]
    ).first()
    if not form:
        raise HTTPException(status_code=404, detail="Form not found")

    subs = _query_submissions(db, form_id, user["tenant_id"], date_from, date_to, status)
    enum_map = _build_enumerator_map(db, user["tenant_id"])
    rows = _build_rows(subs, enum_map, form.json_schema)
    _pad_missing_schema_fields(rows, form.json_schema)

    if not rows:
        # No submissions matched — still emit every question as a column so
        # the file shows the form's full structure instead of looking empty/broken.
        schema_fields = _all_schema_field_names(form.json_schema or {})
        meta_cols = _meta_columns(form.json_schema)
        all_keys = meta_cols + [f for f in schema_fields if f not in meta_cols]
        if labels:
            id_to_label, _ = _build_label_maps(form.json_schema or {})
            all_keys = [id_to_label.get(k, k) for k in all_keys]
        buf = io.StringIO()
        csv.DictWriter(buf, fieldnames=all_keys).writeheader()
        buf.seek(0)
        fname = f"{form.title}{'_raw' if not labels else ''}.csv"
        return StreamingResponse(
            iter([buf.getvalue()]),
            media_type="text/csv",
            headers={"Content-Disposition": f'attachment; filename="{fname}"'},
        )

    present_keys: list[str] = []
    seen: set[str] = set()
    for row in rows:
        for k in row:
            if k not in seen:
                present_keys.append(k)
                seen.add(k)
    schema_fields = _all_schema_field_names(form.json_schema or {})
    meta_cols = _meta_columns(form.json_schema)
    all_keys = _order_columns(present_keys, meta_cols, schema_fields)

    if labels:
        id_to_label, id_to_options = _build_label_maps(form.json_schema or {})
        rows = _decode_row_values(rows, id_to_options)
        all_keys = [id_to_label.get(k, k) for k in all_keys]
        # Remap row keys → labels
        rows = [{id_to_label.get(k, k): v for k, v in row.items()} for row in rows]

    buf = io.StringIO()
    writer = csv.DictWriter(buf, fieldnames=all_keys, extrasaction="ignore")
    writer.writeheader()
    writer.writerows(rows)
    buf.seek(0)

    fname = f"{form.title}{'_raw' if not labels else ''}.csv"
    return StreamingResponse(
        iter([buf.getvalue()]),
        media_type="text/csv",
        headers={"Content-Disposition": f'attachment; filename="{fname}"'},
    )


# ---------------------------------------------------------------------------
# JSON export (API key or JWT auth)
# ---------------------------------------------------------------------------

def _resolve_user_from_request(request: Request, db: Session) -> dict:
    """Resolve user from X-API-Key header or fall back to JWT Bearer."""
    api_key_header = request.headers.get("X-API-Key")
    if api_key_header:
        from app.core.deps import assert_tenant_active, find_api_key
        matching = find_api_key(db, api_key_header)
        if not matching:
            raise HTTPException(status_code=401, detail="Invalid API key")
        from sqlalchemy import func
        matching.last_used_at = func.now()
        db.commit()
        creator = db.query(User).filter(User.id == matching.created_by_id).first()
        if not creator:
            raise HTTPException(status_code=401, detail="Key creator no longer exists")
        if creator.role not in ("org_admin", "supervisor"):
            raise HTTPException(status_code=403, detail="Insufficient permissions")
        from app.core.database import set_tenant_context
        set_tenant_context(db, str(matching.tenant_id))
        assert_tenant_active(db, str(matching.tenant_id))  # suspended orgs lose API access too

        from app.api.routes.billing import check_feature
        check_feature(str(matching.tenant_id), "api_write", db)
        # No monthly API-call cap on these read feeds: Saathi polls them often (decision 2026-11-07).

        return {
            "sub": str(creator.id),
            "tenant_id": str(matching.tenant_id),
            "role": creator.role,
            "api_key_id": str(matching.id),
        }
    auth_header = request.headers.get("Authorization", "")
    if not auth_header.startswith("Bearer "):
        raise HTTPException(status_code=401, detail="Authentication required")
    from jwt import PyJWTError as JWTError
    from app.core.security import decode_token
    from app.core.database import set_tenant_context
    try:
        payload = decode_token(auth_header[7:])
    except JWTError:
        raise HTTPException(status_code=401, detail="Invalid token")
    if payload.get("role") not in ("org_admin", "supervisor"):
        raise HTTPException(status_code=403, detail="Insufficient permissions")
    set_tenant_context(db, payload["tenant_id"])
    return payload


# ---------------------------------------------------------------------------
# Machine feeds for the organisation's own systems (API key or JWT)
# ---------------------------------------------------------------------------

_TOTALS_EXCLUDED = ("draft", "rejected")
_IST = timezone(timedelta(hours=5, minutes=30))


def _tzinfo(name: str):
    try:
        from zoneinfo import ZoneInfo
        return ZoneInfo(name)
    except Exception:
        if name == "Asia/Kolkata":  # minimal images may lack tzdata; IST has no DST
            return _IST
        raise HTTPException(status_code=422, detail=f"Unknown time zone '{name}'")


@router.get("/forms")
def export_forms(request: Request, status: Optional[str] = Query(None), db: Session = Depends(get_db)):
    """Forms in the caller's organisation, with their question names — for API-key clients
    that need form ids before calling /totals or /submissions/{id}/json."""
    user = _resolve_user_from_request(request, db)
    q = db.query(Form).filter(Form.tenant_id == user["tenant_id"])
    if status:
        q = q.filter(Form.status == status)
    out = []
    for f in q.order_by(Form.created_at.desc()).all():
        out.append({
            "id": str(f.id), "title": f.title, "status": f.status, "version": f.version,
            "created_at": f.created_at.isoformat() if f.created_at else None,
            "updated_at": f.updated_at.isoformat() if f.updated_at else None,
            "questions": [{"name": _field_key(x), "label": x.get("label"), "type": x.get("type")}
                          for x in _iter_schema_fields(f.json_schema or {}) if _field_key(x)],
        })
    return out


@router.get("/totals/{form_id}")
def export_totals(
    form_id: str,
    request: Request,
    group_by: str = Query("month", pattern="^(month|week|day|none)$"),
    time_basis: str = Query("received", pattern="^(received|collected)$",
                            description="received = server_received_at; collected = phone time"),
    tz: str = Query("Asia/Kolkata", description="Time zone for month/day boundaries"),
    date_from: Optional[str] = Query(None), date_to: Optional[str] = Query(None),
    received_from: Optional[str] = Query(None), received_to: Optional[str] = Query(None),
    status: Optional[str] = Query(None, description="Default: all except draft and rejected"),
    db: Session = Depends(get_db),
):
    """Exact totals per period: count; n/sum/average/min/max per number question; count per
    answer per choice question. No small-number hiding — this is the org's own data feed.
    Identifier fields are never read. One API call per form regardless of period count."""
    from app.services.results_aggregate import build_exact_totals
    user = _resolve_user_from_request(request, db)
    form = db.query(Form).filter(Form.id == form_id, Form.tenant_id == user["tenant_id"]).first()
    if not form:
        raise HTTPException(status_code=404, detail="Form not found")
    zone = _tzinfo(tz)

    subs = _query_submissions(db, form_id, user["tenant_id"],
                              _parse_iso("date_from", date_from), _parse_iso("date_to", date_to), status,
                              _parse_iso("received_from", received_from), _parse_iso("received_to", received_to))
    if not status:
        subs = [s for s in subs if (s.status or "") not in _TOTALS_EXCLUDED]

    def period(s):
        ts = s.server_received_at if time_basis == "received" else (s.local_created_at or s.server_received_at)
        if group_by == "none":
            return "all"
        if ts is None:
            return None  # counted in overall, not in any period
        local = (ts if ts.tzinfo else ts.replace(tzinfo=timezone.utc)).astimezone(zone)
        if group_by == "month":
            return local.strftime("%Y-%m")
        if group_by == "week":
            y, w, _ = local.isocalendar()
            return f"{y}-W{w:02d}"
        return local.strftime("%Y-%m-%d")

    totals = build_exact_totals(form.json_schema or {}, [(s.data_json or {}, period(s)) for s in subs])
    return {
        "form_id": str(form.id),
        "form_title": form.title,
        "generated_at": datetime.now(timezone.utc).isoformat(),
        "group_by": group_by, "time_basis": time_basis, "tz": tz,
        "filters": {"date_from": date_from, "date_to": date_to, "received_from": received_from,
                    "received_to": received_to, "status": status or "all except draft, rejected"},
        **totals,
    }


@router.get("/submissions/{form_id}/json")
def export_json(
    form_id: str,
    request: Request,
    date_from: Optional[str] = Query(None),
    date_to: Optional[str] = Query(None),
    status: Optional[str] = Query(None),
    received_from: Optional[str] = Query(None, description="server_received_at >= (ISO)"),
    received_to: Optional[str] = Query(None, description="server_received_at <= (ISO)"),
    db: Session = Depends(get_db),
):
    """Flat JSON array of all submissions. Designed for external tools (FG Analyzer, FG Data Cleaner) to consume via API key auth."""
    user = _resolve_user_from_request(request, db)

    form = db.query(Form).filter(
        Form.id == form_id, Form.tenant_id == user["tenant_id"]
    ).first()
    if not form:
        raise HTTPException(status_code=404, detail="Form not found")

    date_from_dt: Optional[datetime] = None
    date_to_dt: Optional[datetime] = None
    if date_from:
        try:
            date_from_dt = datetime.fromisoformat(date_from)
        except ValueError:
            raise HTTPException(status_code=422, detail="Invalid date_from format")
    if date_to:
        try:
            date_to_dt = datetime.fromisoformat(date_to)
        except ValueError:
            raise HTTPException(status_code=422, detail="Invalid date_to format")

    subs = _query_submissions(db, form_id, user["tenant_id"], date_from_dt, date_to_dt, status,
                              _parse_iso("received_from", received_from), _parse_iso("received_to", received_to))
    enum_map = _build_enumerator_map(db, user["tenant_id"])

    result = []
    meta = {
        "_meta": True,
        "form_title": form.title,
        "field_count": len([
            f for section in (form.json_schema or {}).get("sections", [])
            for f in section.get("fields", [])
        ]),
        "submission_count": len(subs),
        "exported_at": datetime.utcnow().isoformat() + "Z",
    }
    result.append(meta)

    for s in subs:
        flat = _flatten(decrypt_identifiers(s.data_json or {}, form.json_schema))
        row = {
            "submission_id": str(s.id),
            "serial_no": s.serial_no,
            "enumerator_name": enum_map.get(s.enumerator_id, ""),
            "submitted_at": s.local_created_at.isoformat() if s.local_created_at else (
                s.server_received_at.isoformat() if s.server_received_at else None
            ),
            "received_at": s.server_received_at.isoformat() if s.server_received_at else None,
            "status": s.status or "",
            **flat,
        }
        result.append(row)

    return JSONResponse(content=result)


# ---------------------------------------------------------------------------
# PDF summary report
# ---------------------------------------------------------------------------

@router.get("/{form_id}/pdf")
def export_pdf(
    form_id: str,
    date_from: Optional[datetime] = Query(None),
    date_to: Optional[datetime] = Query(None),
    status: Optional[str] = Query(None),
    user: dict = Depends(require_supervisor),
    db: Session = Depends(get_db),
):
    """Generate a PDF summary report for a form."""
    try:
        from fpdf import FPDF
    except ImportError:
        raise HTTPException(status_code=501, detail="fpdf2 not installed — run: pip install fpdf2")

    form = db.query(Form).filter(Form.id == form_id, Form.tenant_id == user["tenant_id"]).first()
    if not form:
        raise HTTPException(status_code=404, detail="Form not found")

    subs = _query_submissions(db, form_id, user["tenant_id"], date_from, date_to, status)
    enum_map = _build_enumerator_map(db, user["tenant_id"])

    total = len(subs)
    status_counts: dict = {}
    enum_stats: dict = {}

    for s in subs:
        status_counts[s.status] = status_counts.get(s.status, 0) + 1
        ename = enum_map.get(s.enumerator_id, "Unknown")
        if ename not in enum_stats:
            enum_stats[ename] = {"total": 0, "approved": 0, "flagged": 0, "rejected": 0, "synced": 0}
        enum_stats[ename]["total"] += 1
        enum_stats[ename][s.status] = enum_stats[ename].get(s.status, 0) + 1

    pdf = FPDF()
    pdf.set_auto_page_break(auto=True, margin=15)
    pdf.add_page()

    # Title block
    pdf.set_font("Helvetica", "B", 18)
    pdf.set_text_color(14, 165, 233)
    pdf.cell(0, 12, "FieldGovern Data Report", ln=True)
    pdf.set_font("Helvetica", "B", 13)
    pdf.set_text_color(30, 30, 46)
    title = form.title[:80]
    pdf.cell(0, 8, title, ln=True)
    pdf.set_font("Helvetica", "", 9)
    pdf.set_text_color(100, 100, 120)
    pdf.cell(0, 6, f"Generated: {datetime.utcnow().strftime('%Y-%m-%d %H:%M UTC')}", ln=True)
    if date_from:
        to_str = date_to.strftime("%Y-%m-%d") if date_to else "present"
        pdf.cell(0, 6, f"Period: {date_from.strftime('%Y-%m-%d')} to {to_str}", ln=True)
    pdf.ln(3)
    pdf.set_draw_color(14, 165, 233)
    pdf.line(10, pdf.get_y(), 200, pdf.get_y())
    pdf.ln(4)

    # Summary
    pdf.set_font("Helvetica", "B", 11)
    pdf.set_text_color(30, 30, 46)
    pdf.cell(0, 7, "Summary", ln=True)
    pdf.set_font("Helvetica", "", 10)
    pdf.set_text_color(60, 60, 80)
    pdf.cell(60, 6, "Total Submissions:")
    pdf.set_font("Helvetica", "B", 10)
    pdf.cell(0, 6, str(total), ln=True)
    pdf.set_font("Helvetica", "", 10)
    for st in ["approved", "synced", "flagged", "rejected"]:
        cnt = status_counts.get(st, 0)
        if cnt > 0:
            pdf.cell(60, 6, f"  {st.capitalize()}:")
            pdf.cell(0, 6, str(cnt), ln=True)
    pdf.ln(4)

    # Enumerator performance table
    if enum_stats:
        pdf.set_font("Helvetica", "B", 11)
        pdf.set_text_color(30, 30, 46)
        pdf.cell(0, 7, "Enumerator Performance", ln=True)
        pdf.ln(1)

        col_w = [72, 22, 25, 22, 22]
        headers = ["Enumerator", "Total", "Approved", "Flagged", "Rejected"]
        pdf.set_fill_color(14, 165, 233)
        pdf.set_text_color(255, 255, 255)
        pdf.set_font("Helvetica", "B", 9)
        for i, h in enumerate(headers):
            pdf.cell(col_w[i], 7, h, border=0, align="C" if i > 0 else "L", fill=True)
        pdf.ln()

        pdf.set_text_color(30, 30, 46)
        pdf.set_font("Helvetica", "", 9)
        for idx, (ename, st) in enumerate(sorted(enum_stats.items(), key=lambda x: -x[1]["total"])):
            fill = idx % 2 == 0
            if fill:
                pdf.set_fill_color(235, 245, 255)
            pdf.cell(col_w[0], 6, ename[:42], border=0, fill=fill)
            pdf.cell(col_w[1], 6, str(st["total"]), border=0, align="C", fill=fill)
            pdf.cell(col_w[2], 6, str(st.get("approved", 0)), border=0, align="C", fill=fill)
            pdf.cell(col_w[3], 6, str(st.get("flagged", 0)), border=0, align="C", fill=fill)
            pdf.cell(col_w[4], 6, str(st.get("rejected", 0)), border=0, align="C", fill=fill)
            pdf.ln()

    buf = io.BytesIO()
    pdf.output(buf)
    buf.seek(0)
    safe_title = "".join(c for c in form.title if c.isalnum() or c in " _-")

    return StreamingResponse(
        buf,
        media_type="application/pdf",
        headers={"Content-Disposition": f'attachment; filename="{safe_title}_report.pdf"'},
    )


# ---------------------------------------------------------------------------
# Stata .dta export
# ---------------------------------------------------------------------------

@router.get("/{form_id}/dta")
def export_dta(
    form_id: str,
    date_from: Optional[datetime] = Query(None, description="Filter: local_created_at >="),
    date_to: Optional[datetime] = Query(None, description="Filter: local_created_at <="),
    status: Optional[str] = Query(None, description="Filter by submission status"),
    user: dict = Depends(require_supervisor),
    db: Session = Depends(get_db),
):
    """Export submissions for a form as Stata .dta file."""
    from app.api.routes.billing import check_feature
    check_feature(user["tenant_id"], "spss_export", db)

    if not HAS_PANDAS:
        raise HTTPException(status_code=501, detail="Stata export requires pandas. Install pandas to enable this feature.")

    form = db.query(Form).filter(
        Form.id == form_id, Form.tenant_id == user["tenant_id"]
    ).first()
    if not form:
        raise HTTPException(status_code=404, detail="Form not found")

    subs = _query_submissions(db, form_id, user["tenant_id"], date_from, date_to, status)
    enum_map = _build_enumerator_map(db, user["tenant_id"])
    rows = _build_rows(subs, enum_map, form.json_schema)

    if not rows:
        # Return an empty .dta with no observations
        df = pd.DataFrame()
    else:
        df = pd.DataFrame(rows)

    # Sanitize column names for Stata compatibility
    col_renames = {}
    used_names: set[str] = set()
    for col in df.columns:
        clean = _sanitize_stata_colname(col)
        # Deduplicate
        base = clean
        counter = 2
        while clean in used_names:
            suffix = str(counter)
            clean = base[: 32 - len(suffix)] + suffix
            counter += 1
        used_names.add(clean)
        col_renames[col] = clean
    df.rename(columns=col_renames, inplace=True)

    # Convert object columns to string to avoid Stata type issues
    for col in df.columns:
        if df[col].dtype == object:
            df[col] = df[col].astype(str).replace("None", "")

    # Numeric coercion: try to convert string columns that look numeric
    for col in df.columns:
        if df[col].dtype == object:
            try:
                converted = pd.to_numeric(df[col], errors="coerce")
                # Only convert if most values parsed successfully
                if converted.notna().sum() > 0 and converted.isna().sum() <= df[col].eq("").sum():
                    df[col] = converted
            except (ValueError, TypeError):
                pass

    # Write .dta to bytes buffer
    buf = io.BytesIO()
    try:
        df.to_stata(
            buf,
            write_index=False,
            version=118,  # Stata 14+ format — wide compatibility
            convert_dates=None,
        )
    except Exception as e:
        logger.exception("Stata .dta export failed")
        raise HTTPException(status_code=500, detail="Failed to generate export file. Please try again.")

    buf.seek(0)
    filename = f"{form.title}.dta"

    return StreamingResponse(
        buf,
        media_type="application/x-stata-dta",
        headers={"Content-Disposition": f'attachment; filename="{filename}"'},
    )


# ---------------------------------------------------------------------------
# Stata alias + SPSS export
# ---------------------------------------------------------------------------

@router.get("/{form_id}/stata")
def export_stata(
    form_id: str,
    date_from: Optional[datetime] = Query(None),
    date_to: Optional[datetime] = Query(None),
    status: Optional[str] = Query(None),
    user: dict = Depends(require_supervisor),
    db: Session = Depends(get_db),
):
    """Export submissions as Stata .dta (alias for /dta endpoint)."""
    return export_dta(form_id=form_id, date_from=date_from, date_to=date_to, status=status, user=user, db=db)


@router.get("/{form_id}/spss")
def export_spss(
    form_id: str,
    date_from: Optional[datetime] = Query(None),
    date_to: Optional[datetime] = Query(None),
    status: Optional[str] = Query(None),
    user: dict = Depends(require_supervisor),
    db: Session = Depends(get_db),
):
    """Export submissions as SPSS .sav file using pyreadstat."""
    from app.api.routes.billing import check_feature
    check_feature(user["tenant_id"], "spss_export", db)

    try:
        import pyreadstat
    except ImportError:
        raise HTTPException(status_code=501, detail="pyreadstat not installed — run: pip install pyreadstat")

    if not HAS_PANDAS:
        raise HTTPException(status_code=501, detail="SPSS export requires pandas.")

    form = db.query(Form).filter(
        Form.id == form_id, Form.tenant_id == user["tenant_id"]
    ).first()
    if not form:
        raise HTTPException(status_code=404, detail="Form not found")

    subs = _query_submissions(db, form_id, user["tenant_id"], date_from, date_to, status)
    enum_map = _build_enumerator_map(db, user["tenant_id"])
    rows = _build_rows(subs, enum_map, form.json_schema)

    df = pd.DataFrame(rows) if rows else pd.DataFrame()

    schema = form.json_schema or {}
    raw_fields = schema.get("fields", [])
    if not raw_fields and schema.get("sections"):
        for sec in schema["sections"]:
            raw_fields.extend(sec.get("fields", []))
    variable_labels = {_field_key(f): f.get("label", _field_key(f)) for f in raw_fields if _field_key(f)}

    col_renames: dict = {}
    used_names: set = set()
    for col in df.columns:
        clean = _sanitize_stata_colname(col)
        base = clean
        counter = 2
        while clean in used_names:
            suffix = str(counter)
            clean = base[: 32 - len(suffix)] + suffix
            counter += 1
        used_names.add(clean)
        col_renames[col] = clean
    df.rename(columns=col_renames, inplace=True)

    for col in df.columns:
        if df[col].dtype == object:
            df[col] = df[col].astype(str).replace("None", "")

    import tempfile
    import os
    with tempfile.NamedTemporaryFile(suffix=".sav", delete=False) as tmp:
        tmp_path = tmp.name

    try:
        col_labels = {col_renames.get(k, k): v for k, v in variable_labels.items() if col_renames.get(k, k) in df.columns}
        pyreadstat.write_sav(df, tmp_path, column_labels=col_labels)
        with open(tmp_path, "rb") as f:
            content = f.read()
    except Exception as e:
        logger.exception("SPSS .sav export failed")
        raise HTTPException(status_code=500, detail="Failed to generate export file. Please try again.")
    finally:
        os.unlink(tmp_path)

    filename = f"{form.title}.sav"
    return StreamingResponse(
        iter([content]),
        media_type="application/octet-stream",
        headers={"Content-Disposition": f'attachment; filename="{filename}"'},
    )


# ---------------------------------------------------------------------------
# Google Sheets — connection status check
# ---------------------------------------------------------------------------

@router.get("/sheets/status")
def sheets_status(user: dict = Depends(require_supervisor)):
    """Return whether Google Drive/Sheets OAuth is configured for this server."""
    import os
    from app.core.config import settings
    token_path = settings.GDRIVE_TOKEN_PATH
    configured = os.path.exists(token_path)
    return {"configured": configured}


# ---------------------------------------------------------------------------
# Google Sheets export
# ---------------------------------------------------------------------------

@router.post("/{form_id}/sheets")
def export_sheets(
    form_id: str,
    date_from: Optional[datetime] = Query(None, description="Filter: local_created_at >="),
    date_to: Optional[datetime] = Query(None, description="Filter: local_created_at <="),
    status: Optional[str] = Query(None, description="Filter by submission status"),
    user: dict = Depends(require_supervisor),
    db: Session = Depends(get_db),
):
    """Export submissions to a new Google Sheet and return its URL.

    Requires Google Drive + Sheets OAuth to be configured
    (run scripts/gdrive_auth.py with the updated scopes).
    """
    try:
        from app.services.sheets import export_to_sheets
    except ImportError as e:
        from fastapi import HTTPException as _HTTPException
        raise _HTTPException(status_code=501, detail=f"Google Sheets service unavailable: {e}")

    from fastapi import HTTPException

    form = db.query(Form).filter(
        Form.id == form_id, Form.tenant_id == user["tenant_id"]
    ).first()
    if not form:
        raise HTTPException(status_code=404, detail="Form not found")

    subs = _query_submissions(db, form_id, user["tenant_id"], date_from, date_to, status)
    enum_map = _build_enumerator_map(db, user["tenant_id"])
    rows_dicts = _build_rows(subs, enum_map, form.json_schema)

    if not rows_dicts:
        raise HTTPException(status_code=422, detail="No submissions match the selected filters")

    # Build headers (union across all rows)
    all_keys: list[str] = []
    seen: set[str] = set()
    for row in rows_dicts:
        for k in row:
            if k not in seen:
                all_keys.append(k)
                seen.add(k)

    # Convert to list-of-lists for the Sheets API
    value_rows = [[str(row.get(k, "")) for k in all_keys] for row in rows_dicts]

    date_str = datetime.utcnow().strftime("%Y-%m-%d")
    sheet_title = f"{form.title} — {date_str}"

    try:
        url = export_to_sheets(
            title=sheet_title,
            headers=all_keys,
            rows=value_rows,
            tenant_id=str(user["tenant_id"]),
        )
    except RuntimeError as e:
        raise HTTPException(status_code=503, detail=str(e))
    except Exception as e:
        logger.exception("Google Sheets export failed")
        raise HTTPException(status_code=500, detail="Sheets export failed. Please try again.")

    return {"url": url, "rows": len(value_rows), "title": sheet_title}


# ---------------------------------------------------------------------------
# Excel (.xlsx) export
# ---------------------------------------------------------------------------

@router.get("/{form_id}/xlsx")
def export_xlsx(
    form_id: str,
    date_from: Optional[datetime] = Query(None),
    date_to: Optional[datetime] = Query(None),
    status: Optional[str] = Query(None),
    decode_values: bool = Query(False, description="Fast raw-header pandas path for tool integrations (Cleaner/Analyzer): decodes choice values but keeps field-code headers"),
    labels: bool = Query(True, description="Use field labels as column headers and decode choice values (human download). Ignored when decode_values=true."),
    user: dict = Depends(require_supervisor),
    db: Session = Depends(get_db),
):
    """Export submissions as a formatted Excel .xlsx workbook. Human-readable headers + decoded choice values by default; ?labels=false for raw field codes/values."""
    try:
        import openpyxl
        from openpyxl.styles import Font, PatternFill, Alignment, Border, Side
        from openpyxl.utils import get_column_letter
    except ImportError:
        from fastapi import HTTPException as _E
        raise _E(status_code=501, detail="openpyxl not installed — run: pip install openpyxl")

    from fastapi import HTTPException

    form = db.query(Form).filter(
        Form.id == form_id, Form.tenant_id == user["tenant_id"]
    ).first()
    if not form:
        raise HTTPException(status_code=404, detail="Form not found")

    subs = _query_submissions(db, form_id, user["tenant_id"], date_from, date_to, status)
    enum_map = _build_enumerator_map(db, user["tenant_id"])
    rows_dicts = _build_rows(subs, enum_map, form.json_schema)
    _pad_missing_schema_fields(rows_dicts, form.json_schema)

    use_labels = labels and not decode_values

    # Build unified column list, in questionnaire order, before any label remap
    present_keys: list[str] = []
    seen: set[str] = set()
    for row in rows_dicts:
        for k in row:
            if k not in seen:
                present_keys.append(k)
                seen.add(k)
    schema_fields = _all_schema_field_names(form.json_schema or {})
    meta_cols = _meta_columns(form.json_schema)
    all_keys = _order_columns(present_keys, meta_cols, schema_fields)

    if decode_values or use_labels:
        id_to_label, id_to_options = _build_label_maps(form.json_schema or {})
        rows_dicts = _decode_row_values(rows_dicts, id_to_options)
        if use_labels:
            rows_dicts = [{id_to_label.get(k, k): v for k, v in row.items()} for row in rows_dicts]
            all_keys = [id_to_label.get(k, k) for k in all_keys]

    # No submissions yet? Still emit the form's structure — the standard metadata
    # columns plus each field from the schema — so the header row isn't empty. The
    # analyzer needs the columns to appear even before any data is collected.
    if not all_keys:
        schema_fields = _all_schema_field_names(form.json_schema or {})
        meta_cols = _meta_columns(form.json_schema)
        all_keys = meta_cols + [f for f in schema_fields if f not in meta_cols]
        if use_labels:
            id_to_label, _ = _build_label_maps(form.json_schema or {})
            all_keys = [id_to_label.get(k, k) for k in all_keys]
        seen = set(all_keys)

    if decode_values:
        # Tool-driven load (Cleaner/TableForge) — they read cell VALUES via
        # pandas and never see the styling below, so the per-cell openpyxl
        # formatting (the human-download path further down) is pure wasted
        # time — it turned a ~530-row form into a 40+ second request. Bulk
        # write via pandas instead, the same fast path export_program_xlsx
        # already uses for program-level pulls.
        df = pd.DataFrame(rows_dicts, columns=all_keys) if rows_dicts else pd.DataFrame(columns=all_keys)
        buf = io.BytesIO()
        with pd.ExcelWriter(buf, engine="openpyxl") as writer:
            df.to_excel(writer, index=False, sheet_name="Submissions")
        buf.seek(0)
        safe_title = "".join(c for c in form.title if c.isalnum() or c in " _-")
        return StreamingResponse(
            buf,
            media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
            headers={"Content-Disposition": f'attachment; filename="{safe_title}.xlsx"'},
        )

    # ── Create workbook ──────────────────────────────────────────────────
    wb = openpyxl.Workbook()
    ws = wb.active
    ws.title = "Submissions"

    # Header style
    header_fill = PatternFill(start_color="1E1E2E", end_color="1E1E2E", fill_type="solid")
    header_font = Font(name="Calibri", bold=True, color="CBA6F7", size=11)
    header_align = Alignment(horizontal="center", vertical="center", wrap_text=True)
    thin = Side(style="thin", color="313244")
    header_border = Border(bottom=Side(style="medium", color="89B4FA"))

    # Alternate row fills
    fill_odd  = PatternFill(start_color="1E1E2E", end_color="1E1E2E", fill_type="solid")
    fill_even = PatternFill(start_color="181825", end_color="181825", fill_type="solid")
    cell_font = Font(name="Calibri", color="CDD6F4", size=10)
    cell_align = Alignment(vertical="center")  # shared — constructing this per-cell was the bottleneck

    # Write headers
    for col_idx, key in enumerate(all_keys, start=1):
        cell = ws.cell(row=1, column=col_idx, value=key)
        cell.font = header_font
        cell.fill = header_fill
        cell.alignment = header_align
        cell.border = header_border

    ws.row_dimensions[1].height = 22
    ws.freeze_panes = "A2"

    # Write data rows — track each column's max string length in the same pass
    # instead of a separate O(rows × cols) re-scan for auto-sizing afterward.
    col_max_len = {key: len(str(key)) for key in all_keys}
    for row_idx, row_dict in enumerate(rows_dicts, start=2):
        fill = fill_odd if row_idx % 2 == 0 else fill_even
        for col_idx, key in enumerate(all_keys, start=1):
            val = row_dict.get(key, "")
            # Coerce None to empty string for display
            if val is None:
                val = ""
            s = str(val) if not isinstance(val, (int, float)) else val
            cell = ws.cell(row=row_idx, column=col_idx, value=s)
            cell.font = cell_font
            cell.fill = fill
            cell.alignment = cell_align
            val_len = len(str(val))
            if val_len > col_max_len[key]:
                col_max_len[key] = val_len

    # Auto-size columns (cap at 50 chars wide)
    for col_idx, key in enumerate(all_keys, start=1):
        col_letter = get_column_letter(col_idx)
        ws.column_dimensions[col_letter].width = min(col_max_len[key] + 2, 50)

    # ── Stream response ──────────────────────────────────────────────────
    buf = io.BytesIO()
    wb.save(buf)
    buf.seek(0)
    safe_title = "".join(c for c in form.title if c.isalnum() or c in " _-")
    filename = f"{safe_title}{'_raw' if not use_labels else ''}.xlsx"

    return StreamingResponse(
        buf,
        media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        headers={"Content-Disposition": f'attachment; filename="{filename}"'},
    )


# ---------------------------------------------------------------------------
# Consent report (DPDP compliance)
# ---------------------------------------------------------------------------

@router.get("/consent-report")
def export_consent_report(
    form_id: str = _Query(..., description="Form ID to export consent data for"),
    user: dict = Depends(require_supervisor),
    db: Session = Depends(get_db),
):
    """Export a CSV of consent records for a form (DPDP compliance)."""
    form = db.query(Form).filter(Form.id == form_id, Form.tenant_id == user["tenant_id"]).first()
    if not form:
        raise HTTPException(status_code=404, detail="Form not found")

    subs = (
        db.query(Submission, User.phone)
        .outerjoin(User, Submission.enumerator_id == User.id)
        .filter(Submission.form_id == form_id, Submission.tenant_id == user["tenant_id"])
        .all()
    )

    buf = io.StringIO()
    writer = csv.writer(buf)
    writer.writerow(["submission_id", "enumerator_phone", "submitted_at", "consent_given", "consent_timestamp"])
    for s, phone in subs:
        writer.writerow([
            str(s.id),
            phone or "",
            s.server_received_at.isoformat() if s.server_received_at else "",
            str(s.consent_given) if s.consent_given is not None else "",
            s.consent_timestamp.isoformat() if s.consent_timestamp else "",
        ])
    buf.seek(0)

    safe_title = "".join(c for c in form.title if c.isalnum() or c in " _-")
    return StreamingResponse(
        iter([buf.getvalue()]),
        media_type="text/csv",
        headers={"Content-Disposition": f'attachment; filename="consent_{safe_title}.csv"'},
    )
