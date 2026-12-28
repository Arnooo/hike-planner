"""CLI: serve the API, manage users and import hikes.

    python -m hike_server serve [--host H] [--port P] [--db PATH] [--static dist]
    python -m hike_server create-user NAME [--display-name D] (password on stdin)
    python -m hike_server set-password NAME                    (password on stdin)
    python -m hike_server import-hikes NAME FILE.json [--replace-titles]
    python -m hike_server list-hikes NAME
"""

from __future__ import annotations

import argparse
import json
import os
import sys
from pathlib import Path

from .app import make_server
from .db import Store, ValidationError

DEFAULT_DB = Path(os.environ.get("HIKE_DB", "data/hike_planner.db"))


def _read_password() -> str:
    pw = sys.stdin.readline().rstrip("\n")
    if not pw:
        raise SystemExit("Password expected on stdin.")
    return pw


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(prog="hike_server")
    p.add_argument("--db", type=Path, default=DEFAULT_DB)
    sub = p.add_subparsers(dest="cmd", required=True)

    s = sub.add_parser("serve")
    s.add_argument("--host", default=os.environ.get("HIKE_HOST", "127.0.0.1"))
    s.add_argument("--port", type=int, default=int(os.environ.get("HIKE_PORT", "8790")))
    s.add_argument("--static", type=Path, default=None, help="serve this dist/ dir (dev)")
    s.add_argument("--no-search", action="store_true", help="disable the search engine")
    s.add_argument("--no-ai", action="store_true",
                   help="disable the Gemini assistance (key file: HIKE_GEMINI_KEY_FILE)")
    s.add_argument(
        "--no-signup",
        action="store_true",
        default=os.environ.get("HIKE_ALLOW_SIGNUP", "1") == "0",
    )

    cu = sub.add_parser("create-user")
    cu.add_argument("username")
    cu.add_argument("--display-name", default="")

    sp = sub.add_parser("set-password")
    sp.add_argument("username")

    im = sub.add_parser("import-hikes")
    im.add_argument("username")
    im.add_argument("file", type=Path)
    im.add_argument(
        "--replace-titles",
        action="store_true",
        help="overwrite existing hikes that have the same title (idempotent re-import)",
    )

    lh = sub.add_parser("list-hikes")
    lh.add_argument("username")

    args = p.parse_args(argv)
    store = Store(args.db)

    if args.cmd == "serve":
        runner = None
        client = None
        if not args.no_search:
            from .llm import load_client
            from .search import run_search

            client = None if args.no_ai else load_client()

            def runner(params, progress):  # noqa: ANN001, ANN202
                return run_search(params, progress, llm=client)
        server = make_server(
            args.host,
            args.port,
            store,
            search_runner=runner,
            static_dir=args.static,
            allow_signup=not args.no_signup,
            ai_enabled=client is not None,
            proxy_secret=os.environ.get("HIKE_PROXY_SECRET", ""),
        )
        ai_txt = f", IA {client.name} ({client.model} + {client.fast_model})" if client else ", IA désactivée"
        print(f"hike-planner API on http://{args.host}:{server.server_address[1]}{ai_txt}", flush=True)
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass
        return 0

    try:
        if args.cmd == "create-user":
            user = store.create_user(args.username, _read_password(), args.display_name)
            print(f"User '{user['username']}' created.")
            return 0
        user = store.get_user(args.username)
        if user is None:
            print(f"Unknown user: {args.username}", file=sys.stderr)
            return 2
        if args.cmd == "set-password":
            store.set_password(user["id"], _read_password())
            print("Password updated (sessions revoked).")
            return 0
        if args.cmd == "list-hikes":
            for h in store.list_hikes(user["id"]):
                km = (h.get("stats") or {}).get("distanceKm", 0)
                print(f"{h['id']}  {h['days']}j  {km:6.1f} km  {h['title']}")
            return 0
        # import-hikes
        hikes = json.loads(args.file.read_text(encoding="utf-8"))
        if not isinstance(hikes, list):
            raise ValidationError("Le fichier doit contenir une liste de randonnées.")
        existing = {h["title"]: h["id"] for h in store.list_hikes(user["id"])}
        created = updated = 0
        for hike in hikes:
            if args.replace_titles and hike.get("title") in existing:
                store.save_hike(user["id"], hike, hike_id=existing[hike["title"]])
                updated += 1
            else:
                store.save_hike(user["id"], hike)
                created += 1
        print(f"Imported for {user['username']}: {created} created, {updated} updated.")
        return 0
    except ValidationError as exc:
        print(f"Error: {exc}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
