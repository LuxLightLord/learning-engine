"""
Quick checks of checker.py (run: python sympy/test_checker.py). Exit code 1 on a failure.
Cases from Plans/teaching-flow.md §3.4: initial conditions on the ode answer type.
"""

import sys

from checker import handle

IVP = {"type": "ode", "equation": "y''-3y'+2y=0", "function": "y", "var": "x", "order": 2, "particular": True, "conditions": ["y(0)=1", "y'(0)=0"]}

CHECKS = [
    # (spec, answer, expected result, expected note substring)
    (IVP, "2e^x - e^(2x)", "correct", "villkoren"),
    (IVP, "e^x", "incorrect", "y'(0)=0"),
    (IVP, "-e^x+2e^(2x)", "incorrect", "y'(0)=0"),  # y(0)=1 holds, y'(0)=3
    (IVP, "y = 2e^x - e^(2x)", "correct", "villkoren"),
    # Without conditions: unchanged behaviour.
    ({**IVP, "conditions": None}, "e^x", "correct", "substitution"),
    ({**IVP, "conditions": []}, "e^x", "correct", "substitution"),
]

VALIDATIONS = [
    # (spec, ok?)
    (IVP, True),
    ({**IVP, "particular": None}, False),  # conditions without particular
    ({**IVP, "conditions": ["y(0)1"]}, False),  # doesn't parse
    ({**IVP, "conditions": ["z(0)=1"]}, False),  # wrong function name
]

failed = 0
for spec, answer, want, note in CHECKS:
    r = handle({"op": "check", "spec": spec, "answer": answer})
    ok = r.get("result") == want and note in (r.get("note") or "")
    failed += not ok
    print(f"{'OK  ' if ok else 'FAIL'} check {answer!r:24} conditions={spec.get('conditions')} -> {r}")
for spec, want_ok in VALIDATIONS:
    r = handle({"op": "validate", "spec": spec})
    ok = ("error" not in r) == want_ok
    failed += not ok
    print(f"{'OK  ' if ok else 'FAIL'} validate particular={spec.get('particular')} conditions={spec.get('conditions')} -> {r}")
print(f"\n{len(CHECKS) + len(VALIDATIONS) - failed}/{len(CHECKS) + len(VALIDATIONS)} passed")
sys.exit(1 if failed else 0)
