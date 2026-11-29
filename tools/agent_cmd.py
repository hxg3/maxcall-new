#!/usr/bin/env python3
"""Write one raw command into the LAN agent bridge for a given machine.

The server wraps this text in JSON once; writing JSON here would double-encode
it and the agent would execute the wrapper instead of the command.
"""
import re
import sys

MACHINE = sys.argv[1]
CMD = sys.argv[2]
if not re.fullmatch(r"[A-Za-z0-9_-]{1,32}", MACHINE):
    raise SystemExit("bad machine id")
path = "/opt/maxcall-updates/agent_%s_cmd.txt" % MACHINE
with open(path, "w", encoding="utf-8") as f:
    f.write(CMD)
