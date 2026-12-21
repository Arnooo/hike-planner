"""Turn the free-text "what are you looking for" description into search preferences.

Deterministic keyword matching (FR + EN, accent-insensitive). Unrecognised meaningful
words are kept as name keywords (e.g. "Luberon", "Ventoux", "gorges") and boost trails
whose name/ref contain them.
"""

from __future__ import annotations

import re
import unicodedata
from typing import Any

FEATURES: dict[str, tuple[str, tuple[str, ...]]] = {
    "summit": ("Sommets / panoramas", ("sommet", "summit", "pic", "peak", "panorama", "vue",
                                        "view", "belvedere", "crete", "ridge", "signal")),
    "lake": ("Lacs", ("lac", "lake", "etang", "plan d eau", "reservoir", "baignade")),
    "water": ("Points d'eau / sources", ("source", "spring", "eau", "water", "fontaine",
                                          "riviere", "river", "ruisseau", "torrent")),
    "forest": ("Forêt", ("foret", "forest", "bois", "woods", "sous bois", "ombre", "shade")),
    "gorge": ("Gorges / canyons", ("gorge", "canyon", "cluse", "falaise", "cliff")),
    "waterfall": ("Cascades", ("cascade", "waterfall", "chute")),
}
FLAGS: dict[str, tuple[str, ...]] = {
    "loop": ("boucle", "loop", "circuit", "retour au depart", "round trip"),
    "traverse": ("traversee", "itinerance", "traverse", "point a point", "linear", "lineaire",
                 "aller simple"),
    "gr": ("gr", "grande randonnee", "gr de pays", "grp"),
    "quiet": ("sauvage", "calme", "peu frequente", "isole", "quiet", "wild", "remote",
              "tranquille"),
    "easy": ("facile", "easy", "tranquille", "famille", "family", "debutant", "cool"),
    "hard": ("sportif", "difficile", "hard", "engage", "technique", "challenging", "costaud"),
    "bivouac": ("bivouac", "camping", "tente", "tent", "camp"),
}
STOPWORDS = set(
    """
    je tu il nous vous ils une un des les le la de du et ou a au aux en dans sur sous avec
    sans pour par pas plus moins tres peu bien qui que quoi dont ce cette ces mon ma mes
    the a an and or of in on at to with without for from by very some any my our near
    randonnee randonnees rando randos hike hikes hiking trek trekking jour jours day days
    km kilometre kilometres metres denivele cherche voudrais aimerais veux want would like
    looking faire passer nuit nuits night nights avoir est sont etre ete belle beau jolie
    nice beautiful bon bonne good great endroit lieu place region coin autour around proche
    pres loin quelque quelques chose envie aime aimer adore souhaite partir depuis vers
    entre apres avant matin soir weekend semaine quelques sympa genre style type
    """.split()
)


def normalize(text: str) -> str:
    decomposed = unicodedata.normalize("NFKD", text)
    clean = "".join(c for c in decomposed if not unicodedata.combining(c)).lower()
    return " " + re.sub(r"[^a-z0-9]+", " ", clean).strip() + " "


def _has(text: str, terms: tuple[str, ...]) -> bool:
    return any(f" {t} " in text or f" {t}s " in text or f" {t}x " in text for t in terms)


def interpret(description: str) -> dict[str, Any]:
    text = normalize(description[:500])
    features = [key for key, (_, terms) in FEATURES.items() if _has(text, terms)]
    flags = {key: _has(text, terms) for key, terms in FLAGS.items()}
    known = {t for _, terms in FEATURES.values() for t in terms} | {
        t for terms in FLAGS.values() for t in terms
    }
    keywords = []
    for word in text.split():
        if len(word) < 4 or word in STOPWORDS or word in known or word.isdigit():
            continue
        if word.rstrip("s") not in known and word not in keywords:
            keywords.append(word)
    return {"features": features, "flags": flags, "keywords": keywords[:8],
            "labels": labels_for(features, flags, keywords[:8])}


