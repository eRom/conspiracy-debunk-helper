#!/usr/bin/env python3
"""Read-only compliance auditor for Conspiracy Debunk verification folders."""

from __future__ import annotations

import argparse
import html
import re
import sys
import urllib.request
from pathlib import Path

VALID_VERDICTS = {
    "EXACT",
    "ERREUR",
    "CITATION TRONQUÉE",
    "SOURCE QUI NE DIT PAS CELA",
    "SOURCE CONTRAIRE",
    "INCOMPLET",
    "NON ÉTAYÉ",
    "INFORMATION NON MISE À JOUR",
    "LIEN MORT",
}

EXPECTED_FILES = {"MISSION.md", "NOTES.md", "VERIFICATION.md"}
MAX_FORM_CHARS = 30000
WARN_FORM_CHARS = 27000


def extract_top_level_quotes(text: str) -> list[str]:
    """Extract top-level « ... » segments while respecting nested guillemets."""
    spans: list[str] = []
    depth = 0
    start: int | None = None
    for idx, ch in enumerate(text):
        if ch == "«":
            if depth == 0:
                start = idx + 1
            depth += 1
        elif ch == "»":
            if depth > 0:
                depth -= 1
                if depth == 0 and start is not None:
                    spans.append(text[start:idx].strip())
                    start = None
    return spans


def normalize_spaces(text: str) -> str:
    """Normalize non-breaking spaces and collapse whitespace."""
    return re.sub(r"\s+", " ", text.replace("\xa0", " ")).strip()


def strip_html_preserving_inline(fragment: str) -> str:
    """Replace block-level tags with spaces and strip inline tags without inserting spaces."""
    block_tags = r"(?:p|div|figure|figcaption|h[1-6]|li|br|blockquote|tr|td|th|section|article|header|footer|hr)"
    fragment = re.sub(rf"</?{block_tags}\b[^>]*>", " ", fragment, flags=re.I)
    return re.sub(r"<[^>]+>", "", fragment)


def extract_cw_article_text(raw_html: str) -> str:
    """Extract normalized article text (title, chapeau, body) from CW HTML."""
    cleaned = re.sub(
        r"<(script|style|svg)\b[^>]*>.*?</\1>", "", raw_html, flags=re.S | re.I
    )
    parts: list[str] = []

    m_h1 = re.search(r'<span id="span-712-[^"]+"[^>]*>(.*?)</span>', cleaned, re.S)
    if m_h1:
        parts.append(strip_html_preserving_inline(m_h1.group(1)))

    m_chap = re.search(r'<span id="span-732-[^"]+"[^>]*>(.*?)</span>', cleaned, re.S)
    if m_chap:
        parts.append(strip_html_preserving_inline(m_chap.group(1)))

    m_body = re.search(
        r'<div class="cw_post_contener">(.*?)</div>\s*</div>\s*<div id="div_block-1066-',
        cleaned,
        re.S,
    )
    if m_body:
        parts.append(strip_html_preserving_inline(m_body.group(1)))
    else:
        # Fallback if page layout differs
        m_main = re.search(r"<main\b[^>]*>(.*?)</main>", cleaned, re.S | re.I)
        fallback = m_main.group(1) if m_main else cleaned
        parts.append(strip_html_preserving_inline(fallback))

    for m_bio in re.finditer(
        r'<div class="cw-article-author-bio">\s*(.*?)\s*</div>', cleaned, re.S
    ):
        parts.append(strip_html_preserving_inline(m_bio.group(1)))

    combined = html.unescape("\n".join(parts))
    return normalize_spaces(combined)


def fetch_html(url: str) -> str:
    """Fetch HTML content from the target Conspiracy Watch URL."""
    req = urllib.request.Request(
        url,
        headers={"User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)"},
    )
    with urllib.request.urlopen(req, timeout=25) as resp:
        return resp.read().decode("utf-8", errors="replace")


