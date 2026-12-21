"""LLM assistance for the hike search (Google Gemini, structured JSON output).

Two calls per search, both optional (the rule-based engine works without them):
  1. ``interpret_request``: the free-text request -> structured preferences (features, flags,
     trail / place names, things to avoid, one-line summary).
  2. ``judge_candidates``: real candidates (computed from IGN / OSM / BRouter data) -> ranking,
     verdict, pros / cons. The model never draws a track: it only reads and ranks real ones.

Only the request text, the origin name and public route facts are sent. The API key is read
from a 0600 file and sent in a header (never in a URL, never logged).
"""

from __future__ import annotations

import json
import os
import threading
import time
import urllib.error
import urllib.request
from collections.abc import Callable
from pathlib import Path
from typing import Any

DEFAULT_MODEL = "gemini-flash-latest"  # understanding the request (better place knowledge)
DEFAULT_FAST_MODEL = "gemini-flash-lite-latest"  # ranking candidates (fast, follows the facts)
DEFAULT_KEY_FILE = Path.home() / ".config" / "hike-planner" / "gemini.key"
API_URL = "https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent"

FEATURE_KEYS = ["summit", "lake", "water", "forest", "gorge", "waterfall"]
FLAG_KEYS = ["loop", "traverse", "gr", "quiet", "easy", "hard", "bivouac"]

Transport = Callable[[str, dict[str, Any], dict[str, str], float], dict[str, Any]]


class LLMError(Exception):
    """Any LLM failure; the search then continues with the rule-based engine."""


def _urllib_transport(url: str, body: dict[str, Any], headers: dict[str, str], timeout: float) -> dict:
    req = urllib.request.Request(url, data=json.dumps(body).encode(), headers=headers, method="POST")
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:  # noqa: S310
            return json.loads(resp.read(4 * 1024 * 1024))
    except urllib.error.HTTPError as exc:
        raise LLMError(f"HTTP {exc.code}") from None
    except (urllib.error.URLError, TimeoutError, OSError) as exc:
        raise LLMError(f"réseau : {type(exc).__name__}") from None
    except json.JSONDecodeError:
        raise LLMError("réponse illisible") from None


class GeminiClient:
    name = "Gemini"

    def __init__(
        self,
        api_key: str,
        model: str = DEFAULT_MODEL,
        *,
        fast_model: str = DEFAULT_FAST_MODEL,
        timeout: float = 60.0,
        daily_limit: int = 400,
        transport: Transport | None = None,
    ) -> None:
        if not api_key:
            raise ValueError("empty API key")
        self._key = api_key
        self.model = model
        self.fast_model = fast_model
        self.timeout = timeout
        self.daily_limit = daily_limit
        self._transport = transport or _urllib_transport
        self._lock = threading.Lock()
        self._day = ""
        self._count = 0

    def __repr__(self) -> str:  # never expose the key
        return f"GeminiClient(model={self.model!r}, fast_model={self.fast_model!r})"

    def _take_budget(self) -> None:
        day = time.strftime("%Y-%m-%d")
        with self._lock:
            if day != self._day:
                self._day, self._count = day, 0
            if self._count >= self.daily_limit:
                raise LLMError("quota quotidien atteint")
            self._count += 1

    def generate_json(self, system: str, prompt: str, schema: dict[str, Any],
                      temperature: float = 0.2, thinking: str | None = "low",
                      model: str | None = None, timeout: float | None = None) -> dict[str, Any]:
        """JSON answer. ``thinking`` = reasoning level: without it, recent "flash" models can
        think for more than a minute; models that reject the setting are retried without it."""
        self._take_budget()
        body = {
            "systemInstruction": {"parts": [{"text": system}]},
            "contents": [{"role": "user", "parts": [{"text": prompt}]}],
            "generationConfig": {
                "responseMimeType": "application/json",
                "responseSchema": schema,
                "temperature": temperature,
            },
        }
        headers = {"Content-Type": "application/json", "x-goog-api-key": self._key}
        if thinking:
            body["generationConfig"]["thinkingConfig"] = {"thinkingLevel": thinking}
        url = API_URL.format(model=model or self.model)
        attempt = 0
        while True:
            try:
                data = self._transport(url, body, headers, timeout or self.timeout)
                break
            except LLMError as exc:
                attempt += 1
                if "HTTP 400" in str(exc) and "thinkingConfig" in body["generationConfig"]:
                    del body["generationConfig"]["thinkingConfig"]
                elif attempt > 1 or not any(c in str(exc) for c in ("429", "500", "503")):
                    raise
                else:
                    time.sleep(2)
        try:
            parts = data["candidates"][0]["content"]["parts"]
            text = "".join(p.get("text", "") for p in parts)
            out = json.loads(text)
        except (KeyError, IndexError, TypeError, json.JSONDecodeError):
            raise LLMError("réponse inattendue du modèle") from None
        if not isinstance(out, dict):
            raise LLMError("réponse inattendue du modèle")
        return out


