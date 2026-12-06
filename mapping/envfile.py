"""Loads mapping/.env (and ./.env) into os.environ. Variables already set in the shell win. Standard library only.
Format: KEY=value per line; # comments, optional quotes and a leading `export` are accepted."""
import os, re

HERE = os.path.dirname(os.path.abspath(__file__))


def load(paths=None):
    loaded = []
    for p in paths or [os.path.join(HERE, ".env"), os.path.join(os.getcwd(), ".env")]:
        if not os.path.isfile(p) or p in loaded:
            continue
        with open(p, encoding="utf-8") as f:
            for line in f:
                m = re.match(r"^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$", line)
                if not m:
                    continue
                k, v = m.group(1), m.group(2).strip()
                q = re.match(r"""^(["'])(.*?)\1(\s+#.*|\s*)$""", v)
                v = q.group(2) if q else re.sub(r"(^|\s+)#.*$", "", v).strip()
                if v and not os.environ.get(k):
                    os.environ[k] = v
        loaded.append(p)
    return loaded


if __name__ == "__main__":   # for shell scripts: eval "$(python3 envfile.py --export)" exports what .env adds
    import shlex, sys
    before = dict(os.environ)
    load()
    if "--export" in sys.argv:
        for k, v in os.environ.items():
            if k not in before:
                print(f"export {k}={shlex.quote(v)}")
