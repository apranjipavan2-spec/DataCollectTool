import re
from datetime import datetime, timezone
from fastapi import APIRouter, BackgroundTasks, Depends, HTTPException, Query, Request
from pydantic import BaseModel
from typing import Any, Literal, Optional
from sqlalchemy.orm import Session
from app.core.database import get_db
from app.core.deps import get_current_user, require_enumerator, require_supervisor, require_org_admin
from app.core.rate_limit import limiter
from app.core.soft_delete import soft_delete
from app.services.pii_redact import mask_aadhaar_in_data
from app.services.field_encrypt import (
    encrypt_identifiers, decrypt_identifiers, encrypt_identifiers_for_form_id,
)
from app.models.submission import Submission
from app.models.submission_draft import SubmissionDraft
from app.models.submission_history import SubmissionHistory
from app.models.form import Form
from app.models.user import User
from app.models.tenant import Tenant
from app.services.email import send_flagged_submission_email
from app.services.webhook import fire_webhooks
from app.services.whatsapp import notify as wa_notify
from app.services.telegram import notify as tg_notify
import asyncio
import logging

logger = logging.getLogger(__name__)
router = APIRouter()


def _fire_webhook_bg(tenant_id: str, event: str, payload: dict, submission_id: str):
    """Fire a single webhook in a background task (new DB session)."""
    from app.core.database import SessionLocal
    db = SessionLocal()
    try:
        fire_webhooks(db, tenant_id, event, payload)
    except Exception:
        logger.warning("Background webhook fire failed for submission %s", submission_id)
    finally:
        db.close()


class SubmissionCreate(BaseModel):
    form_id: str
    form_version: int
    data_json: dict[str, Any]
    gps_open: Optional[dict] = None
    gps_submit: Optional[dict] = None
    local_created_at: Optional[str] = None


VALID_STATUSES = {"synced", "flagged", "approved", "rejected"}


class SubmissionUpdate(BaseModel):
    status: Optional[Literal["synced", "flagged", "approved", "rejected"]] = None
    flag_note: Optional[str] = None
    reviewer_name: Optional[str] = None


class BulkUpdateBody(BaseModel):
    ids: list[str]
    status: str
    flag_note: Optional[str] = None


class SubmissionDataEdit(BaseModel):
    data_json: dict[str, Any]


class SerialNoUpdate(BaseModel):
    serial_no: int


# ── List all submissions ──────────────────────────────────────────────────────

@router.get("/")
def list_submissions(
    form_id: Optional[str] = None,
    enumerator_id: Optional[str] = None,
    status: Optional[str] = None,
    date_from: Optional[str] = None,
    date_to: Optional[str] = None,
    q: Optional[str] = None,
    answer_field: Optional[str] = None,
    answer_value: Optional[str] = None,
    sort_by: Optional[str] = None,
    sort_dir: str = "desc",
    page: int = 1,
    page_size: int = 50,
    backcheck_required: Optional[bool] = None,
    has_violations: Optional[bool] = None,
    duplicate_only: bool = False,
    ids: Optional[str] = None,
    slim: bool = False,
    include_minors: bool = False,
    user=Depends(get_current_user),
    db: Session = Depends(get_db),
):
    role = user.get("role", "")
    if role not in ("org_admin", "supervisor", "enumerator", "master_admin"):
        raise HTTPException(status_code=403, detail="Insufficient permissions")
    try:
        page_size = min(page_size, 5000)
        query = db.query(Submission, User.name).outerjoin(
            User, Submission.enumerator_id == User.id
        ).filter(Submission.tenant_id == user["tenant_id"])
        # Children's-data protection: submissions flagged is_minor are hidden by
        # default (opt-in via include_minors=true, same pattern as duplicate_only)
        # and NEVER visible to the enumerator role regardless of any other param —
        # applied before the `ids=` targeted-fetch branch below so it can't be
        # bypassed by requesting a minor submission's id directly.
        if role == "enumerator":
            query = query.filter(Submission.is_minor == False)  # noqa: E712
        elif not include_minors:
            query = query.filter(Submission.is_minor == False)  # noqa: E712
        if ids:
            # Targeted fetch by id (e.g. duplicate-group compare view) — return
            # exactly what's asked, not silently filtered by duplicate status.
            import uuid as _uuid
            try:
                id_list = [_uuid.UUID(i.strip()) for i in ids.split(",") if i.strip()]
            except ValueError:
                raise HTTPException(400, "Invalid id in ids list")
            query = query.filter(Submission.id.in_(id_list))
        else:
            # Confirmed duplicates are hidden from the default view — the "Marked
            # Duplicate" filter (duplicate_only=true) is the only way to see them.
            query = query.filter(Submission.is_duplicate == (True if duplicate_only else False))
        if role == "enumerator":
            query = query.filter(Submission.enumerator_id == user["sub"])
        if form_id:
            query = query.filter(Submission.form_id == form_id)
        if enumerator_id and role != "enumerator":
            query = query.filter(Submission.enumerator_id == enumerator_id)
        if status:
            query = query.filter(Submission.status == status)
        if backcheck_required is not None:
            query = query.filter(Submission.backcheck_required == backcheck_required)
        if has_violations is not None:
            query = query.filter(Submission.has_violations == has_violations)
        if date_from:
            query = query.filter(Submission.server_received_at >= datetime.fromisoformat(date_from))
        if date_to:
            end = datetime.fromisoformat(date_to).replace(hour=23, minute=59, second=59)
            query = query.filter(Submission.server_received_at <= end)
        if answer_field and answer_value:
            # Filter by a specific question's answer (e.g. "only households in
            # Bengaluru") — case-insensitive partial match, same JSONB ->> text
            # accessor used elsewhere in this file (works for both choice codes
            # and free text; encrypted is_identifier fields won't match, same
            # known limitation as the `q=` search above).
            query = query.filter(Submission.data_json[answer_field].astext.ilike(f"%{answer_value}%"))
        if q:
            # NOTE: this cast-to-text search still matches User.name/phone and any
            # still-plaintext (non-identifier) answer content. It will NOT match a
            # query term that only appears inside an is_identifier-flagged field's
            # value, since that field is now encrypted — decrypting every row of a
            # large, frequently-hit paginated list endpoint just to support that
            # search case isn't worth the cost. The dedicated "find this respondent
            # across all forms" tool (data_rights.py's search_across_forms) is the
            # purpose-built venue for identifier-value search and decrypts properly.
            from sqlalchemy import or_, func, Text
            term = f"%{q}%"
            query = query.filter(
                or_(
                    User.name.ilike(term),
                    User.phone.ilike(term),
                    func.cast(Submission.data_json, Text).ilike(term),
                )
            )
        total = query.count()
        # Sorting by a fixed column (date/enumerator/status/serial_no) is handled
        # client-side on the loaded page; sort_by is only used here for a
        # question's own answer, which isn't present in the slim payload at all,
        # so the frontend can't sort it locally — it has to ask the server.
        if sort_by and sort_by not in ("server_received_at", "serial_no", "enumerator_name", "status"):
            order_col = Submission.data_json[sort_by].astext
            query = query.order_by(order_col.desc() if sort_dir == "desc" else order_col.asc())
        else:
            query = query.order_by(Submission.server_received_at.desc())
        rows = query.offset((page - 1) * page_size).limit(page_size).all()

        # Build form title + schema lookup for this page's form_ids (schema needed
        # to decrypt is_identifier fields before returning data_json).
        from app.models.form import Form as FormModel
        fids = list({s.form_id for s, _ in rows})
        form_title_map = {}
        form_schema_map = {}
        if fids:
            for f in db.query(FormModel.id, FormModel.title, FormModel.json_schema).filter(FormModel.id.in_(fids)).all():
                form_title_map[f.id] = f.title
                form_schema_map[f.id] = f.json_schema

        # Respondent name per row — the Form Builder identifier field(s) if
        # set, else a label/name guess — shown as the "Name" column in the
        # submissions table. Decrypting only touches the identifier fields
        # (not the whole row), so this is cheap even in slim mode.
        def _row_respondent(s: Submission) -> Optional[str]:
            schema = form_schema_map.get(s.form_id) or {}
            fields = _respondent_fields(schema, _identifier_fields(schema))
            if not fields:
                return None
            dj = decrypt_identifiers(s.data_json or {}, schema)
            return _respondent_label(dj, fields)

        return {
            "items": [
                {
                    "id": str(s.id),
                    "form_id": str(s.form_id),
                    "form_title": form_title_map.get(s.form_id, ""),
                    "form_version": s.form_version,
                    "enumerator_id": str(s.enumerator_id) if s.enumerator_id else None,
                    "enumerator_name": name or "Unknown",
                    "respondent": _row_respondent(s),
                    **({"answer_value": (s.data_json or {}).get(answer_field)} if answer_field else {}),
                    "status": s.status,
                    "serial_no": s.serial_no,
                    "duplicate_suspect": bool((s.data_json or {}).get("_duplicate_suspect") == "true" or (s.data_json or {}).get("_duplicate_suspect") is True),
                    "is_duplicate": bool(s.is_duplicate),
                    "duplicate_of": str(s.duplicate_of) if s.duplicate_of else None,
                    **({"data_json": decrypt_identifiers(s.data_json, form_schema_map.get(s.form_id))} if not slim else {}),
                    "has_violations": bool(s.has_violations),
                    "backcheck_required": bool(s.backcheck_required),
                    "consent_given": s.consent_given,
                    "is_minor": bool(s.is_minor),
                    "guardian_consent_given": s.guardian_consent_given,
                    "local_created_at": s.local_created_at.isoformat() if s.local_created_at else None,
                    "server_received_at": s.server_received_at.isoformat() if s.server_received_at else None,
                }
                for s, name in rows
            ],
            "total": total,
            "page": page,
            "page_size": page_size,
        }
    except HTTPException:
        raise
    except Exception as e:
        logger.exception("Error listing submissions")
        raise HTTPException(status_code=500, detail=f"Failed to list submissions: {type(e).__name__}: {str(e)}")


# ── Submissions summary — accurate stats, no row fetching ────────────────────