def load_client(key_file: Path | None = None, model: str | None = None) -> GeminiClient | None:
    """Client from the key file (env HIKE_GEMINI_KEY_FILE), or None when not configured."""
    path = key_file or Path(os.environ.get("HIKE_GEMINI_KEY_FILE", str(DEFAULT_KEY_FILE)))
    try:
        key = path.read_text(encoding="utf-8").strip()
    except OSError:
        return None
    if not key:
        return None
    return GeminiClient(
        key,
        model or os.environ.get("HIKE_GEMINI_MODEL", DEFAULT_MODEL),
        fast_model=os.environ.get("HIKE_GEMINI_FAST_MODEL", DEFAULT_FAST_MODEL),
    )


# --------------------------------------------------------------------------------------
# 1. Understanding the request
# --------------------------------------------------------------------------------------

_STR_LIST = {"type": "ARRAY", "items": {"type": "STRING"}}
INTERPRET_SCHEMA: dict[str, Any] = {
    "type": "OBJECT",
    "properties": {
        "features": {"type": "ARRAY", "items": {"type": "STRING", "enum": FEATURE_KEYS}},
        "flags": {
            "type": "OBJECT",
            "properties": {k: {"type": "BOOLEAN"} for k in FLAG_KEYS},
            "required": FLAG_KEYS,
        },
        "keywords": _STR_LIST,
        "placeHints": _STR_LIST,
        "avoid": _STR_LIST,
        "summary": {"type": "STRING"},
    },
    "required": ["features", "flags", "keywords", "placeHints", "avoid", "summary"],
}

INTERPRET_SYSTEM = """Tu es un accompagnateur en montagne expert des randonnées en France.
Tu traduis la demande d'un randonneur en préférences pour un moteur de recherche qui
parcourt des itinéraires balisés réels (OpenStreetMap, IGN) autour d'un point de départ.

- features : ce que le randonneur veut voir (summit = sommets / panoramas / crêtes,
  lake = lacs, water = sources / rivières / eau pour bivouaquer, forest = forêt / ombre,
  gorge = gorges / canyons / falaises, waterfall = cascades). Seulement ce qui est demandé
  ou clairement implicite.
- flags : loop (retour au départ), traverse (point à point accepté), gr (GR souhaité),
  quiet (sauvage / peu fréquenté), easy (facile), hard (sportif), bivouac.
- keywords : mots à chercher dans le NOM des itinéraires (massif, GR, vallée, lieu cité),
  en minuscules, 1 à 3 mots chacun, au plus 8. Pas de mots génériques (« randonnée »…).
- placeHints : noms réels de sommets, lacs, massifs ou itinéraires célèbres situés à portée
  du point de départ et qui correspondent à la demande (au plus 8). N'invente rien : en cas
  de doute, laisse la liste vide.
- avoid : ce que le randonneur veut éviter, formulé brièvement (au plus 6).
- summary : une phrase en français qui reformule la demande.
Ne modifie jamais les contraintes chiffrées (jours, km, D+, temps de route)."""