def find_mission_url(mission_text: str) -> str | None:
    """Extract the target article URL from MISSION.md."""
    m = re.search(r"^Adresse\s*:\s*(https?://\S+)", mission_text, re.M)
    return m.group(1).strip() if m else None


def audit_folder(
    folder: Path, html_file: Path | None = None, skip_fetch: bool = False
) -> tuple[list[str], list[str], int]:
    """Run all compliance checks on an article verification folder."""
    errors: list[str] = []
    warnings: list[str] = []

    if not folder.is_dir():
        return [f"Dossier introuvable : {folder}"], warnings, 0

    for fname in sorted(EXPECTED_FILES):
        fpath = folder / fname
        if not fpath.is_file() or fpath.stat().st_size == 0:
            errors.append(f"Fichier manquant ou vide : {fpath}")

    extras = [
        p.name
        for p in sorted(folder.iterdir())
        if p.name not in EXPECTED_FILES and not p.name.startswith(".")
    ]
    if extras:
        warnings.append(
            f"Fichiers inattendus dans le dossier cible : {', '.join(extras)}"
        )

    verif_path = folder / "VERIFICATION.md"
    notes_path = folder / "NOTES.md"
    mission_path = folder / "MISSION.md"

    if not verif_path.is_file():
        return errors, warnings, 0

    verif_text = verif_path.read_text(encoding="utf-8")
    char_count = len(verif_text)

    if char_count > MAX_FORM_CHARS:
        errors.append(
            f"VERIFICATION.md depasse la limite du formulaire ({char_count} > {MAX_FORM_CHARS} caracteres)."
        )
    elif char_count > WARN_FORM_CHARS:
        warnings.append(
            f"VERIFICATION.md approche de la limite du formulaire ({char_count}/{MAX_FORM_CHARS} caracteres)."
        )

    if "—" in verif_text:
        errors.append("Tiret cadratin ('—') detecte dans VERIFICATION.md.")
    if "vertexaisearch.cloud.google.com" in verif_text:
        errors.append("URL de redirection vertexaisearch detectee dans VERIFICATION.md.")
    if notes_path.is_file():
        notes_text = notes_path.read_text(encoding="utf-8")
        if "vertexaisearch.cloud.google.com" in notes_text:
            errors.append("URL de redirection vertexaisearch detectee dans NOTES.md.")

    if re.search(r"^\s*#", verif_text, re.M):
        errors.append("Titre Markdown ('#') interdit dans VERIFICATION.md.")
    if "**" in verif_text:
        errors.append("Mise en forme gras ('**') interdite dans VERIFICATION.md.")
    if re.search(r"^\s*\|", verif_text, re.M):
        errors.append("Tableau Markdown ('|') interdit dans VERIFICATION.md.")

    # Split items and Conclusion
    m_concl = re.search(r"^Conclusion\s*:\s*(.+)$", verif_text, re.M | re.S)
    if not m_concl:
        errors.append("Bloc final 'Conclusion :' manquant dans VERIFICATION.md.")
        body_for_items = verif_text
    else:
        body_for_items = verif_text[: m_concl.start()]

    item_matches = list(re.finditer(r"(?m)^(\d+)\.\s+(.*)$", body_for_items))
    if not item_matches:
        errors.append("Aucun item numerote ('1. ...') trouve dans VERIFICATION.md.")

    cw_norm: str | None = None
    if not skip_fetch:
        if html_file is not None:
            cw_norm = extract_cw_article_text(html_file.read_text(encoding="utf-8"))
        elif mission_path.is_file():
            url = find_mission_url(mission_path.read_text(encoding="utf-8"))
            if not url:
                warnings.append("Adresse de l'article absente dans MISSION.md ; verification verbatim ignoree.")
            else:
                try:
                    cw_norm = extract_cw_article_text(fetch_html(url))
                except Exception as exc:
                    warnings.append(f"Impossible de recuperer {url} ({exc}) ; verification verbatim ignoree.")

    expected_num = 1
    for i, match in enumerate(item_matches):
        num = int(match.group(1))
        if num != expected_num:
            errors.append(
                f"Numerotation non sequentielle : attendu {expected_num}, trouve {num}."
            )
            expected_num = num
        expected_num += 1

        start_idx = match.start()
        end_idx = (
            item_matches[i + 1].start()
            if i + 1 < len(item_matches)
            else len(body_for_items)
        )
        block = body_for_items[start_idx:end_idx]

        # Check required fields in block
        m_verdict = re.search(r"(?m)^\s*Verdict\s*:\s*(.+)$", block)
        m_ce_que = re.search(r"(?m)^\s*Ce que dit la source\s*:\s*(.+)$", block)
        m_source = re.search(r"(?m)^\s*Source\s*:\s*(.+)$", block)

        if not m_verdict:
            errors.append(f"Item {num} : champ 'Verdict :' manquant.")
        else:
            vline = m_verdict.group(1).strip()
            matched_verdict = None
            for v in sorted(VALID_VERDICTS, key=len, reverse=True):
                if vline == v or vline.startswith(v + " "):
                    matched_verdict = v
                    break
            if not matched_verdict:
                errors.append(f"Item {num} : verdict non conforme ('{vline}').")
            elif matched_verdict != "EXACT":
                if not re.search(
                    r"\(certitude\s*:\s*(ÉTABLI|PROBABLE)\s*;\s*portée\s*:\s*(MINEURE|MOYENNE|GRAVE)\)",
                    vline,
                ):
                    errors.append(
                        f"Item {num} : certitude/portee manquante ou mal formatee pour '{matched_verdict}'."
                    )

        if not m_ce_que:
            errors.append(f"Item {num} : champ 'Ce que dit la source :' manquant.")

        if not m_source:
            errors.append(f"Item {num} : champ 'Source :' manquant.")
        else:
            sline = m_source.group(1).strip()
            if "http://" not in sline and "https://" not in sline:
                errors.append(f"Item {num} : aucune URL dans 'Source :'.")
            if not re.search(r"\(consultées?\s+le\s+\d{2}/\d{2}/\d{4}\)", sline):
                errors.append(
                    f"Item {num} : mention '(consultee(s) le JJ/MM/AAAA)' manquante dans 'Source :'."
                )

        if cw_norm is not None:
            first_line = match.group(2)
            quotes = extract_top_level_quotes(first_line)
            if not quotes:
                warnings.append(f"Item {num} : aucun extrait entre « ... » sur la premiere ligne.")
            for q in quotes:
                q_norm = normalize_spaces(q)
                if q_norm not in cw_norm:
                    errors.append(
                        f"Item {num} : citation non retrouvee mot pour mot dans la page CW : « {q_norm[:100]} »"
                    )

    return errors, warnings, char_count


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Audit read-only d'un dossier de verification Conspiracy Debunk."
    )
    parser.add_argument("folder", type=Path, help="Chemin du dossier de l'article")
    parser.add_argument(
        "--html",
        type=Path,
        default=None,
        help="Fichier HTML local de l'article CW (evite le fetch reseau)",
    )
    parser.add_argument(
        "--skip-fetch",
        action="store_true",
        help="Ignore la verification verbatim contre la page en ligne",
    )
    args = parser.parse_args()

    errors, warnings, char_count = audit_folder(
        args.folder, html_file=args.html, skip_fetch=args.skip_fetch
    )

    print(f"Dossier : {args.folder}")
    print(f"VERIFICATION.md : {char_count} / {MAX_FORM_CHARS} caracteres")
    for w in warnings:
        print(f"[AVERTISSEMENT] {w}")
    for e in errors:
        print(f"[ERREUR] {e}")

    if errors:
        print(f"ECHEC : {len(errors)} erreur(s) detectee(s).")
        return 1

    print("OK : conformite validee.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