@router.get("/summary")
def get_submissions_summary(
    form_id: Optional[str] = None,
    program_id: Optional[str] = None,
    status: Optional[str] = None,
    date_from: Optional[str] = None,
    date_to: Optional[str] = None,
    user=Depends(require_supervisor),
    db: Session = Depends(get_db),
):
    from sqlalchemy import func, case, cast, Boolean
    from sqlalchemy.dialects.postgresql import JSONB

    base = db.query(Submission).filter(
        Submission.tenant_id == user["tenant_id"],
        Submission.is_duplicate == False,  # noqa: E712 — confirmed duplicates never count toward stats
    )
    if form_id:
        base = base.filter(Submission.form_id == form_id)
    if program_id:
        import uuid as _uuid
        base = base.filter(Submission.program_id == _uuid.UUID(program_id))
    if status:
        base = base.filter(Submission.status == status)
    if date_from:
        base = base.filter(Submission.server_received_at >= datetime.fromisoformat(date_from))
    if date_to:
        end = datetime.fromisoformat(date_to).replace(hour=23, minute=59, second=59)
        base = base.filter(Submission.server_received_at <= end)

    # Single aggregation query — no rows fetched
    agg = base.with_entities(
        func.count().label("total"),
        func.sum(case((Submission.status == "approved",  1), else_=0)).label("approved"),
        func.sum(case((Submission.status == "flagged",   1), else_=0)).label("flagged"),
        func.sum(case((Submission.status == "synced",    1), else_=0)).label("synced"),
        func.sum(case((Submission.has_violations == True, 1), else_=0)).label("violations"),
        func.sum(case((Submission.backcheck_required == True, 1), else_=0)).label("backcheck_required"),
    ).one()

    # Duplicate suspects — count via JSONB operator (uses index if present)
    dup_count = base.filter(
        Submission.data_json["_duplicate_suspect"].astext == "true"
    ).count()

    # By-status breakdown
    status_rows = base.with_entities(
        Submission.status, func.count().label("cnt")
    ).group_by(Submission.status).all()
    by_status = {r.status: r.cnt for r in status_rows}

    # By-form breakdown (join for title)
    form_rows = base.with_entities(
        Submission.form_id, Form.title, func.count().label("cnt")
    ).outerjoin(Form, Submission.form_id == Form.id).group_by(
        Submission.form_id, Form.title
    ).all()
    by_form = [{"form_id": str(r.form_id), "form_title": r.title or "", "count": r.cnt}
               for r in form_rows]

    # By-enumerator breakdown
    enum_rows = base.with_entities(
        Submission.enumerator_id, User.name, func.count().label("cnt")
    ).outerjoin(User, Submission.enumerator_id == User.id).group_by(
        Submission.enumerator_id, User.name
    ).order_by(func.count().desc()).all()
    by_enumerator = [{"enumerator_id": str(r.enumerator_id) if r.enumerator_id else None,
                      "name": r.name or "Unknown", "count": r.cnt}
                     for r in enum_rows]

    # By-date (daily counts, last 60 days)
    date_rows = base.with_entities(
        func.date_trunc("day", Submission.server_received_at).label("day"),
        func.count().label("cnt")
    ).group_by("day").order_by("day").all()
    by_date = [{"date": r.day.strftime("%Y-%m-%d"), "count": r.cnt}
               for r in date_rows if r.day]

    return {
        "total": agg.total or 0,
        "approved": agg.approved or 0,
        "flagged": agg.flagged or 0,
        "synced": agg.synced or 0,
        "violations": agg.violations or 0,
        "backcheck_required": agg.backcheck_required or 0,
        "duplicate_suspects": dup_count,
        "by_status": by_status,
        "by_form": by_form,
        "by_enumerator": by_enumerator,
        "by_date": by_date,
    }


# ── Column summary — unique values + counts for one column ("Custom Tables") ─

_COLUMN_SUMMARY_META_FIELDS = {"status", "enumerator_name", "form_title"}
_COLUMN_SUMMARY_MAX_CATEGORIES = 50


@router.get("/column-summary")
def get_column_summary(
    field: str,
    form_id: Optional[str] = None,
    status: Optional[str] = None,
    enumerator_id: Optional[str] = None,
    date_from: Optional[str] = None,
    date_to: Optional[str] = None,
    q: Optional[str] = None,
    user=Depends(require_supervisor),
    db: Session = Depends(get_db),
):
    """Unique-value frequency table for one column (a meta column, or a
    data_json answer field on `form_id`) — backs the Custom Tables tab's
    quick overview. Always computed fresh from the current filters, never
    cached, so counts stay realtime with the data."""
    from sqlalchemy import func, or_, Text

    base = db.query(Submission).outerjoin(User, Submission.enumerator_id == User.id).filter(
        Submission.tenant_id == user["tenant_id"],
        Submission.is_duplicate == False,  # noqa: E712
        Submission.is_minor == False,  # noqa: E712
    )
    if form_id:
        base = base.filter(Submission.form_id == form_id)
    if status:
        base = base.filter(Submission.status == status)
    if enumerator_id:
        base = base.filter(Submission.enumerator_id == enumerator_id)
    if date_from:
        base = base.filter(Submission.server_received_at >= datetime.fromisoformat(date_from))
    if date_to:
        end = datetime.fromisoformat(date_to).replace(hour=23, minute=59, second=59)
        base = base.filter(Submission.server_received_at <= end)
    if q:
        term = f"%{q}%"
        base = base.filter(or_(User.name.ilike(term), func.cast(Submission.data_json, Text).ilike(term)))

    total = base.count()

    label = field
    option_labels: dict = {}
    is_encrypted_field = False
    if field not in _COLUMN_SUMMARY_META_FIELDS and form_id:
        form = db.query(Form).filter(Form.id == form_id, Form.tenant_id == user["tenant_id"]).first()
        if form:
            from app.api.routes.export import _build_label_maps
            name_to_label, name_to_options = _build_label_maps(form.json_schema or {})
            label = name_to_label.get(field, field)
            option_labels = name_to_options.get(field, {})
            is_encrypted_field = field in _identifier_fields(form.json_schema or {})

    def _decode(raw: str) -> str:
        if not raw:
            return raw
        if option_labels:
            return ", ".join(option_labels.get(p.strip(), p.strip()) for p in raw.split(", "))
        return raw

    if field == "status":
        rows = base.with_entities(Submission.status, func.count().label("cnt")).group_by(Submission.status).all()
        counts = [(r[0] or "(blank)", r[1]) for r in rows]
    elif field == "enumerator_name":
        rows = base.with_entities(User.name, func.count().label("cnt")).group_by(User.name).all()
        counts = [(r[0] or "Unknown", r[1]) for r in rows]
    elif field == "form_title":
        rows = base.with_entities(Form.title, func.count().label("cnt")).outerjoin(
            Form, Submission.form_id == Form.id
        ).group_by(Form.title).all()
        counts = [(r[0] or "(untitled)", r[1]) for r in rows]
    elif is_encrypted_field:
        # Encrypted per-row (non-deterministic ciphertext) — can't group in SQL.
        # Decrypt in Python; identifier fields are small in number so this is bounded.
        from collections import Counter
        form = db.query(Form).filter(Form.id == form_id).first()
        schema = form.json_schema if form else {}
        tally: Counter = Counter()
        for (dj,) in base.with_entities(Submission.data_json).all():
            dj = decrypt_identifiers(dj or {}, schema)
            v = dj.get(field)
            tally[str(v).strip() if v not in (None, "") else "(blank)"] += 1
        counts = list(tally.items())
    else:
        rows = base.with_entities(
            Submission.data_json[field].astext.label("v"), func.count().label("cnt")
        ).group_by("v").all()
        counts = [(_decode(r.v) if r.v not in (None, "") else "(blank)", r.cnt) for r in rows]

    # Merge decoded duplicates (e.g. two raw codes that decode to the same label).
    merged: dict = {}
    for val, cnt in counts:
        merged[val] = merged.get(val, 0) + cnt
    ranked = sorted(merged.items(), key=lambda kv: kv[1], reverse=True)

    top = ranked[:_COLUMN_SUMMARY_MAX_CATEGORIES]
    other_count = sum(c for _, c in ranked[_COLUMN_SUMMARY_MAX_CATEGORIES:])

    return {
        "field": field,
        "label": label,
        "total_rows": total,
        "categories": [{"value": v, "count": c} for v, c in top],
        "other_count": other_count,
        "distinct_count": len(ranked),
    }


# ── Map points — GPS locations of all submissions ────────────────────────────

