"""
Quick checks of checker.py (run: python sympy/test_checker.py). Exit code 1 on a failure.
Cases from Archive/teaching-flow.md §3.4: initial conditions on the ode answer type.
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

PREVIEWS = [
    # (type, text, vars, ok?): a spec's vars are plain symbols in the preview, as in the check
    ("expression", "gamma - ln(3)", None, False),  # SymPy's gamma function minus a number
    ("expression", "gamma - ln(3)", ["gamma"], True),
    ("expression", "x^2 + 1", None, True),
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
for type_, text, vars_, want_ok in PREVIEWS:
    r = handle({"op": "preview", "type": type_, "text": text, **({"vars": vars_} if vars_ else {})})
    ok = ("error" not in r) == want_ok
    failed += not ok
    print(f"{'OK  ' if ok else 'FAIL'} preview {text!r:24} vars={vars_} -> {r}")
total = len(CHECKS) + len(VALIDATIONS) + len(PREVIEWS)
print(f"\n{total - failed}/{total} passed")
sys.exit(1 if failed else 0)