def labels_for(features: list[str], flags: dict[str, bool], keywords: list[str]) -> list[str]:
    labels = [FEATURES[f][0] for f in features if f in FEATURES]
    labels += [
        label
        for key, label in (
            ("loop", "Boucle"),
            ("traverse", "Traversée acceptée"),
            ("gr", "Sentiers GR"),
            ("quiet", "Sauvage / peu fréquenté"),
            ("easy", "Plutôt facile"),
            ("hard", "Plutôt sportif"),
        )
        if flags.get(key)
    ]
    labels += [f"« {k} »" for k in keywords[:6]]
    return labels


def merge_ai(base: dict[str, Any], ai: dict[str, Any]) -> dict[str, Any]:
    """Combine keyword preferences with the LLM interpretation (LLM names replace the noisy
    leftover words; features and flags are united)."""
    features = list(dict.fromkeys(ai["features"] + base["features"]))
    flags = {k: bool(base["flags"].get(k)) or bool(ai["flags"].get(k)) for k in
             set(base["flags"]) | set(ai["flags"])}
    if flags.get("loop") and ai["flags"].get("traverse") is False:
        flags["traverse"] = False
    names = [normalize(k).strip() for k in ai["keywords"] + ai["placeHints"]]
    keywords = [k for k in dict.fromkeys(names) if len(k) >= 3][:10]
    hints = [normalize(h).strip() for h in ai["placeHints"] if normalize(h).strip()]
    shown: dict[str, str] = {}
    for k in ai["keywords"] + ai["placeHints"]:
        shown.setdefault(k.lower(), k)
    labels = labels_for(features, flags, list(shown.values()))
    labels += [f"Éviter : {a}" for a in ai["avoid"][:3]]
    return {
        "features": features,
        "flags": flags,
        "keywords": keywords,
        "placeHints": hints,
        "avoid": ai["avoid"],
        "aiSummary": ai["summary"],
        "labels": labels,
    }


# Critères cochés dans le formulaire (clés autorisées uniquement).
SELECTABLE_FEATURES = ("summit", "lake", "water", "waterfall", "gorge", "forest")
SELECTABLE_FLAGS = ("loop", "traverse", "gr", "quiet", "easy", "hard", "bivouac")


def parse_wanted(value: Any) -> dict[str, list[str]]:
    """Validate the criteria ticked in the search form: {"features": [...], "flags": [...]}."""
    if not isinstance(value, dict):
        return {"features": [], "flags": []}
    feats = value.get("features") if isinstance(value.get("features"), list) else []
    flags = value.get("flags") if isinstance(value.get("flags"), list) else []
    return {
        "features": [f for f in SELECTABLE_FEATURES if f in feats],
        "flags": [f for f in SELECTABLE_FLAGS if f in flags],
    }


def apply_wanted(prefs: dict[str, Any], wanted: dict[str, list[str]]) -> dict[str, Any]:
    """Ticked criteria always count, whatever the description (or the AI) says."""
    if not wanted["features"] and not wanted["flags"]:
        return prefs
    features = list(dict.fromkeys(wanted["features"] + prefs["features"]))
    flags = dict(prefs["flags"])
    for f in wanted["flags"]:
        flags[f] = True
    if "loop" in wanted["flags"] and "traverse" not in wanted["flags"]:
        flags["traverse"] = False
    keywords = list(prefs["keywords"])
    if "gorge" in wanted["features"]:
        keywords = list(dict.fromkeys([*keywords, "gorges"]))
    out = {**prefs, "features": features, "flags": flags, "keywords": keywords}
    labels = labels_for(features, flags, [])
    extra = [lab for lab in prefs.get("labels", []) if lab not in labels]
    if flags.get("bivouac") and "water" in features:
        labels.append("Eau près des bivouacs")
    out["labels"] = labels + extra
    return out