@router.get("/map-points")
def get_map_points(
    form_id: Optional[str] = None,
    user=Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """Return GPS coordinates of all submissions for map visualisation (supervisor+)."""
    role = user.get("role", "")
    if role not in ("org_admin", "supervisor", "master_admin"):
        raise HTTPException(status_code=403, detail="Insufficient permissions")
    from app.api.routes.billing import check_feature
    check_feature(user["tenant_id"], "map_view", db)
    try:
        q = (
            db.query(Submission, User.name, Form.title)
            .outerjoin(User, Submission.enumerator_id == User.id)
            .outerjoin(Form, Submission.form_id == Form.id)
            .filter(
                Submission.tenant_id == user["tenant_id"],
                Submission.gps_submit.isnot(None),
            )
        )
        if form_id:
            q = q.filter(Submission.form_id == form_id)
        rows = q.order_by(Submission.server_received_at.desc()).limit(3000).all()
        points = []
        for s, ename, ftitle in rows:
            gps = s.gps_submit or {}
            lat, lng = gps.get("lat"), gps.get("lng")
            if lat is None or lng is None:
                continue
            points.append({
                "id": str(s.id),
                "lat": lat,
                "lng": lng,
                "status": s.status,
                "enumerator_name": ename or "Unknown",
                "form_title": ftitle or "Unknown",
                "collected_at": s.local_created_at.isoformat() if s.local_created_at else None,
            })
        return points
    except HTTPException:
        raise
    except Exception as e:
        logger.exception("Error fetching map points")
        raise HTTPException(status_code=500, detail=str(e))


# ── Map summary — GPS stats without fetching rows ────────────────────────────

@router.get("/map-summary")
def get_map_summary(
    form_id: Optional[str] = None,
    program_id: Optional[str] = None,
    date_from: Optional[str] = None,
    date_to: Optional[str] = None,
    user=Depends(require_supervisor),
    db: Session = Depends(get_db),
):
    from app.api.routes.billing import check_feature
    check_feature(user["tenant_id"], "map_view", db)
    from sqlalchemy import func, case
    try:
        base = db.query(Submission).filter(Submission.tenant_id == user["tenant_id"])
        if form_id:
            base = base.filter(Submission.form_id == form_id)
        if program_id:
            import uuid as _uuid2
            base = base.filter(Submission.program_id == _uuid2.UUID(program_id))
        if date_from:
            base = base.filter(Submission.server_received_at >= datetime.fromisoformat(date_from))
        if date_to:
            end = datetime.fromisoformat(date_to).replace(hour=23, minute=59, second=59)
            base = base.filter(Submission.server_received_at <= end)

        total = base.count()
        total_with_gps = base.filter(Submission.gps_submit.isnot(None)).count()

        # GPS bounds — aggregate from filtered base (no row fetch)
        from sqlalchemy import text as _text
        bounds_agg = (
            base.filter(Submission.gps_submit.isnot(None))
            .with_entities(
                func.min(Submission.server_received_at).label("first_date"),
                func.max(Submission.server_received_at).label("last_date"),
            )
            .one()
        )
        # lat/lng bounds via raw cast (SQLAlchemy JSONB cast to float in aggregate)
        bounds_row = db.execute(
            _text("""
                SELECT
                  MIN((gps_submit->>'lat')::float) AS lat_min,
                  MAX((gps_submit->>'lat')::float) AS lat_max,
                  MIN((gps_submit->>'lng')::float) AS lng_min,
                  MAX((gps_submit->>'lng')::float) AS lng_max
                FROM submissions
                WHERE tenant_id = :tid AND gps_submit IS NOT NULL
            """), {"tid": str(user["tenant_id"])}
        ).fetchone()

        # By-form breakdown (GPS only)
        form_rows = (
            base.filter(Submission.gps_submit.isnot(None))
            .with_entities(Submission.form_id, Form.title, func.count().label("cnt"))
            .outerjoin(Form, Submission.form_id == Form.id)
            .group_by(Submission.form_id, Form.title)
            .all()
        )
        forms = [{"form_id": str(r.form_id), "title": r.title or "", "gps_count": r.cnt}
                 for r in form_rows]

        # By-enumerator breakdown (GPS only)
        # Join before with_entities: with_entities(User.name, ...) alone drops all
        # reference to Submission from the query, so a later .outerjoin(User, ...)
        # has no recognized entity to join from ("Don't know how to join to User").
        # The sibling form_rows query above avoids this by keeping Submission.form_id
        # in its with_entities; here we just join first instead.
        enum_rows = (
            base.filter(Submission.gps_submit.isnot(None))
            .outerjoin(User, Submission.enumerator_id == User.id)
            .with_entities(User.name, func.count().label("cnt"))
            .group_by(User.name)
            .order_by(func.count().desc())
            .all()
        )
        enumerators = [{"name": r.name or "Unknown", "gps_count": r.cnt} for r in enum_rows]

        bounds = None
        if bounds_row and bounds_row.lat_min is not None:
            bounds = {
                "lat_min": bounds_row.lat_min,
                "lat_max": bounds_row.lat_max,
                "lng_min": bounds_row.lng_min,
                "lng_max": bounds_row.lng_max,
            }

        return {
            "total_submissions": total,
            "total_with_gps": total_with_gps,
            "forms": forms,
            "enumerators": enumerators,
            "date_range": {
                "first": bounds_agg.first_date.strftime("%Y-%m-%d") if bounds_agg.first_date else None,
                "last": bounds_agg.last_date.strftime("%Y-%m-%d") if bounds_agg.last_date else None,
            },
            "bounds": bounds,
        }
    except HTTPException:
        raise
    except Exception as e:
        logger.exception("Error fetching map summary")
        raise HTTPException(status_code=500, detail=f"Map summary failed: {str(e)}")


# ── Enumerator performance stats ─────────────────────────────────────────────

@router.get("/enumerator-stats")
def get_enumerator_stats(
    form_id: Optional[str] = None,
    user=Depends(require_supervisor),
    db: Session = Depends(get_db),
):
    """Per-enumerator submission counts broken down by status."""
    from sqlalchemy import func
    try:
        q = (
            db.query(
                Submission.enumerator_id,
                User.name,
                User.phone,
                Submission.status,
                func.count(Submission.id).label("cnt"),
                func.max(Submission.server_received_at).label("last_at"),
            )
            .outerjoin(User, Submission.enumerator_id == User.id)
            .filter(Submission.tenant_id == user["tenant_id"])
        )
        if form_id:
            q = q.filter(Submission.form_id == form_id)
        q = q.group_by(Submission.enumerator_id, User.name, User.phone, Submission.status)
        rows = q.all()

        stats: dict = {}
        for row in rows:
            eid = str(row.enumerator_id) if row.enumerator_id else "unknown"
            if eid not in stats:
                stats[eid] = {
                    "enumerator_id": eid,
                    "name": row.name or row.phone or "Unknown",
                    "total": 0,
                    "synced": 0, "approved": 0, "flagged": 0, "rejected": 0,
                    "last_submission": None,
                }
            stats[eid]["total"] += row.cnt
            stats[eid][row.status] = stats[eid].get(row.status, 0) + row.cnt
            last = row.last_at.isoformat() if row.last_at else None
            if last and (stats[eid]["last_submission"] is None or last > stats[eid]["last_submission"]):
                stats[eid]["last_submission"] = last

        return sorted(stats.values(), key=lambda x: -x["total"])
    except HTTPException:
        raise
    except Exception as e:
        logger.exception("Error fetching enumerator stats")
        raise HTTPException(status_code=500, detail=str(e))


@router.get("/enumerator-scorecard")
def get_enumerator_scorecard(
    form_id: Optional[str] = None,
    date_from: Optional[str] = None,
    date_to: Optional[str] = None,
    user=Depends(require_supervisor),
    db: Session = Depends(get_db),
):
    """Per-enumerator performance scorecard: submissions/day, accuracy rate, backcheck pass rate."""
    from sqlalchemy import func, case
    try:
        q = (
            db.query(
                Submission.enumerator_id,
                User.name,
                User.phone,
                func.count(Submission.id).label("total"),
                func.sum(case((Submission.status == "approved", 1), else_=0)).label("approved"),
                func.sum(case((Submission.status == "flagged", 1), else_=0)).label("flagged"),
                func.sum(case((Submission.status == "rejected", 1), else_=0)).label("rejected"),
                func.sum(case((Submission.has_violations == True, 1), else_=0)).label("violations"),
                func.sum(case((Submission.backcheck_required == True, 1), else_=0)).label("bc_required"),
                func.sum(case((Submission.backcheck_completed == True, 1), else_=0)).label("bc_completed"),
                func.min(Submission.server_received_at).label("first_at"),
                func.max(Submission.server_received_at).label("last_at"),
            )
            .outerjoin(User, Submission.enumerator_id == User.id)
            .filter(Submission.tenant_id == user["tenant_id"])
        )
        if form_id:
            q = q.filter(Submission.form_id == form_id)
        if date_from:
            q = q.filter(Submission.server_received_at >= date_from)
        if date_to:
            q = q.filter(Submission.server_received_at <= date_to)
        q = q.group_by(Submission.enumerator_id, User.name, User.phone)
        rows = q.all()

        result = []
        for r in rows:
            total = r.total or 0
            approved = int(r.approved or 0)
            flagged = int(r.flagged or 0)
            rejected = int(r.rejected or 0)
            reviewed = approved + flagged + rejected
            accuracy_rate = round(approved / reviewed * 100, 1) if reviewed > 0 else None

            bc_required = int(r.bc_required or 0)
            bc_completed = int(r.bc_completed or 0)
            backcheck_pass_rate = round(bc_completed / bc_required * 100, 1) if bc_required > 0 else None

            if r.first_at and r.last_at:
                days = max(1, (r.last_at - r.first_at).days + 1)
            else:
                days = 1
            submissions_per_day = round(total / days, 1)

            result.append({
                "enumerator_id": str(r.enumerator_id) if r.enumerator_id else "unknown",
                "name": r.name or r.phone or "Unknown",
                "total": total,
                "approved": approved,
                "flagged": flagged,
                "rejected": rejected,
                "violations": int(r.violations or 0),
                "backcheck_required": bc_required,
                "backcheck_completed": bc_completed,
                "accuracy_rate": accuracy_rate,
                "backcheck_pass_rate": backcheck_pass_rate,
                "submissions_per_day": submissions_per_day,
                "first_submission": r.first_at.isoformat() if r.first_at else None,
                "last_submission": r.last_at.isoformat() if r.last_at else None,
            })

        return sorted(result, key=lambda x: -x["total"])
    except HTTPException:
        raise
    except Exception as e:
        logger.exception("Error fetching enumerator scorecard")
        raise HTTPException(status_code=500, detail=str(e))


# ── Potential duplicates ──────────────────────────────────────────────────────

def _canonical_value(v):
    """Recursively normalize a JSON value into something hashable/comparable.
    dict-valued answers (e.g. a `gps`-type question storing {lat,lng,accuracy})
    and list-valued answers (multi-select) aren't hashable as-is."""
    if isinstance(v, dict):
        return tuple(sorted((str(k), _canonical_value(vv)) for k, vv in v.items()))
    if isinstance(v, list):
        return tuple(sorted(str(_canonical_value(x)) for x in v))
    return v


_PENDING_MEDIA_RE = re.compile(r"^__\w+_pending__$")


def _is_pending_media(v) -> bool:
    return isinstance(v, str) and bool(_PENDING_MEDIA_RE.match(v))


def _is_media_value(v) -> bool:
    """Uploaded-file answers (audio/photo/signature/file). Every upload of the
    same interview gets a fresh media:// id (or is still __audio_pending__),
    so these can't be compared to decide 'same interview'."""
    if isinstance(v, list):
        return bool(v) and all(_is_media_value(x) for x in v)
    return isinstance(v, str) and (v.startswith("media://") or _is_pending_media(v))


def _question_answers(data_json: dict) -> dict:
    """Question answers only: drops `_`-prefixed bookkeeping keys
    (_duplicate_suspect, _gps_*, _duration_sec, etc.) and uploaded-file ids."""
    return {
        k: _canonical_value(v) for k, v in (data_json or {}).items()
        if not k.startswith("_") and not _is_media_value(v)
    }


def _content_fingerprint(data_json: dict) -> tuple:
    """Canonical, order-independent key for 'are these answers identical'."""
    return tuple(sorted(_question_answers(data_json).items(), key=lambda kv: kv[0]))


def _completeness(data_json: dict) -> int:
    """Count of answered (non-null, non-empty) question fields."""
    d = data_json or {}
    return sum(
        1 for k, v in d.items()
        if not k.startswith("_") and v is not None and v != "" and v != []
    )


def _recommend_keep(subs: list[Submission]) -> str:
    """Deterministic 'which one is probably correct' heuristic: a submission
    with QC violations, or whose audio/photo never finished uploading
    (__audio_pending__), or that hasn't passed a backcheck loses to a clean/
    backchecked one regardless of completeness; ties broken by most answered
    fields, then longer interview duration, then submitted first. No AI call
    — instant and explainable."""
    def sort_key(s: Submission):
        violated = 1 if s.has_violations else 0
        pending_media = sum(
            1 for k, v in (s.data_json or {}).items()
            if not k.startswith("_") and (
                _is_pending_media(v) or (isinstance(v, list) and any(_is_pending_media(x) for x in v))
            )
        )
        not_backchecked = 0 if s.backcheck_completed else 1
        completeness = _completeness(s.data_json)
        duration = (s.data_json or {}).get("_duration_sec") or 0
        try:
            duration = float(duration)
        except (TypeError, ValueError):
            duration = 0.0
        received = s.server_received_at or datetime.min.replace(tzinfo=timezone.utc)
        return (violated, pending_media, not_backchecked, -completeness, -duration, received)
    return str(sorted(subs, key=sort_key)[0].id)


def _identifier_fields(form_schema: dict) -> list[str]:
    """Field names marked is_identifier=True in the form schema (Form Builder)
    — together they form a composite 'respondent identifier' key."""
    from app.api.routes.export import _field_key, _iter_schema_fields
    names = []
    for f in _iter_schema_fields(form_schema):
        if f.get("is_identifier"):
            name = _field_key(f)
            if name:
                names.append(name)
    return names


def _identifier_fingerprint(data_json: dict, identifier_fields: list[str]):
    """Composite key from the identifier fields' answers, exact-match only
    (case/whitespace-normalized). None if any identifier field is unanswered
    — nothing to match on."""
    d = data_json or {}
    values = []
    for name in identifier_fields:
        v = d.get(name)
        if v is None or v == "":
            return None
        values.append(str(v).strip().lower())
    return tuple(values)


def _pool_enumerator_day(members: list[Submission], user_map: dict) -> tuple[str, str, Optional[str]]:
    """Describe a group's enumerator/day for display. Exact-content and
    identifier-match groups can legitimately span multiple enumerators/days
    (that's the point — they're not scoped to a single day/enumerator pool),
    so fall back to a count when the group isn't uniform."""
    enum_ids = {s.enumerator_id for s in members}
    single_enum_id = next(iter(enum_ids)) if len(enum_ids) == 1 else None
    enum_name = user_map.get(str(single_enum_id), "Unknown") if len(enum_ids) == 1 else f"{len(enum_ids)} enumerators"
    days = {s.local_created_at.date().isoformat() if s.local_created_at else "unknown" for s in members}
    day_desc = next(iter(days)) if len(days) == 1 else f"{len(days)} days"
    return enum_name, day_desc, (str(single_enum_id) if single_enum_id else None)


# Two records by one enumerator started on the device this close together are
# one interview saved/synced twice — nobody starts two real interviews seconds apart.
SAME_INTERVIEW_WINDOW_SEC = 10
# Share of answered questions that must match for "same respondent entered twice".
POSSIBLE_SIMILARITY = 0.95
POSSIBLE_MIN_ANSWERS = 10


def _cluster_same_interview(subs: list) -> list[list]:
    """Groups of records by the same enumerator whose interviews were STARTED on
    the device (local_created_at) within SAME_INTERVIEW_WINDOW_SEC of each other,
    chained so a triple-save stays one group. Server receive time is never used:
    an offline batch syncs together but was started minutes/hours apart."""
    by_enum: dict = {}
    for s in subs:
        if s.local_created_at:
            by_enum.setdefault(s.enumerator_id, []).append(s)
    out = []
    for members in by_enum.values():
        members.sort(key=lambda s: s.local_created_at)
        cluster = [members[0]]
        for s in members[1:]:
            if (s.local_created_at - cluster[-1].local_created_at).total_seconds() <= SAME_INTERVIEW_WINDOW_SEC:
                cluster.append(s)
            else:
                if len(cluster) >= 2:
                    out.append(cluster)
                cluster = [s]
        if len(cluster) >= 2:
            out.append(cluster)
    return out


def _cluster_similar(subs: list, answers_by_id: dict) -> list[list]:
    """Groups of records by the same enumerator where >= POSSIBLE_SIMILARITY of
    the answered questions match pairwise (union-find, so each group is one
    likely respondent — not a whole day's work)."""
    answers = {sid: {k: v for k, v in a.items() if v not in (None, "", ())} for sid, a in answers_by_id.items()}
    parent = {s.id: s.id for s in subs}

    def find(x):
        while parent[x] != x:
            parent[x] = parent[parent[x]]
            x = parent[x]
        return x

    by_enum: dict = {}
    for s in subs:
        by_enum.setdefault(s.enumerator_id, []).append(s)
    for members in by_enum.values():
        for i, a in enumerate(members):
            qa = answers[a.id]
            for b in members[i + 1:]:
                qb = answers[b.id]
                keys = qa.keys() | qb.keys()
                if len(keys) < POSSIBLE_MIN_ANSWERS:
                    continue
                if sum(1 for k in keys if qa.get(k) == qb.get(k)) / len(keys) >= POSSIBLE_SIMILARITY:
                    parent[find(a.id)] = find(b.id)
    clusters: dict = {}
    for s in subs:
        clusters.setdefault(find(s.id), []).append(s)
    return [c for c in clusters.values() if len(c) >= 2]


_RESPONDENT_KEY_RE = re.compile(r"respondent|beneficiary|household|hh_?id", re.I)


def _respondent_fields(form_schema: dict, identifier_fields: list[str]) -> list[str]:
    """Fields that say WHO was interviewed, for labelling duplicate groups:
    the Form Builder identifier fields if set, else any field whose name OR
    question label looks like a respondent/household id or name. The label
    check matters for Word/XLSForm imports, which give fields random names
    like "field_82p8p" but keep the real question text ("Name of the
    respondent") in the label — name-only matching misses those entirely."""
    if identifier_fields:
        return identifier_fields
    from app.api.routes.export import _field_key, _iter_schema_fields
    names = []
    for f in _iter_schema_fields(form_schema):
        if f.get("type") == "note":
            continue
        name = _field_key(f)
        label = f.get("label") or ""
        if name and (_RESPONDENT_KEY_RE.search(name) or _RESPONDENT_KEY_RE.search(label)):
            names.append(name)
    return names


def _respondent_label(data_json: dict, fields: list[str]) -> Optional[str]:
    values = [str((data_json or {}).get(f)).strip() for f in fields
              if (data_json or {}).get(f) not in (None, "", [])]
    return " · ".join(values) or None


def _sub_summary(s: Submission, respondent: Optional[str] = None) -> dict:
    return {
        "id": str(s.id),
        "serial_no": s.serial_no,
        "respondent": respondent,
        "local_created_at": s.local_created_at.isoformat() if s.local_created_at else None,
        "status": s.status,
        "completeness": _completeness(s.data_json),
        "duration_sec": (s.data_json or {}).get("_duration_sec"),
        "consent_notice_version": (s.data_json or {}).get("_consent_notice_version"),
        "consent_language": (s.data_json or {}).get("_consent_language"),
        "consent_given_at": (s.data_json or {}).get("_consent_given_at"),
        "consent_purposes": (s.data_json or {}).get("_consent_purposes"),
        "consent_oral": (s.data_json or {}).get("_consent_oral"),
        "server_received_at": s.server_received_at.isoformat() if s.server_received_at else None,
        "has_violations": bool(s.has_violations),
        "backcheck_completed": bool(s.backcheck_completed),
    }


@router.get("/potential-duplicates")
def list_potential_duplicates(
    form_id: Optional[str] = None,
    user=Depends(require_supervisor),
    db: Session = Depends(get_db),
):
    """Return groups of submissions that appear to be duplicates, split into:

    - tier="exact": every question answer is byte-for-byte identical, checked
      across the WHOLE form (not just a same-day/same-enumerator pool) — near-
      zero false positive rate, safe to auto-resolve with one click.
    - tier="identifier_match": the form has one or more questions marked as a
      duplicate identifier in Form Builder; this submission's identifier
      field(s) exactly match another's even though other answers differ —
      almost always the same respondent surveyed twice, possibly on a
      different day or by a different enumerator.
    - tier="same_interview": same enumerator + form, and the interview was
      STARTED on the device within SAME_INTERVIEW_WINDOW_SEC of the other —
      one interview saved/synced twice even if an answer differs. Uses the
      device start time (local_created_at), never the server receive time,
      so an offline batch that syncs all at once is not flagged.
    - tier="possible": same enumerator + form, and at least
      POSSIBLE_SIMILARITY of the answered questions are identical — likely the
      same respondent entered twice; needs a supervisor to compare.

    Every group is one interview/respondent (never "everything this
    enumerator did that day"), labelled by respondent + interview start time.

    Already-resolved (is_duplicate=True) and dismissed
    (duplicate_dismissed_at set) submissions are excluded, so a group
    shrinks/disappears as it gets cleaned up.
    """
    from sqlalchemy import func

    tenant_id = user["tenant_id"]
    # Dismissals are NOT applied here: a "not duplicates" dismissal can't make
    # byte-identical copies distinct, and the old enumerator+day grouping got
    # 1,498 rows dismissed at Niiti — hiding 311 real double-uploads. Dismissed
    # rows are only excluded from the judgement tiers (2-4) below.
    live_filter = (
        Submission.tenant_id == tenant_id,
        Submission.is_duplicate == False,  # noqa: E712
    )

    if form_id:
        form_ids = [form_id]
    else:
        rows = (
            db.query(Submission.form_id)
            .filter(*live_filter)
            .group_by(Submission.form_id)
            .having(func.count(Submission.id) > 1)
            .all()
        )
        form_ids = [str(r.form_id) for r in rows]

    user_map = {
        str(u.id): u.name or u.phone
        for u in db.query(User).filter(User.tenant_id == tenant_id).all()
    }
    forms_by_id = {
        str(f.id): f for f in db.query(Form).filter(Form.tenant_id == tenant_id, Form.id.in_(form_ids)).all()
    } if form_ids else {}

    groups = []
    for fid in form_ids:
        form = forms_by_id.get(fid)
        subs = db.query(Submission).filter(Submission.form_id == fid, *live_filter).all()
        if len(subs) < 2:
            continue

        identifier_fields = _identifier_fields(form.json_schema if form else {})
        base_fields = {"form_id": fid, "form_title": form.title if form else "Unknown"}
        used_ids: set = set()

        # Fingerprinting must compare plaintext — Fernet encryption is
        # non-deterministic, so two encrypted-but-identical identifier values
        # would never match as ciphertext. Decrypt into a local dict per
        # submission (never write back to s.data_json — that's the ORM-tracked
        # attribute and would risk persisting plaintext on the next flush).
        decrypted_by_id = {
            s.id: decrypt_identifiers(s.data_json, form.json_schema if form else None)
            for s in subs
        }

        respondent_fields = _respondent_fields(form.json_schema if form else {}, identifier_fields)
        respondent_by_id = {s.id: _respondent_label(decrypted_by_id[s.id], respondent_fields) for s in subs}

        def _group(tier: str, members: list, **extra) -> dict:
            members = sorted(members, key=lambda s: s.local_created_at or s.server_received_at or datetime.min.replace(tzinfo=timezone.utc))
            used_ids.update(s.id for s in members)
            enum_name, day_desc, enum_id = _pool_enumerator_day(members, user_map)
            started = [s.local_created_at for s in members if s.local_created_at]
            return {
                **base_fields, "tier": tier,
                "enumerator_id": enum_id, "enumerator_name": enum_name, "day": day_desc,
                "respondent": next((respondent_by_id[s.id] for s in members if respondent_by_id[s.id]), None),
                "interview_at": min(started).isoformat() if started else None,
                "count": len(members),
                "submission_ids": [str(s.id) for s in members],
                "recommended_keep_id": _recommend_keep(members),
                "submissions": [_sub_summary(s, respondent_by_id[s.id]) for s in members],
                **extra,
            }

        # Tier 1: exact content match (uploaded-file ids ignored), anywhere in the form.
        by_fingerprint: dict = {}
        for s in subs:
            by_fingerprint.setdefault(_content_fingerprint(decrypted_by_id[s.id]), []).append(s)
        for members in by_fingerprint.values():
            if len(members) >= 2:
                groups.append(_group("exact", members))

        # Tier 2: same interview — same enumerator, started on the device within
        # a few seconds of each other (chained, so a triple-save stays one group).
        remaining = [s for s in subs if s.id not in used_ids and s.duplicate_dismissed_at is None]
        for cluster in _cluster_same_interview(remaining):
            groups.append(_group("same_interview", cluster))

        # Tier 3: identifier-field composite match (only if configured).
        remaining = [s for s in subs if s.id not in used_ids and s.duplicate_dismissed_at is None]
        if identifier_fields:
            by_identifier: dict = {}
            for s in remaining:
                key = _identifier_fingerprint(decrypted_by_id[s.id], identifier_fields)
                if key is not None:
                    by_identifier.setdefault(key, []).append(s)
            for members in by_identifier.values():
                if len(members) >= 2:
                    groups.append(_group("identifier_match", members, matched_fields=identifier_fields))

        # Tier 4: near-identical answers, same enumerator. Union-find over
        # pairs so each group is one respondent, not a whole day's work.
        remaining = [s for s in subs if s.id not in used_ids and s.duplicate_dismissed_at is None]
        for cluster in _cluster_similar(remaining, {s.id: _question_answers(decrypted_by_id[s.id]) for s in remaining}):
            groups.append(_group("possible", cluster))

    # Newest duplicates first (by the group's most-recent submission), then by
    # size. A fresh 2-item group must surface ahead of an old 4-item one — the
    # opposite of size-first, which buried brand-new duplicates below the cap.
    def _group_recency(g: dict) -> str:
        times = [s["server_received_at"] for s in g["submissions"] if s.get("server_received_at")]
        return max(times) if times else ""  # ISO strings sort chronologically
    groups.sort(key=lambda g: (_group_recency(g), g["count"]), reverse=True)
    # ponytail: flat cap, not real pagination — 5000 covers current scale (~1.1k
    # hundred groups at 1.3k submissions); switch to cursor paging past ~10k subs.
    return groups[:5000]


class DuplicateResolveIn(BaseModel):
    keep_id: str
    duplicate_ids: list[str]


@router.post("/duplicates/resolve")
def resolve_duplicates(
    body: DuplicateResolveIn,
    user=Depends(require_supervisor),
    db: Session = Depends(get_db),
):
    """Confirm which submission is canonical; mark the rest as duplicate."""
    import uuid as _uuid
    try:
        keep_uuid = _uuid.UUID(body.keep_id)
        dup_uuids = [_uuid.UUID(i) for i in body.duplicate_ids]
    except ValueError:
        raise HTTPException(400, "Invalid submission id format")

    keep = db.query(Submission).filter(
        Submission.id == keep_uuid, Submission.tenant_id == user["tenant_id"]
    ).first()
    if not keep:
        raise HTTPException(404, "Kept submission not found")

    dups = db.query(Submission).filter(
        Submission.id.in_(dup_uuids), Submission.tenant_id == user["tenant_id"]
    ).all()
    if len(dups) != len(dup_uuids):
        raise HTTPException(404, "One or more duplicate submissions not found")

    keep.is_duplicate = False
    keep.duplicate_of = None
    for d in dups:
        d.is_duplicate = True
        d.duplicate_of = keep.id
    db.commit()
    return {"kept": str(keep.id), "marked_duplicate": [str(d.id) for d in dups]}


class DuplicateUnmarkIn(BaseModel):
    submission_ids: list[str]


@router.post("/duplicates/unmark")
def unmark_duplicates(
    body: DuplicateUnmarkIn,
    user=Depends(require_supervisor),
    db: Session = Depends(get_db),
):
    """Restore confirmed-duplicate submission(s) back to normal — undoes /resolve."""
    import uuid as _uuid
    try:
        ids = [_uuid.UUID(i) for i in body.submission_ids]
    except ValueError:
        raise HTTPException(400, "Invalid submission id format")

    subs = db.query(Submission).filter(
        Submission.id.in_(ids), Submission.tenant_id == user["tenant_id"]
    ).all()
    for s in subs:
        s.is_duplicate = False
        s.duplicate_of = None
    db.commit()
    return {"restored": [str(s.id) for s in subs]}


class DuplicateDismissIn(BaseModel):
    submission_ids: list[str]


@router.post("/duplicates/dismiss")
def dismiss_duplicates(
    body: DuplicateDismissIn,
    user=Depends(require_supervisor),
    db: Session = Depends(get_db),
):
    """Mark a reviewed group as NOT actually duplicates (false positive —
    e.g. different respondents coincidentally surveyed by the same enumerator
    on the same day). Permanently excludes these submissions from future
    duplicate grouping so the same coincidence doesn't keep resurfacing."""
    import uuid as _uuid
    try:
        ids = [_uuid.UUID(i) for i in body.submission_ids]
    except ValueError:
        raise HTTPException(400, "Invalid submission id format")

    subs = db.query(Submission).filter(
        Submission.id.in_(ids), Submission.tenant_id == user["tenant_id"]
    ).all()
    for s in subs:
        s.duplicate_dismissed_at = datetime.now(timezone.utc)
    db.commit()
    return {"dismissed": [str(s.id) for s in subs]}


# ── Create submission ─────────────────────────────────────────────────────────

@router.post("/", status_code=201)
@limiter.limit("60/minute")
def create_submission(request: Request, body: SubmissionCreate, background_tasks: BackgroundTasks, user=Depends(require_enumerator), db: Session = Depends(get_db)):
    if user.get("role") != "master_admin":
        from app.services.plan_enforcement import check_submission_limit
        from app.models.tenant import Tenant
        _tenant = db.query(Tenant).filter(Tenant.id == user["tenant_id"]).first()
        if _tenant:
            _sub_result = check_submission_limit(db, str(user["tenant_id"]), _tenant.plan_tier)
            if not _sub_result["allowed"]:
                raise HTTPException(status_code=402, detail=_sub_result["reason"])

    form = db.query(Form).filter(
        Form.id == body.form_id, Form.tenant_id == user["tenant_id"]
    ).first()
    if not form or form.status != "active":
        raise HTTPException(status_code=409, detail="This form is no longer accepting submissions")

    try:
        # A form's program link isn't in the request body — derive it server-side so
        # program-filtered queries (export, analyzer, dashboards) see this submission.
        from app.models.program import ProgramQuestionnaire
        pq = db.query(ProgramQuestionnaire).filter(
            ProgramQuestionnaire.form_id == body.form_id,
            ProgramQuestionnaire.tenant_id == user["tenant_id"],
        ).first()

        from app.services.child_protection import compute_child_protection_status
        child_status = compute_child_protection_status(form.json_schema, body.data_json)
        stored_data = encrypt_identifiers(mask_aadhaar_in_data(body.data_json), form.json_schema)

        sub = Submission(
            tenant_id=user["tenant_id"],
            form_id=body.form_id,
            form_version=body.form_version,
            enumerator_id=user.get("sub"),
            data_json=stored_data,
            gps_open=body.gps_open,
            gps_submit=body.gps_submit,
            local_created_at=datetime.fromisoformat(body.local_created_at) if body.local_created_at else None,
            program_id=pq.program_id if pq else None,
            questionnaire_id=pq.id if pq else None,
            participant_type_id=pq.participant_type_id if pq else None,
            is_minor=child_status["is_minor"],
            guardian_consent_given=child_status["guardian_consent_given"],
        )
        db.add(sub)
        db.commit()
        db.refresh(sub)
        webhook_payload = {
            "submission_id": str(sub.id),
            "form_id": str(sub.form_id),
            "enumerator_id": str(sub.enumerator_id),
            "data_json": decrypt_identifiers(sub.data_json, form.json_schema),
            "status": sub.status,
        }
        background_tasks.add_task(_fire_webhook_bg, str(user["tenant_id"]), "submission.created", webhook_payload, str(sub.id))
        return {"id": str(sub.id), "status": sub.status}
    except HTTPException:
        raise
    except Exception as e:
        db.rollback()
        logger.exception("Error creating submission")
        raise HTTPException(status_code=500, detail=f"Failed to create submission: {type(e).__name__}: {str(e)}")


# ── Bulk status update ────────────────────────────────────────────────────────

@router.post("/bulk")
def bulk_update_submissions(
    body: BulkUpdateBody,
    user=Depends(require_supervisor),
    db: Session = Depends(get_db),
):
    """Bulk approve / reject / flag a set of submissions by ID."""
    if body.status not in VALID_STATUSES:
        raise HTTPException(status_code=422, detail=f"Invalid status. Must be one of: {', '.join(sorted(VALID_STATUSES))}")
    if not body.ids:
        raise HTTPException(status_code=422, detail="ids list must not be empty")
    if len(body.ids) > 200:
        raise HTTPException(status_code=422, detail="Maximum 200 IDs per bulk operation")

    subs = db.query(Submission).filter(
        Submission.id.in_(body.ids),
        Submission.tenant_id == user["tenant_id"],
    ).all()

    reviewer = user.get("name") or user.get("sub", "reviewer")
    updated = 0
    history_entries = []

    for sub in subs:
        old_status = sub.status
        if old_status == body.status:
            continue
        sub.status = body.status
        if body.status == "approved":
            sub.flag_note = f"Approved by {reviewer}"
        elif body.status == "rejected":
            reason = body.flag_note or "No reason provided"
            sub.flag_note = f"Rejected by {reviewer}: {reason}"
        elif body.flag_note is not None:
            sub.flag_note = body.flag_note

        history_entries.append(SubmissionHistory(
            submission_id=sub.id,
            changed_by=user.get("sub"),
            action=body.status,
            old_data={"status": old_status},
            new_data={"status": sub.status, "flag_note": sub.flag_note},
            note=f"Bulk action by {reviewer}",
        ))
        updated += 1

    db.add_all(history_entries)
    db.commit()

    skipped = len(body.ids) - len(subs)
    logger.info("Bulk %s: updated=%d skipped=%d by %s", body.status, updated, skipped, reviewer)
    return {"updated": updated, "skipped": skipped}


# ── Named sub-routes — must be before /{submission_id} to avoid being captured ─

class DraftUpsert(BaseModel):
    local_id: str                       # client draft UUID (upsert key)
    form_id: str
    form_version: Optional[int] = None
    data_json: dict
    gps_open: Optional[Any] = None
    gps_submit: Optional[Any] = None
    local_created_at: Optional[str] = None


@router.put("/draft")
def upsert_draft(body: DraftUpsert, user=Depends(require_enumerator), db: Session = Depends(get_db)):
    """Best-effort server backup of a half-filled form (Save & Exit). Upsert by
    (enumerator, local_id). Never counts toward quota/dashboards — lives in its
    own table. Returns quietly so the client can fire-and-forget."""
    lca = None
    if body.local_created_at:
        try:
            lca = datetime.fromisoformat(body.local_created_at)
        except ValueError:
            pass
    # include_deleted so a re-saved draft reuses (and un-bins) any soft-deleted
    # row for the same (enumerator, local_id) instead of colliding on the unique key.
    stored_data = encrypt_identifiers_for_form_id(
        db, user["tenant_id"], body.form_id, mask_aadhaar_in_data(body.data_json)
    )
    draft = db.query(SubmissionDraft).execution_options(include_deleted=True).filter(
        SubmissionDraft.enumerator_id == user["sub"],
        SubmissionDraft.local_id == body.local_id,
    ).first()
    if draft:
        draft.data_json = stored_data
        draft.form_version = body.form_version
        draft.gps_open = body.gps_open
        draft.gps_submit = body.gps_submit
        draft.deleted_at = None
    else:
        draft = SubmissionDraft(
            tenant_id=user["tenant_id"],
            enumerator_id=user["sub"],
            form_id=body.form_id,
            form_version=body.form_version,
            local_id=body.local_id,
            data_json=stored_data,
            gps_open=body.gps_open,
            gps_submit=body.gps_submit,
            local_created_at=lca,
        )
        db.add(draft)
    db.commit()
    return {"id": str(draft.id), "local_id": draft.local_id}


@router.get("/drafts")
def list_my_drafts(user=Depends(require_enumerator), db: Session = Depends(get_db)):
    """The caller's own server-backed drafts (for cross-device recovery)."""
    rows = db.query(SubmissionDraft).filter(
        SubmissionDraft.enumerator_id == user["sub"],
    ).order_by(SubmissionDraft.updated_at.desc()).limit(200).all()
    return [{
        "local_id": d.local_id,
        "form_id": str(d.form_id),
        "form_version": d.form_version,
        "data_json": d.data_json,
        "gps_open": d.gps_open,
        "gps_submit": d.gps_submit,
        "local_created_at": d.local_created_at.isoformat() if d.local_created_at else None,
        "updated_at": d.updated_at.isoformat() if d.updated_at else None,
    } for d in rows]


@router.delete("/draft/{local_id}", status_code=204)
def delete_draft(local_id: str, user=Depends(require_enumerator), db: Session = Depends(get_db)):
    """Soft-delete a server draft (deleted locally, or superseded)."""
    draft = db.query(SubmissionDraft).filter(
        SubmissionDraft.enumerator_id == user["sub"],
        SubmissionDraft.local_id == local_id,
    ).first()
    if draft:
        soft_delete(draft)
        db.commit()


@router.get("/my-backchecks")
def get_my_backchecks(user=Depends(require_enumerator), db: Session = Depends(get_db)):
    """Enumerator: list submissions assigned to me that need back-checking."""
    rows = db.query(Submission).filter(
        Submission.tenant_id == user["tenant_id"],
        Submission.enumerator_id == user["sub"],
        Submission.backcheck_required == True,
        Submission.backcheck_form_id != None,
        Submission.backcheck_completed != True,
    ).order_by(Submission.server_received_at.desc()).limit(50).all()

    result = []
    for s in rows:
        from app.models.form import Form as FormModel
        bc_form = db.query(FormModel).filter(FormModel.id == s.backcheck_form_id).first()
        # data_json belongs to the original submission's form (s.form_id), not the
        # backcheck form — that's the schema whose is_identifier flags apply here.
        orig_form = db.query(FormModel).filter(FormModel.id == s.form_id).first()
        result.append({
            "original_submission_id": str(s.id),
            "form_title": s.form_title if hasattr(s, "form_title") else None,
            "submitted_at": s.server_received_at.isoformat() if s.server_received_at else None,
            "backcheck_form_id": str(s.backcheck_form_id),
            "backcheck_form_title": bc_form.title if bc_form else "Back-check Form",
            "data_json": decrypt_identifiers(s.data_json, orig_form.json_schema if orig_form else None),
        })
    return result


@router.get("/map-data")
def get_map_data(
    form_id: Optional[str] = Query(None),
    enumerator_id: Optional[str] = Query(None),
    days: int = Query(30, ge=0, le=3650),
    user: dict = Depends(require_supervisor),
    db: Session = Depends(get_db),
):
    """GPS pins for the live field map. Returns last N days of submissions with GPS. days=0 means all time."""
    from app.api.routes.billing import check_feature
    check_feature(user["tenant_id"], "map_view", db)
    from datetime import datetime, timezone, timedelta
    from app.models.form import Form
    from app.models.user import User as UserModel
    from app.models.roster import RespondentRoster

    q = db.query(Submission, RespondentRoster.name.label("roster_name")).outerjoin(
        RespondentRoster, Submission.roster_id == RespondentRoster.id
    ).filter(
        Submission.tenant_id == user["tenant_id"],
        Submission.gps_submit.isnot(None),
    )
    if days > 0:
        cutoff = datetime.now(timezone.utc) - timedelta(days=days)
        q = q.filter(Submission.server_received_at >= cutoff)
    if form_id:
        q = q.filter(Submission.form_id == form_id)
    if enumerator_id:
        q = q.filter(Submission.enumerator_id == enumerator_id)

    rows = q.order_by(Submission.server_received_at.desc()).limit(2000).all()

    enum_map = {str(u.id): u.name for u in db.query(UserModel).filter(UserModel.tenant_id == user["tenant_id"]).all()}
    all_forms = db.query(Form).filter(Form.tenant_id == user["tenant_id"]).all()
    form_map = {str(f.id): f.title for f in all_forms}
    form_schema_map = {str(f.id): f.json_schema for f in all_forms}

    _BENEFICIARY_KEYS = ("beneficiary_name", "name", "respondent_name", "farmer_name",
                         "household_head", "participant_name", "applicant_name")

    def _beneficiary_name(s: Submission, roster_name: Optional[str]) -> Optional[str]:
        if roster_name:
            return roster_name
        schema = form_schema_map.get(str(s.form_id)) or {}
        dj = decrypt_identifiers(s.data_json or {}, schema)
        for k in _BENEFICIARY_KEYS:
            v = dj.get(k)
            if v and isinstance(v, str):
                return v
        # Fall back to the Form Builder identifier field, or a label/name guess
        # (handles Word/XLSForm imports whose field names are random slugs).
        fields = _respondent_fields(schema, _identifier_fields(schema))
        return _respondent_label(dj, fields)

    return [{
        "id": str(s.id),
        "lat": (s.gps_submit or {}).get("lat"),
        "lng": (s.gps_submit or {}).get("lng"),
        "accuracy": (s.gps_submit or {}).get("accuracy"),
        "status": s.status,
        "enumerator": enum_map.get(str(s.enumerator_id), "Unknown"),
        "form": form_map.get(str(s.form_id), "Unknown"),
        "form_id": str(s.form_id),
        "received": s.server_received_at.isoformat() if s.server_received_at else None,
        "beneficiary_name": _beneficiary_name(s, roster_name),
    } for s, roster_name in rows if (s.gps_submit or {}).get("lat")]


# ── Media gallery — every photo/audio file, labelled by respondent ───────────
# Registered before /{submission_id} so "media-gallery" isn't swallowed by
# that catch-all path param.

@router.get("/media-gallery")
def get_media_gallery(
    form_id: Optional[str] = None,
    file_type: Optional[str] = None,  # 'photo' | 'audio'
    days: int = Query(90, ge=0, le=3650),
    user=Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """All uploaded media (photos + audio) across submissions, each one
    labelled with the respondent's name (Form Builder identifier field, or a
    label/name guess) so staff can browse by who it belongs to rather than a
    bare file id."""
    role = user.get("role", "")
    if role not in ("org_admin", "supervisor", "enumerator", "master_admin"):
        raise HTTPException(status_code=403, detail="Insufficient permissions")
    from datetime import timedelta
    from app.models.media_file import MediaFile
    from app.models.roster import RespondentRoster

    q = db.query(MediaFile, Submission, RespondentRoster.name.label("roster_name")).join(
        Submission, MediaFile.submission_id == Submission.id
    ).outerjoin(
        RespondentRoster, Submission.roster_id == RespondentRoster.id
    ).filter(
        MediaFile.tenant_id == user["tenant_id"],
        Submission.is_minor == False,  # noqa: E712 — children's-data protection, same as list_submissions
    )
    if role == "enumerator":
        q = q.filter(Submission.enumerator_id == user["sub"])
    if days > 0:
        cutoff = datetime.now(timezone.utc) - timedelta(days=days)
        q = q.filter(MediaFile.uploaded_at >= cutoff)
    if form_id:
        q = q.filter(Submission.form_id == form_id)
    if file_type:
        q = q.filter(MediaFile.file_type == file_type)

    rows = q.order_by(MediaFile.uploaded_at.desc()).limit(1000).all()

    fids = list({s.form_id for _, s, _ in rows})
    form_map, schema_map = {}, {}
    if fids:
        for f in db.query(Form.id, Form.title, Form.json_schema).filter(Form.id.in_(fids)).all():
            form_map[f.id] = f.title
            schema_map[f.id] = f.json_schema

    out = []
    for m, s, roster_name in rows:
        schema = schema_map.get(s.form_id) or {}
        if roster_name:
            respondent = roster_name
        else:
            dj = decrypt_identifiers(s.data_json or {}, schema)
            fields = _respondent_fields(schema, _identifier_fields(schema))
            respondent = _respondent_label(dj, fields)
        out.append({
            "id": str(m.id),
            "submission_id": str(s.id),
            "field_name": m.field_name,
            "file_type": m.file_type,
            "mime_type": m.mime_type,
            "url": m.cloud_url,
            "size_bytes": m.file_size_bytes,
            "uploaded_at": m.uploaded_at.isoformat() if m.uploaded_at else None,
            "form_id": str(s.form_id),
            "form_title": form_map.get(s.form_id, "Unknown"),
            # Never blank: respondent label, else serial #, else a short id —
            # so every tile in the gallery has something to show.
            "respondent": respondent or (f"#{s.serial_no}" if s.serial_no else str(s.id)[:8]),
        })
    return out


# ── Get single submission ─────────────────────────────────────────────────────

@router.get("/{submission_id}")
def get_submission(submission_id: str, user=Depends(get_current_user), db: Session = Depends(get_db)):
    role = user.get("role", "")
    if role not in ("org_admin", "supervisor", "enumerator", "master_admin"):
        raise HTTPException(status_code=403, detail="Insufficient permissions")
    try:
        row = db.query(Submission, User.name).outerjoin(
            User, Submission.enumerator_id == User.id
        ).filter(
            Submission.id == submission_id, Submission.tenant_id == user["tenant_id"]
        ).first()
        if not row:
            raise HTTPException(status_code=404, detail="Submission not found")
        sub, enumerator_name = row
        if role == "enumerator" and str(sub.enumerator_id) != str(user["sub"]):
            raise HTTPException(status_code=403, detail="You can only view your own submissions")
        # Attach uploaded media (photos, audio, audio audits) with servable URLs
        from app.models.media_file import MediaFile
        media = [
            {
                "id": str(m.id),
                "field_name": m.field_name,
                "file_type": m.file_type,
                "mime_type": m.mime_type,
                "url": m.cloud_url,
                "size_bytes": m.file_size_bytes,
            }
            for m in db.query(MediaFile).filter(MediaFile.submission_id == sub.id).all()
        ]
        form = db.query(Form).filter(Form.id == sub.form_id).first()
        return {
            "id": str(sub.id),
            "form_id": str(sub.form_id),
            "enumerator_id": str(sub.enumerator_id) if sub.enumerator_id else None,
            "enumerator_name": enumerator_name or "Unknown",
            "form_version": sub.form_version,
            "serial_no": sub.serial_no,
            "data_json": decrypt_identifiers(sub.data_json, form.json_schema if form else None),
            "gps_open": sub.gps_open,
            "gps_submit": sub.gps_submit,
            "status": sub.status,
            "flag_note": sub.flag_note,
            "backcheck_required": bool(sub.backcheck_required),
            "backcheck_form_id": str(sub.backcheck_form_id) if sub.backcheck_form_id else None,
            "local_created_at": sub.local_created_at.isoformat() if sub.local_created_at else None,
            "server_received_at": sub.server_received_at.isoformat() if sub.server_received_at else None,
            "media": media,
        }
    except HTTPException:
        raise
    except Exception as e:
        logger.exception("Error fetching submission %s", submission_id)
        raise HTTPException(status_code=500, detail=f"Failed to fetch submission: {type(e).__name__}: {str(e)}")


# ── Flag / approve / reject ───────────────────────────────────────────────────

@router.patch("/{submission_id}")
def update_submission(submission_id: str, body: SubmissionUpdate, user=Depends(require_supervisor), db: Session = Depends(get_db)):
    try:
        sub = db.query(Submission).filter(
            Submission.id == submission_id, Submission.tenant_id == user["tenant_id"]
        ).first()
        if not sub:
            raise HTTPException(status_code=404, detail="Submission not found")

        old_status = sub.status
        old_flag_note = sub.flag_note

        if body.status is not None:
            sub.status = body.status

        reviewer = body.reviewer_name or user.get("name") or user.get("sub", "reviewer")
        if body.status == "approved":
            sub.flag_note = f"Approved by {reviewer}"
        elif body.status == "rejected":
            reason = body.flag_note or "No reason provided"
            sub.flag_note = f"Rejected by {reviewer}: {reason}"
        elif body.flag_note is not None:
            sub.flag_note = body.flag_note

        if body.status and body.status != old_status:
            action_map = {"flagged": "flagged", "approved": "approved", "rejected": "rejected"}
            action = action_map.get(body.status, "updated")
            history_entry = SubmissionHistory(
                submission_id=sub.id,
                changed_by=user.get("sub"),
                action=action,
                old_data={"status": old_status, "flag_note": old_flag_note},
                new_data={"status": sub.status, "flag_note": sub.flag_note},
                note=sub.flag_note,
            )
            db.add(history_entry)

            if body.status == "flagged":
                try:
                    form = db.query(Form).filter(Form.id == sub.form_id).first()
                    form_title = form.title if form else "Unknown Form"
                    enumerator = db.query(User).filter(User.id == sub.enumerator_id).first()
                    enumerator_name = enumerator.name if enumerator else "Unknown"
                    supervisor_name = user.get("name") or user.get("sub", "Supervisor")
                    supervisors = db.query(User).filter(
                        User.tenant_id == user["tenant_id"],
                        User.role.in_(["org_admin", "supervisor"]),
                        User.is_active == True,
                    ).all()
                    for sup in supervisors:
                        sup_email = getattr(sup, "email", None)
                        if sup_email:
                            send_flagged_submission_email(
                                to=sup_email,
                                supervisor_name=supervisor_name,
                                form_title=form_title,
                                enumerator_name=enumerator_name,
                                flag_note=sub.flag_note,
                                submission_id=str(sub.id),
                            )
                except Exception as email_err:
                    logger.warning("Failed to send flagged-submission emails: %s", email_err)

        db.commit()

        if body.status in ("approved", "rejected") and body.status != old_status and sub.enumerator_id:
            try:
                from app.api.routes.notifications import send_push
                action_label = "approved" if body.status == "approved" else "rejected"
                note_text = (sub.flag_note or "").strip()
                send_push(
                    db, str(sub.enumerator_id),
                    f"Submission {action_label.capitalize()}",
                    f"Your submission was {action_label}.{' ' + note_text if note_text else ''}",
                    url="/collect",
                )
            except Exception:
                logger.warning("Push to enumerator failed for submission %s", sub.id)

        if body.status and body.status != old_status:
            try:
                fire_webhooks(db, user["tenant_id"], f"submission.{sub.status}", {
                    "submission_id": str(sub.id),
                    "form_id": str(sub.form_id),
                    "status": sub.status,
                    "flag_note": sub.flag_note,
                })
            except Exception:
                logger.warning("Webhook fire failed for submission %s status change", sub.id)
            # WhatsApp + Telegram notification on status change
            try:
                tenant = db.query(Tenant).filter(Tenant.id == sub.tenant_id).first()
                form_obj = db.query(Form).filter(Form.id == sub.form_id).first()
                if tenant:
                    notify_params = {
                        "serial_no": sub.serial_no or str(sub.id)[:8],
                        "form_title": form_obj.title if form_obj else str(sub.form_id),
                        "note": sub.flag_note or "",
                    }
                    wa_notify(tenant, f"submission.{sub.status}", notify_params)
                    asyncio.ensure_future(tg_notify(tenant, f"submission.{sub.status}", notify_params))
            except Exception:
                logger.warning("WhatsApp/Telegram notify failed for submission %s", sub.id)

        return {"id": str(sub.id), "status": sub.status, "flag_note": sub.flag_note}
    except HTTPException:
        raise
    except Exception as e:
        db.rollback()
        logger.exception("Error updating submission %s", submission_id)
        raise HTTPException(status_code=500, detail=f"Failed to update submission: {type(e).__name__}: {str(e)}")


# ── Edit submission data ──────────────────────────────────────────────────────

@router.patch("/{submission_id}/data")
def edit_submission_data(
    submission_id: str,
    body: SubmissionDataEdit,
    user=Depends(get_current_user),
    db: Session = Depends(get_db),
):
    role = user.get("role", "")
    sub = db.query(Submission).filter(
        Submission.id == submission_id,
        Submission.tenant_id == user["tenant_id"],
    ).first()
    if not sub:
        raise HTTPException(status_code=404, detail="Submission not found")

    if role == "enumerator":
        if str(sub.enumerator_id) != str(user["sub"]):
            raise HTTPException(status_code=403, detail="You can only edit your own submissions")
        # Check override hierarchy: form-level → org-level
        form_override = None
        if sub.form_id:
            form = db.query(Form).filter(Form.id == sub.form_id).first()
            form_override = form.allow_enumerator_edit if form else None
        if form_override is not None:
            if not form_override:
                raise HTTPException(status_code=403, detail="Editing is disabled for this form.")
        else:
            from app.models.tenant import Tenant
            tenant = db.query(Tenant).filter(Tenant.id == user["tenant_id"]).first()
            if tenant and not getattr(tenant, "allow_enumerator_edit", True):
                raise HTTPException(
                    status_code=403,
                    detail="Your administrator has disabled enumerator editing. Contact your supervisor."
                )
    elif role not in ("org_admin", "supervisor", "master_admin"):
        raise HTTPException(status_code=403, detail="Insufficient permissions")

    sub.data_json = encrypt_identifiers_for_form_id(
        db, user["tenant_id"], sub.form_id, mask_aadhaar_in_data(body.data_json)
    )
    # The edit form always renders the form's *current* schema, so the answers just
    # saved (including any question added after this submission was first collected)
    # match the current version, not whatever version it was originally collected at.
    # Bump form_version so later views resolve question labels/option labels correctly
    # instead of falling back to raw field keys and raw stored values.
    if sub.form_id:
        form = db.query(Form).filter(Form.id == sub.form_id).first()
        if form and form.version != sub.form_version:
            sub.form_version = form.version
    db.commit()
    return {"id": str(sub.id), "status": "updated", "serial_no": sub.serial_no}


@router.post("/repair-stale-versions")
def repair_stale_versions(user: dict = Depends(require_org_admin), db: Session = Depends(get_db)):
    """One-time data repair for submissions edited before the fix above existed.

    Before that fix, editing an old submission to answer a question added
    later saved the new answer into data_json but never updated form_version
    — so every later view resolved labels against the WRONG (too-old) schema
    snapshot and fell back to showing raw field codes/values for exactly the
    answers that had been added. This repairs those submissions retroactively:
    if a submission's data_json has a key its recorded form_version's schema
    doesn't know about, but the form's CURRENT schema does, bump form_version
    to current (the schema whose field set actually matches what's stored).
    Safe to run repeatedly — a no-op for submissions that are already correct.
    """
    from app.api.routes.export import _all_schema_field_names
    from app.models.form_version import FormVersion

    forms = db.query(Form).filter(Form.tenant_id == user["tenant_id"]).all()
    repaired = 0
    for form in forms:
        current_fields = set(_all_schema_field_names(form.json_schema or {}))
        subs = db.query(Submission).filter(
            Submission.form_id == form.id,
            Submission.tenant_id == user["tenant_id"],
            Submission.form_version != form.version,
        ).all()
        if not subs:
            continue
        version_field_cache: dict[int, set] = {}
        for sub in subs:
            if not isinstance(sub.data_json, dict):
                continue
            data_keys = {k for k in sub.data_json if not k.startswith("_")}
            if sub.form_version not in version_field_cache:
                fv = db.query(FormVersion).filter(
                    FormVersion.form_id == form.id, FormVersion.version == sub.form_version,
                ).first()
                version_field_cache[sub.form_version] = (
                    set(_all_schema_field_names(fv.json_schema)) if fv and fv.json_schema else set()
                )
            recorded_fields = version_field_cache[sub.form_version]
            unknown_to_recorded = data_keys - recorded_fields
            # Only repair when the current schema actually explains those extra
            # keys — otherwise this isn't version drift, just genuinely unknown
            # data, and bumping the version would mislabel it as something it isn't.
            if unknown_to_recorded and unknown_to_recorded.issubset(current_fields):
                sub.form_version = form.version
                repaired += 1
    db.commit()
    return {"repaired": repaired}


# ── Serial number — master_admin only ────────────────────────────────────────

@router.patch("/{submission_id}/serial-no")
def update_serial_no(
    submission_id: str,
    body: SerialNoUpdate,
    user=Depends(get_current_user),
    db: Session = Depends(get_db),
):
    if user.get("role") != "master_admin":
        raise HTTPException(status_code=403, detail="Only master_admin can change serial numbers")

    sub = db.query(Submission).filter(Submission.id == submission_id).first()
    if not sub:
        raise HTTPException(status_code=404, detail="Submission not found")

    sub.serial_no = body.serial_no
    db.commit()
    return {"id": str(sub.id), "serial_no": sub.serial_no}


# ── Anonymize (DPDP) — master_admin only ─────────────────────────────────────

def _media_storage_key(m) -> str:
    """Reconstruct the exact storage key upload_media() used — same formula,
    no separate column needed since MediaFile already carries every input."""
    from app.api.routes.sync import _guess_extension
    ext = _guess_extension(m.mime_type or "")
    return f"{m.tenant_id}/{m.submission_id}/{m.field_name}{ext}"


def _erase_submission_row(db: Session, sub: "Submission", *, action: str, tenant_id, user_id, ip_address: Optional[str], extra_detail: Optional[dict] = None) -> dict:
    """Shared DPDP-erasure core: wipes answers/GPS/media for one submission row
    and writes an audit entry. Covers every place personal data lives — answers
    (data_json), GPS coordinates, and uploaded photo/audio files, both the
    storage object and its DB record. Best-effort on file deletion: a storage
    failure never blocks the data_json/GPS wipe, since that's the part that
    matters most and must always complete. Caller commits.
    Used by both master_admin's direct anonymize action and org_admin's
    consent-withdrawal-by-reference-code flow — same erasure, different
    audit `action` label so the two stay distinguishable in the log."""
    from app.models.media_file import MediaFile
    media_rows = db.query(MediaFile).filter(MediaFile.submission_id == sub.id).all()
    deleted_count, delete_errors = 0, 0
    if media_rows:
        from app.core.storage import get_storage
        storage = get_storage()
        for m in media_rows:
            try:
                storage.delete(_media_storage_key(m))
            except Exception:
                delete_errors += 1  # keep going — DB row removal + data wipe still happen
            db.delete(m)
            deleted_count += 1

    sub.data_json = {"anonymized": True, "anonymized_at": datetime.now(timezone.utc).isoformat()}
    sub.gps_open = None
    sub.gps_submit = None

    from app.services.audit import write_audit
    detail = {"media_files_deleted": deleted_count, "media_delete_errors": delete_errors}
    if extra_detail:
        detail.update(extra_detail)
    write_audit(
        db, tenant_id=tenant_id, user_id=user_id,
        action=action, resource="submission", resource_id=str(sub.id),
        detail=detail, ip_address=ip_address,
    )
    return {"id": str(sub.id), "media_files_deleted": deleted_count, "media_delete_errors": delete_errors}


@router.post("/{submission_id}/anonymize")
def anonymize_submission(
    submission_id: str,
    request: Request,
    user=Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """DPDP erasure of a single submission, by ID — master_admin only."""
    if user.get("role") != "master_admin":
        raise HTTPException(status_code=403, detail="Only master_admin can anonymize submissions")
    sub = db.query(Submission).filter(
        Submission.id == submission_id, Submission.tenant_id == user["tenant_id"]
    ).first()
    if not sub:
        raise HTTPException(status_code=404, detail="Submission not found")

    result = _erase_submission_row(
        db, sub, action="submission_anonymized",
        tenant_id=user["tenant_id"], user_id=user.get("sub"),
        ip_address=request.client.host if request.client else None,
    )
    db.commit()
    return {**result, "status": "anonymized"}


# ── Consent withdrawal by reference code — org_admin+ ────────────────────────
#
# A respondent is given a short reference code at submission time (derived
# client-side from the submission's own local_id — see refCodeFromId() in the
# frontend — no server round-trip needed, works offline, requires no new
# storage). To withdraw consent later, they quote that code through the
# org's grievance channel (phone/email/in-person); staff look it up here and
# withdrawal triggers the exact same erasure as an anonymize action, so the
# obligation ("withdrawal must be as easy as giving consent") is met on the
# staff side without needing the respondent to have any account.


class ConsentWithdrawLookupIn(BaseModel):
    ref_code: str


def _normalize_ref_code(ref_code: str) -> str:
    """Strip everything but hex digits and lowercase — matches the frontend's
    refCodeFromId() formatting (XXXX-XXXX, uppercase) regardless of how the
    admin actually typed it in (with/without the dash, upper/lower case)."""
    return re.sub(r"[^0-9A-Fa-f]", "", ref_code).lower()


def _find_submission_by_ref_code(db: Session, tenant_id, ref_code: str) -> Submission:
    tail = _normalize_ref_code(ref_code)
    if len(tail) < 6:
        raise HTTPException(400, "Reference code too short — check it and try again")
    matches = db.query(Submission).filter(
        Submission.tenant_id == tenant_id,
        Submission.local_id.ilike(f"%{tail}"),
    ).all()
    if not matches:
        raise HTTPException(404, "No submission found for that reference code")
    if len(matches) > 1:
        raise HTTPException(409, "That code matches more than one submission — ask for the full code")
    return matches[0]


@router.get("/consent-withdrawal/lookup")
def lookup_consent_withdrawal(
    ref_code: str,
    user=Depends(require_org_admin),
    db: Session = Depends(get_db),
):
    """Preview what a reference code resolves to, before erasing anything."""
    sub = _find_submission_by_ref_code(db, user["tenant_id"], ref_code)
    return {
        "id": str(sub.id),
        "form_id": str(sub.form_id),
        "status": sub.status,
        "already_withdrawn": bool((sub.data_json or {}).get("_consent_withdrawn_at")) or (sub.data_json or {}).get("anonymized") is True,
        "server_received_at": sub.server_received_at.isoformat() if sub.server_received_at else None,
    }


@router.post("/consent-withdrawal/withdraw")
def withdraw_consent(
    body: ConsentWithdrawLookupIn,
    request: Request,
    user=Depends(require_org_admin),
    db: Session = Depends(get_db),
):
    """Withdraw consent for the submission a reference code resolves to —
    same erasure as anonymize_submission, distinct audit action label."""
    sub = _find_submission_by_ref_code(db, user["tenant_id"], body.ref_code)
    withdrawn_at = datetime.now(timezone.utc).isoformat()
    result = _erase_submission_row(
        db, sub, action="consent_withdrawn",
        tenant_id=user["tenant_id"], user_id=user.get("sub"),
        ip_address=request.client.host if request.client else None,
        extra_detail={"ref_code_tail": _normalize_ref_code(body.ref_code)[-8:]},
    )
    sub.data_json = {**sub.data_json, "_consent_withdrawn_at": withdrawn_at}
    db.commit()
    return {**result, "status": "consent_withdrawn", "withdrawn_at": withdrawn_at}


# ── Soft-delete to Recycle Bin — org_admin only ──────────────────────────────

@router.delete("/{submission_id}", status_code=204)
def delete_submission(
    submission_id: str,
    user=Depends(require_org_admin),
    db: Session = Depends(get_db),
):
    """Send a submission to the 360-day Recycle Bin. Restorable from /bin; never
    hard-deleted. The soft-delete listener then hides it from every list/export."""
    sub = db.query(Submission).filter(
        Submission.id == submission_id, Submission.tenant_id == user["tenant_id"]
    ).first()
    if not sub:
        raise HTTPException(status_code=404, detail="Submission not found")
    soft_delete(sub)
    db.commit()


# ── Flag back-check — supervisor+ ────────────────────────────────────────────

@router.post("/{submission_id}/flag-backcheck")
def flag_backcheck(
    submission_id: str,
    user=Depends(require_supervisor),
    db: Session = Depends(get_db),
):
    sub = db.query(Submission).filter(
        Submission.id == submission_id, Submission.tenant_id == user["tenant_id"]
    ).first()
    if not sub:
        raise HTTPException(status_code=404, detail="Submission not found")
    sub.backcheck_required = True
    db.commit()
    return {"id": str(sub.id), "backcheck_required": True}


@router.post("/{submission_id}/complete-backcheck")
def complete_backcheck(
    submission_id: str,
    user=Depends(require_enumerator),
    db: Session = Depends(get_db),
):
    """Mark the original submission as back-check completed after enumerator submits."""
    sub = db.query(Submission).filter(
        Submission.id == submission_id,
        Submission.tenant_id == user["tenant_id"],
        Submission.enumerator_id == user["sub"],
    ).first()
    if not sub:
        raise HTTPException(status_code=404, detail="Submission not found")
    sub.backcheck_completed = True
    db.commit()
    return {"id": str(sub.id), "backcheck_completed": True}


@router.patch("/{submission_id}/backcheck-form")
def assign_backcheck_form(
    submission_id: str,
    body: dict,
    user=Depends(require_supervisor),
    db: Session = Depends(get_db),
):
    """Assign a specific form to use for back-checking this submission."""
    sub = db.query(Submission).filter(
        Submission.id == submission_id, Submission.tenant_id == user["tenant_id"]
    ).first()
    if not sub:
        raise HTTPException(status_code=404, detail="Submission not found")
    form_id = body.get("form_id")
    if form_id:
        form = db.query(Form).filter(
            Form.id == form_id, Form.tenant_id == user["tenant_id"]
        ).first()
        if not form:
            raise HTTPException(status_code=404, detail="Form not found")
    sub.backcheck_form_id = form_id
    sub.backcheck_required = True
    db.commit()
    return {
        "id": str(sub.id),
        "backcheck_required": True,
        "backcheck_form_id": str(sub.backcheck_form_id) if sub.backcheck_form_id else None,
    }


@router.post("/recover")
def recover_submissions(body: dict, user=Depends(require_enumerator), db: Session = Depends(get_db)):
    """Recover encrypted offline-backup capsules (.fgresp) for authenticated
    submissions. Decrypts each with the server private key, validates the form is
    in the caller's org, dedups by (form_id, local_id) so a response already synced
    normally is not duplicated, and stores the rest attributed to the uploader.

    Media rides inline in data_json (as captured on-device) — this is a last-resort
    recovery path, so preserving the data outranks the normal media pipeline."""
    from app.core.survey_crypto import decrypt_capsule, get_or_create_keypair, CapsuleError
    from sqlalchemy import func as _func

    _, private_pem = get_or_create_keypair(db)
    if not private_pem:
        raise HTTPException(status_code=503, detail="Offline recovery is not available on this server")
    capsules = body.get("capsules")
    if not isinstance(capsules, list) or not capsules:
        raise HTTPException(status_code=400, detail="No capsules provided")
    if len(capsules) > 500:
        raise HTTPException(status_code=413, detail="Too many capsules in one request (max 500)")

    tenant_id = user["tenant_id"]
    uploader = user["sub"]
    results = []
    for i, env in enumerate(capsules):
        try:
            payload = decrypt_capsule(env, private_pem)
        except CapsuleError as e:
            results.append({"index": i, "status": "error", "detail": str(e)})
            continue

        payload = payload if isinstance(payload, dict) else {"data_json": payload}
        data_json = payload.get("data_json", {})
        form_id = (env or {}).get("form_id")
        local_id = (env or {}).get("id")

        form = db.query(Form).filter(Form.id == form_id, Form.tenant_id == tenant_id).first() if form_id else None
        if not form:
            results.append({"index": i, "status": "error", "detail": "form not found in your organization"})
            continue

        if local_id:
            existing = db.query(Submission).filter(
                Submission.form_id == form.id, Submission.local_id == str(local_id),
            ).first()
            if existing:
                results.append({"index": i, "status": "duplicate", "id": str(existing.id)})
                continue

        max_serial = db.query(_func.coalesce(_func.max(Submission.serial_no), 0)).filter(
            Submission.form_id == form.id
        ).scalar() or 0
        sub = Submission(
            form_id=form.id,
            tenant_id=tenant_id,
            enumerator_id=uploader,
            data_json={**data_json, "_recovered": True},
            gps_open=payload.get("gps_open"),
            gps_submit=payload.get("gps_submit"),
            status="submitted",
            form_version=int(payload.get("form_version") or form.version or 1),
            serial_no=max_serial + 1,
            local_id=str(local_id) if local_id else None,
        )
        db.add(sub)
        db.commit()
        db.refresh(sub)
        results.append({"index": i, "status": "saved", "id": str(sub.id), "serial_no": sub.serial_no})

    saved = sum(1 for r in results if r["status"] == "saved")
    return {"saved": saved, "total": len(results), "results": results}
