"""
Account statement for a period. "Funds held" = salary account + wallets + transfers in flight, all read
from the ledger. Reconciliation identity (checked and reported):
    opening + money in - money out = closing
Money in: salary credits and reversals. Money out: transfers that actually left (settled).
Wallet allocations and wallet->salary moves are internal and net to zero.
"""

from __future__ import annotations

import csv
import io
import re
from dataclasses import dataclass
from datetime import datetime
from typing import Any

from fpdf import FPDF

from app.context import AppContext
from app.money import format_money
from app.security import mask_account_number
from app.services.ledger import balances_of, get_user_account, get_wallet_account

TYPE_LABEL = {
    "salary_credit": "Salary received",
    "wallet_allocation": "Wallet allocation",
    "beneficiary_transfer": "Beneficiary transfer",
    "wallet_to_salary": "Wallet to salary account",
    "reversal": "Reversal",
}


@dataclass
class Statement:
    user: dict[str, Any]
    start: datetime
    end: datetime
    currency: str
    rows: list[dict[str, Any]]
    totals: dict[str, Any]


def build_statement(ctx: AppContext, user: dict[str, Any], start: datetime, end: datetime) -> Statement:
    cur = user["currency"]
    account_ids = [get_user_account(ctx.db, user["id"], "salary", cur), get_user_account(ctx.db, user["id"], "payout_clearing", cur)]
    for w in ctx.db.all("select id from wallets where user_id=%s", (user["id"],)):
        account_ids.append(get_wallet_account(ctx.db, user["id"], w["id"], cur))

    opening = sum(balances_of(ctx.db, account_ids, start).values())
    closing = sum(balances_of(ctx.db, account_ids, end).values())
    rows = ctx.db.all(
        "select * from transactions where user_id=%s and created_at >= %s and created_at < %s order by created_at asc", (user["id"], start, end)
    )
    money_in = sum(t["amount"] for t in rows if t["type"] in ("salary_credit", "reversal") and t["status"] == "success")
    # Money leaves the user's funds when a transfer SETTLES (not when queued), so count by settlement time.
    # Reversed transfers settled first and came back later as a separate reversal row.
    money_out = int(
        ctx.db.scalar(
            """select coalesce(sum(amount), 0) from transfers
                where user_id=%s and status in ('success','reversed') and completed_at >= %s and completed_at < %s""",
            (user["id"], start, end),
        )
    )
    in_flight = sum(t["amount"] for t in rows if t["type"] == "beneficiary_transfer" and t["status"] in ("pending", "retrying"))
    expected = opening + money_in - money_out
    return Statement(
        user=user,
        start=start,
        end=end,
        currency=cur,
        rows=rows,
        totals={
            "openingBalance": opening,
            "moneyIn": money_in,
            "moneyOut": money_out,
            "inFlight": in_flight,
            "closingBalance": closing,
            "reconciled": expected == closing,
            "difference": closing - expected,
        },
    )


def _iso(d: datetime) -> str:
    return d.isoformat().replace("+00:00", "Z")


def _csv_cell(v: Any) -> str:
    s = "" if v is None else str(v)
    if re.match(r"^[=+\-@\t\r]", s):
        s = "'" + s  # neutralise spreadsheet formula injection
    return s


def statement_csv(s: Statement) -> str:
    buf = io.StringIO()
    w = csv.writer(buf, lineterminator="\n")
    w.writerow(["date", "reference", "type", "description", "source", "destination", "status", "amount_minor", "amount", "currency"])
    for t in s.rows:
        w.writerow(
            _csv_cell(v)
            for v in [
                _iso(t["created_at"]), t["reference"], TYPE_LABEL.get(t["type"], t["type"]), t["description"], t["source_label"],
                t["destination_label"], t["status"], t["amount"], f"{t['amount'] / 100:.2f}", t["currency"],
            ]
        )
    tot = s.totals
    buf.write("\n")
    for label, value in [
        ("# Statement period", f"{_iso(s.start)},{_iso(s.end)}"),
        ("# Opening balance (minor)", tot["openingBalance"]),
        ("# Money in (minor)", tot["moneyIn"]),
        ("# Money out (minor)", tot["moneyOut"]),
        ("# Closing balance (minor)", tot["closingBalance"]),
        ("# Reconciled", str(tot["reconciled"]).lower()),
    ]:
        buf.write(f"{label},{value}\n")
    return buf.getvalue()


