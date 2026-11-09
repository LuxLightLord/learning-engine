# SymPy helper

`checker.py` checks answers to the Teacher's exercise cards (step 4). The server starts it lazily
as a long-lived process (`server/src/sympy/checker.ts`) and talks JSON lines over stdin/stdout.
A check that takes more than 5 s kills the process (restarted on the next request) and counts as
"undecided": the Teacher then judges the answer.

Requirements: Python ≥ 3.10 on PATH and `pip install sympy`. Set `PYTHON` in `.env` if the
interpreter isn't called `python`.

Answer types: `expression`, `ode`, `tuple`, `set`, `limit` (incl. `oo`, `-oo`, `dne`),
`interval` (e.g. `[-1, 1) U {3}`) and `text` (always judged by the AI). See the docstring in
`checker.py` for the request format.

Quick manual test:
```
echo {"id":1,"op":"check","spec":{"type":"expression","value":"x^2/2"},"answer":"0.5x^2"} | python checker.py
```