def interpret_request(client: GeminiClient, description: str, crit: dict[str, Any]) -> dict[str, Any]:
    prompt = json.dumps(
        {
            "demande": description[:500],
            "depart": crit["origin"]["name"],
            "coordonnees_depart": [round(crit["origin"]["lat"], 3), round(crit["origin"]["lon"], 3)],
            "jours": crit["days"],
            "km_max_par_jour": crit["maxKmDay"],
            "dplus_max_par_jour": crit["maxDPlusDay"],
            "temps_de_route_max_min": crit["maxDriveMin"],
            "boucles_uniquement": crit["loopOnly"],
        },
        ensure_ascii=False,
    )
    try:
        out = client.generate_json(INTERPRET_SYSTEM, prompt, INTERPRET_SCHEMA, timeout=20)
    except LLMError:
        # main model slow / overloaded: the fast one still understands the request well
        out = client.generate_json(INTERPRET_SYSTEM, prompt, INTERPRET_SCHEMA, model=client.fast_model)
    return _clean_interpretation(out)


def _clean_list(value: Any, limit: int, max_len: int = 60) -> list[str]:
    if not isinstance(value, list):
        return []
    out: list[str] = []
    for v in value:
        s = " ".join(str(v).split())[:max_len]
        if s and s.lower() not in (o.lower() for o in out):
            out.append(s)
    return out[:limit]


def _clean_interpretation(out: dict[str, Any]) -> dict[str, Any]:
    flags = out.get("flags") if isinstance(out.get("flags"), dict) else {}
    return {
        "features": [f for f in _clean_list(out.get("features"), 6) if f in FEATURE_KEYS],
        "flags": {k: bool(flags.get(k)) for k in FLAG_KEYS},
        "keywords": _clean_list(out.get("keywords"), 8, 40),
        "placeHints": _clean_list(out.get("placeHints"), 8),
        "avoid": _clean_list(out.get("avoid"), 6, 80),
        "summary": " ".join(str(out.get("summary", "")).split())[:300],
    }


# --------------------------------------------------------------------------------------
# 2. Judging the real candidates
# --------------------------------------------------------------------------------------

JUDGE_SCHEMA: dict[str, Any] = {
    "type": "OBJECT",
    "properties": {
        "overall": {"type": "STRING"},
        "ranking": {
            "type": "ARRAY",
            "items": {
                "type": "OBJECT",
                "properties": {
                    "id": {"type": "INTEGER"},
                    "score": {"type": "INTEGER"},
                    "verdict": {"type": "STRING"},
                    "pros": _STR_LIST,
                    "cons": _STR_LIST,
                },
                "required": ["id", "score", "verdict", "pros", "cons"],
            },
        },
    },
    "required": ["overall", "ranking"],
}

JUDGE_SYSTEM = """Tu es un accompagnateur en montagne. On te donne la demande d'un randonneur
et des itinéraires RÉELS calculés à partir de données IGN / OpenStreetMap (distances, dénivelés,
sommets, lacs et points d'eau effectivement proches du tracé). Évalue chacun pour cette demande.

- score de 0 à 100 = adéquation à la demande ET aux contraintes (jours, km/jour, D+/jour,
  temps de route). « contraintes_respectees » = true signifie qu'aucune contrainte n'est
  dépassée : ne prétends pas le contraire. Pénalise fortement les « violations », une
  traversée quand une boucle est souhaitée, l'absence d'eau quand on veut bivouaquer, et ce
  que le randonneur veut éviter.
- verdict : 1 à 2 phrases en français, concrètes, qui citent les vrais noms (sommets, lacs).
- pros / cons : au plus 3 chacun, très courts.
- overall : 1 à 2 phrases de conseil général (laquelle choisir et pourquoi, ou ce qui manque).
Dans verdict et overall, désigne les itinéraires par leur nom, jamais par leur numéro.
N'utilise que les faits fournis ; n'invente ni lieu ni équipement. Classe TOUS les itinéraires."""