def _latin(text: str) -> str:
    """The PDF core fonts are latin-1 only: use the ISO code for the naira sign and plain ASCII punctuation."""
    text = text.replace("₦", "NGN ").replace("·", "-").replace("—", "-").replace("→", "->")
    return text.encode("latin-1", "replace").decode("latin-1")


def _money(amount: int, currency: str) -> str:
    return _latin(format_money(amount, currency))


def _new_pdf(title: str) -> FPDF:
    pdf = FPDF(format="A4")
    pdf.set_title("PaySplit")
    pdf.set_author("PaySplit")
    pdf.set_margins(17, 17, 17)
    pdf.set_auto_page_break(True, margin=17)
    pdf.add_page()
    pdf.set_font("Helvetica", "B", 18)
    pdf.cell(0, 10, title, new_x="LMARGIN", new_y="NEXT")
    return pdf


def _line(pdf: FPDF, text: str, size: float = 10, style: str = "", color: tuple[int, int, int] = (0, 0, 0)) -> None:
    pdf.set_font("Helvetica", style, size)
    pdf.set_text_color(*color)
    pdf.multi_cell(0, size * 0.5, _latin(text), new_x="LMARGIN", new_y="NEXT")


def statement_pdf(s: Statement) -> bytes:
    pdf = _new_pdf("PaySplit account statement")
    u = s.user
    _line(pdf, f"{u['first_name']} {u['last_name']} - {u['email']}", color=(85, 85, 85))
    _line(pdf, f"Period: {s.start.date().isoformat()} to {s.end.date().isoformat()} (UTC)", color=(85, 85, 85))
    pdf.ln(4)
    t = s.totals
    for label, key in [("Opening balance", "openingBalance"), ("Money in", "moneyIn"), ("Money out", "moneyOut"), ("Closing balance", "closingBalance")]:
        _line(pdf, f"{label}: {_money(t[key], s.currency)}", size=11)
    if t["reconciled"]:
        _line(pdf, "Totals reconcile with the ledger.", size=9, color=(4, 120, 87))
    else:
        _line(pdf, f"Ledger difference: {t['difference']}", size=9, color=(185, 28, 28))
    pdf.ln(4)
    if not s.rows:
        _line(pdf, "No transactions in this period.", size=9)
    for r in s.rows:
        when = r["created_at"].strftime("%Y-%m-%d %H:%M")
        _line(
            pdf,
            f"{when}  {r['reference']}  {TYPE_LABEL.get(r['type'], r['type'])}  {r['source_label']} -> {r['destination_label']}  "
            f"{r['status'].upper()}  {_money(r['amount'], r['currency'])}",
            size=9,
        )
    return bytes(pdf.output())


def receipt_pdf(t: dict[str, Any], *, recipient_account: str | None = None, execution_reference: str | None = None) -> bytes:
    pdf = _new_pdf("PaySplit transaction receipt")
    pdf.ln(4)
    to = t["destination_label"] + (f" ({mask_account_number(recipient_account)})" if recipient_account else "")
    lines = [
        ("Reference", t["reference"]),
        ("Type", TYPE_LABEL.get(t["type"], t["type"])),
        ("Amount", _money(t["amount"], t["currency"])),
        ("Status", t["status"].upper()),
        ("Date", _iso(t["completed_at"] or t["created_at"])),
        ("From", t["source_label"]),
        ("To", to),
        ("Description", t["description"]),
    ]
    if t.get("provider_reference"):
        lines.append(("Provider reference", t["provider_reference"]))
    if execution_reference:
        lines.append(("Split execution", execution_reference))
    for k, v in lines:
        pdf.set_text_color(0, 0, 0)
        pdf.set_font("Helvetica", "B", 11)
        pdf.write(6, _latin(f"{k}: "))
        pdf.set_font("Helvetica", "", 11)
        pdf.write(6, _latin(str(v)))
        pdf.ln(7)
    pdf.ln(4)
    _line(pdf, "This receipt reflects the authoritative PaySplit transaction record at the time of download.", size=8, color=(85, 85, 85))
    return bytes(pdf.output())
