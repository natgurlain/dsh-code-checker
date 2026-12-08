"""The process that holds one project's own mypy and answers checks over stdin
and stdout, one JSON object per line. Staying alive saves mypy's start-up time,
and its cache goes to a private temporary folder, never into the project.

Run as: python mypy_worker.py <private folder>
"""

import json
import os
import re
import sys

from mypy import api

PRIVATE = sys.argv[1]
OPTIONS = [
    "--cache-dir", os.path.join(PRIVATE, "cache"),
    "--show-absolute-path", "--show-column-numbers", "--show-error-codes",
    "--hide-error-context", "--no-error-summary", "--no-color-output", "--no-pretty",
]
LINE = re.compile(r"^(.*?):(\d+)(?::(\d+))?: error: (.*?)(?:  \[([\w-]+)\])?$")


def problems(paths, shadows):
    """The errors mypy reports in the given files; shadows maps a file to a copy read in its place."""
    found = {path: [] for path in paths}
    if not paths:
        return found
    arguments = list(OPTIONS)
    for path, copy in shadows.items():
        arguments += ["--shadow-file", path, copy]
    output, _, status = api.run(arguments + ["--"] + paths)
    if status not in (0, 1) and not any(LINE.match(line) for line in output.splitlines()):
        raise RuntimeError("mypy could not check the files")
    for line in output.splitlines():
        match = LINE.match(line)
        if match is None:
            continue
        path = os.path.realpath(match.group(1))
        if path in found:
            found[path].append({
                "line": int(match.group(2)), "column": int(match.group(3) or 1),
                "code": match.group(5) or "", "message": match.group(4),
            })
    return found


def check(changes):
    present = [change for change in changes if change["after"] is not None]
    edited = [change for change in present if change["before"] is not None]
    before = problems([change["path"] for change in edited], copies(edited, "before"))
    after = problems([change["path"] for change in present], copies(present, "after"))
    return [
        {"path": path, "before": before.get(path, []), "after": after[path]}
        for path in (change["path"] for change in present)
    ]


def copies(changes, state):
    """Write the files as they were in one state to the private folder."""
    written = {}
    for index, change in enumerate(changes):
        copy = os.path.join(PRIVATE, "%s-%d.py" % (state, index))
        with open(copy, "w", encoding="utf-8", newline="") as file:
            file.write(change[state])
        written[change["path"]] = copy
    return written


def main():
    answers = sys.stdout
    # Plugins named in the project's mypy settings may print; answers must stay readable.
    sys.stdout = sys.stderr
    for line in sys.stdin:
        request = json.loads(line)
        answer = {"id": request["id"]}
        try:
            if request.get("warm"):
                problems([request["warm"]], {})
            answer["files"] = check(request.get("changes") or [])
        except BaseException as error:
            answer["error"] = repr(error)
        answers.write(json.dumps(answer) + "\n")
        answers.flush()


main()