def candidate_facts(i: int, c: dict[str, Any], crit: dict[str, Any]) -> dict[str, Any]:
    from .geo import elevation_stats  # local import: geo has no dependency on this module

    days = []
    for s in c["stages"]:
        st = elevation_stats(s)
        days.append({"km": round(st["distanceKm"], 1), "dplus": st["dPlus"]})
    trail = c["trail"]
    group = {"NAT": "GR / national", "REG": "régional", "LOC": "local", "GEN": "boucle générée"}
    e = c["enrich"]
    return {
        "id": i,
        "nom": trail.get("name") or trail.get("ref") or "Itinéraire",
        "type": "boucle" if c["kind"] == "loop" else "traversée (retour à prévoir)",
        "balisage": group.get(trail.get("group", ""), "?"),
        "depart": c.get("startCity") or "",
        "route_voiture_min": round(c["driveMin"]) if c.get("driveMin") else None,
        "distance_km": c["stats"]["distanceKm"],
        "dplus_total": c["stats"]["dPlus"],
        "alt_max": c["stats"]["altMax"],
        "jours": days,
        "nb_jours": len(days),
        "depassements_toleres": c.get("tolerated", []),
        "sommets": e["summits"][:6],
        "lacs": e["lakes"][:4],
        "points_eau": e["waterPoints"],
        "cascades": e["waterfalls"],
        "eau_aux_bivouacs": e["bivouacWater"],
        "contraintes_respectees": not c["violations"],
        "violations": c["violations"],
    }


def judge_candidates(client: GeminiClient, crit: dict[str, Any], cands: list[dict[str, Any]]) -> dict:
    prefs = crit["prefs"]
    prompt = json.dumps(
        {
            "demande": crit["description"][:500],
            "comprehension": prefs.get("aiSummary") or ", ".join(prefs.get("labels", [])),
            "a_eviter": prefs.get("avoid", []),
            "contraintes": {
                "jours": crit["days"],
                "km_max_par_jour": crit["maxKmDay"],
                "dplus_max_par_jour": crit["maxDPlusDay"],
                "temps_de_route_max_min": crit["maxDriveMin"],
                "boucles_uniquement": crit["loopOnly"],
                "boucle_preferee": prefs["flags"].get("loop", False),
                "souplesse": {"strict": "stricte", "normal": "normale (±15 %)",
                              "flexible": "large (±35 %)"}[crit["tolerance"]],
                "jours_flexibles": crit["flexDays"],
                "dplus_limite": crit["limitDPlus"],
            },
            "criteres_coches": prefs.get("labels", []),
            "itineraires": [candidate_facts(i, c, crit) for i, c in enumerate(cands)],
        },
        ensure_ascii=False,
    )
    out = client.generate_json(JUDGE_SYSTEM, prompt, JUDGE_SCHEMA, model=client.fast_model)
    ranking: dict[int, dict[str, Any]] = {}
    for r in out.get("ranking") or []:
        if not isinstance(r, dict):
            continue
        try:
            idx = int(r.get("id"))
            score = max(0, min(100, int(r.get("score"))))
        except (TypeError, ValueError):
            continue
        if 0 <= idx < len(cands) and idx not in ranking:
            ranking[idx] = {
                "score": score,
                "verdict": " ".join(str(r.get("verdict", "")).split())[:400],
                "pros": _clean_list(r.get("pros"), 3, 120),
                "cons": _clean_list(r.get("cons"), 3, 120),
            }
    if not ranking:
        raise LLMError("classement vide")
    return {"overall": " ".join(str(out.get("overall", "")).split())[:500], "ranking": ranking}
