"""
SymPy answer checker for the Engine (plan C, step 4).

Long-lived process: one JSON request per line on stdin, one JSON response per line on stdout.
The server starts it lazily, enforces timeouts (it kills and restarts the process) and restarts it
after a crash.

Requests (each has an "id" that is echoed back):
  {"op": "preview",  "type": <answer type>, "text": <answer>, "vars"?: [names]}  -> {"latex": ...} | {"error": ...}
  {"op": "validate", "spec": <answer spec>}                    -> {"latex": ...} | {"error": ...}
  {"op": "check",    "spec": <answer spec>, "answer": <text>}  -> {"result": correct|incorrect|undecided, "note": ...}
  {"op": "ping"}                                               -> {"ok": true}

Answer spec types:
  expression {value, vars?, tolerance?}
  ode        {equation, function, var, order, particular?, conditions?}
             conditions: initial conditions like "y(0)=1", "y'(0)=0" (only with particular)
  tuple      {values, ordered?: true}    set {values}
  limit      {value}        value may be "oo", "-oo" or "dne" (existerar ej)
  interval   {value}        e.g. "[-1, 1)", unions with "U"
  text       {key}          always undecided (the AI judges)

Input is calculator style: ^, implicit multiplication, sqrt, e^x / exp, ln / log, pi, oo, C1, C2, ...
"""

import json
import random
import re
import sys

import sympy as sp
from sympy.parsing.sympy_parser import (
    convert_xor,
    implicit_application,
    implicit_multiplication,
    parse_expr,
    standard_transformations,
)

TRANSFORMS = standard_transformations + (implicit_multiplication, implicit_application, convert_xor)
# SymPy's namespace without single-letter names (S, N, O, Q, C… would shadow the user's constants).
GLOBALS = {}
exec("from sympy import *", GLOBALS)  # noqa: S102 - same namespace parse_expr uses by default
GLOBALS = {k: v for k, v in GLOBALS.items() if len(k) > 1 or k.startswith("_")}
SAMPLES = 8
NUM_TOL = 1e-8


class AnswerError(Exception):
    """The text could not be parsed (shown to the user in the preview)."""


# ---------- parsing ----------


def base_locals():
    return {
        "e": sp.E,
        "E": sp.E,
        "i": sp.I,
        "ln": sp.log,
        "log": sp.log,
        "arctan": sp.atan,
        "arcsin": sp.asin,
        "arccos": sp.acos,
        "arccot": sp.acot,
        "arsinh": sp.asinh,
        "arcosh": sp.acosh,
        "artanh": sp.atanh,
        "tg": sp.tan,
        "abs": sp.Abs,
        "pi": sp.pi,
        "oo": sp.oo,
        "inf": sp.oo,
    }


def normalize(text):
    t = str(text).strip()
    rep = {
        "−": "-", "–": "-", "·": "*", "×": "*", "÷": "/", "π": "pi", "∞": "oo",
        "√": "sqrt", "²": "^2", "³": "^3", "**": "^",
    }
    for a, b in rep.items():
        t = t.replace(a, b)
    return t


def parse(text, extra=None):
    t = normalize(text)
    if not t:
        raise AnswerError("Tomt svar.")
    ld = base_locals()
    if extra:
        ld.update(extra)
    try:
        expr = parse_expr(t, local_dict=ld, global_dict=dict(GLOBALS), transformations=TRANSFORMS, evaluate=True)
    except Exception as ex:  # noqa: BLE001 - any parse failure is a user error
        raise AnswerError(f"Kan inte tolka uttrycket: {ex.__class__.__name__}") from ex
    if not isinstance(expr, sp.Basic):
        try:
            expr = sp.sympify(expr)
        except Exception as ex:  # noqa: BLE001
            raise AnswerError("Kan inte tolka uttrycket.") from ex
    return expr


def strip_lhs(text, names):
    """'y = ...' / 'y(x) = ...' / 'f(x)=...' -> '...'."""
    t = normalize(text)
    m = re.match(r"^\s*([A-Za-z]\w*)\s*(\(\s*\w+\s*\))?\s*=(.*)$", t)
    if m and (not names or m.group(1) in names):
        return m.group(3)
    return t


def split_top(text, sep=","):
    """Split on `sep` outside brackets."""
    parts, depth, cur = [], 0, ""
    for ch in text:
        if ch in "([{":
            depth += 1
        elif ch in ")]}":
            depth -= 1
        if ch == sep and depth == 0:
            parts.append(cur)
            cur = ""
        else:
            cur += ch
    parts.append(cur)
    return [p.strip() for p in parts]


def parse_list(text):
    t = normalize(text).strip()
    if len(t) >= 2 and t[0] + t[-1] in ("()", "[]", "{}"):
        t = t[1:-1]
    items = [p for p in split_top(t) if p]
    if not items:
        raise AnswerError("Tom lista.")
    return [parse(p) for p in items]


def is_dne(text):
    t = normalize(text).strip().lower()
    return t in ("dne", "existerar ej", "existerar inte", "saknas", "finns ej", "finns inte")


def parse_interval(text):
    t = normalize(text).strip()
    if not t:
        raise AnswerError("Tomt svar.")
    if t in ("R", "ℝ", "reals"):
        return sp.S.Reals
    if t in ("∅", "{}", "tom", "tomma mängden"):
        return sp.S.EmptySet
    pieces = [p.strip() for p in re.split(r"\s*(?:∪|\bU\b|\bunion\b)\s*", t) if p.strip()]
    out = sp.S.EmptySet
    for p in pieces:
        if p in ("R", "ℝ"):
            out = sp.Union(out, sp.S.Reals)
            continue
        if p.startswith("{") and p.endswith("}"):
            out = sp.Union(out, sp.FiniteSet(*[parse(x) for x in split_top(p[1:-1]) if x]))
            continue
        m = re.match(r"^([\[\(\]])(.*)([\]\)\[])$", p)
        if not m:
            raise AnswerError(f"Kan inte tolka intervallet '{p}' (skriv t.ex. [-1, 1) eller (0, oo)).")
        inner = split_top(m.group(2))
        if len(inner) != 2:
            raise AnswerError(f"Ett intervall har två ändpunkter: '{p}'.")
        a, b = parse(inner[0]), parse(inner[1])
        left_open = m.group(1) in "(]"
        right_open = m.group(3) in ")["
        out = sp.Union(out, sp.Interval(a, b, left_open, right_open))
    return out


# ---------- ODE ----------


def ode_parts(spec):
    var = sp.Symbol(spec.get("var") or "x")
    fname = spec.get("function") or "y"
    f = sp.Function(fname)
    return var, fname, f


def parse_ode(spec):
    """Equation like "y'' + y = 0" (y' / y'' / y''' notation, bare y = y(x)) -> lhs - rhs."""
    var, fname, f = ode_parts(spec)
    t = normalize(spec.get("equation", ""))
    if not t:
        raise AnswerError("The ODE spec has no equation.")

    # y', y''(x), … -> placeholders, then y / y(x) (also after a digit, as in 2y), then expand.
    n, v = re.escape(fname), re.escape(str(var))
    t = re.sub(rf"(?<![A-Za-z_]){n}\s*('+)(?:\s*\(\s*{v}\s*\))?", lambda m: f" __D{len(m.group(1))}__ ", t)
    t = re.sub(rf"(?<![A-Za-z_]){n}(?![A-Za-z_0-9])(?:\s*\(\s*{v}\s*\))?", " __F__ ", t)
    t = re.sub(r"__D(\d+)__", lambda m: f"Derivative({fname}({var}), {var}, {m.group(1)})", t)
    t = t.replace("__F__", f"{fname}({var})")
    sides = t.split("=")
    if len(sides) > 2:
        raise AnswerError("The ODE equation has more than one '='.")
    ld = {fname: f, str(var): var, "Derivative": sp.Derivative}
    lhs = parse(sides[0], ld)
    rhs = parse(sides[1], ld) if len(sides) == 2 else sp.Integer(0)
    return lhs - rhs


def ode_answer(spec, text):
    var, fname, _f = ode_parts(spec)
    return parse(strip_lhs(text, {fname}), {str(var): var})


def parse_conditions(spec):
    """spec.conditions ["y(0)=1", "y'(0)=0", ...] -> [(label, k, point, value)]."""
    _var, fname, _f = ode_parts(spec)
    out = []
    for raw in spec.get("conditions") or []:
        t = normalize(raw)
        m = re.match(rf"^\s*{re.escape(fname)}\s*('*)\s*\((.+?)\)\s*=(.+)$", t)
        if not m or not m.group(2).strip() or not m.group(3).strip():
            raise AnswerError(f"Kan inte tolka villkoret '{raw}' (skriv t.ex. {fname}(0)=1 eller {fname}'(0)=0).")
        k = len(m.group(1))
        point, value = parse(m.group(2)), parse(m.group(3))
        label = f"{fname}{chr(39) * k}({m.group(2).strip()})={m.group(3).strip()}"
        out.append((label, k, point, value))
    return out


# ---------- comparison ----------


def free_syms(*exprs):
    out = set()
    for e in exprs:
        out |= set(getattr(e, "free_symbols", set()))
    return sorted(out, key=lambda s: s.name)


def numeric_diff(diff, syms, rng):
    """Max |diff| over random points (complex evaluation), or None if evaluation failed everywhere."""
    worst = 0.0
    ok = 0
    for _ in range(SAMPLES):
        subs = {s: sp.Float(rng.uniform(0.3, 2.7)) for s in syms}
        try:
            v = complex(sp.N(diff.subs(subs), 30))
        except Exception:  # noqa: BLE001
            continue
        if v != v or abs(v) == float("inf"):
            continue
        ok += 1
        worst = max(worst, abs(v))
    return worst if ok >= max(3, SAMPLES // 2) else None


def compare(a, b, tolerance=None):
    """-> (result, note): correct | incorrect | undecided."""
    if a.has(sp.oo, -sp.oo, sp.zoo) or b.has(sp.oo, -sp.oo, sp.zoo):
        return ("correct", "lika") if a == b else ("incorrect", "olika")
    try:
        diff = sp.simplify(a - b)
    except Exception:  # noqa: BLE001
        diff = None
    if diff is not None and diff == 0:
        return "correct", "symboliskt lika"
    syms = free_syms(a, b)
    if tolerance is not None:
        if syms:
            return "undecided", "tolerans angiven men svaret innehåller variabler"
        try:
            d = abs(complex(sp.N(a - b, 30)))
        except Exception:  # noqa: BLE001
            return "undecided", "kunde inte beräkna numeriskt"
        return ("correct", f"inom toleransen {tolerance}") if d <= float(tolerance) else ("incorrect", f"skiljer {d:.3g}")
    if diff is not None and not syms and diff.is_number:
        try:
            d = abs(complex(sp.N(diff, 30)))
            if d > NUM_TOL:
                return "incorrect", "olika tal"
            return "correct", "numeriskt lika"
        except Exception:  # noqa: BLE001
            return "undecided", "kunde inte beräkna"
    rng = random.Random(12345)
    worst = numeric_diff(a - b, syms, rng)
    if worst is None:
        return "undecided", "kunde varken förenkla eller räkna numeriskt"
    if worst > NUM_TOL:
        return "incorrect", "olika (numerisk kontroll)"
    return "undecided", "numeriskt lika men inte symboliskt bevisat"


def check_expression(spec, answer):
    extra = {v: sp.Symbol(v) for v in (spec.get("vars") or [])}
    key = parse(spec["value"], extra)
    ans = parse(strip_lhs(answer, None) if "=" in answer else answer, extra)
    if spec.get("vars"):
        unknown = [s.name for s in free_syms(ans) if s.name not in spec["vars"] and s.name not in {x.name for x in free_syms(key)}]
        if unknown:
            return "incorrect", f"okända variabler: {', '.join(unknown)}"
    return compare(ans, key, spec.get("tolerance"))


def numeric_rank(rows, tol=1e-8):
    """Rank of a small complex matrix (Gaussian elimination with partial pivoting, relative tolerance)."""
    m = [list(r) for r in rows]
    if not m:
        return 0
    scale = max((abs(v) for r in m for v in r), default=0) or 1.0
    rank, cols = 0, len(m[0])
    for c in range(cols):
        piv = max(range(rank, len(m)), key=lambda r: abs(m[r][c]), default=None)
        if piv is None or abs(m[piv][c]) <= tol * scale:
            continue
        m[rank], m[piv] = m[piv], m[rank]
        for r in range(len(m)):
            if r != rank:
                f = m[r][c] / m[rank][c]
                m[r] = [a - f * b for a, b in zip(m[r], m[rank])]
        rank += 1
    return rank


def independent_constants(sol, consts, var):
    """Numerically: are the constants independent (rank of d sol / d C_j at random points)?"""
    if not consts:
        return True
    rng = random.Random(7)
    grads = [sp.diff(sol, c) for c in consts]
    cvals = {c: sp.Float(rng.uniform(0.5, 1.5)) for c in consts}
    rows = []
    for _ in range(len(consts) + 3):
        xv = sp.Float(rng.uniform(0.3, 2.7))
        try:
            rows.append([complex(sp.N(g.subs(cvals).subs(var, xv), 20)) for g in grads])
        except Exception:  # noqa: BLE001
            return True  # can't tell: don't reject
    return numeric_rank(rows) == len(consts)


def check_ode(spec, answer):
    var, fname, f = ode_parts(spec)
    order = int(spec.get("order") or 1)
    lhs = parse_ode(spec)
    sol = ode_answer(spec, answer)
    if sol.has(f):
        return "undecided", "svaret innehåller funktionen själv (implicit form)"
    consts = [s for s in free_syms(sol) if s != var]
    if spec.get("particular"):
        if consts:
            return "incorrect", f"en partikulärlösning ska inte ha fria konstanter ({', '.join(c.name for c in consts)})"
    else:
        if len(consts) != order:
            return "incorrect", f"en allmän lösning av ordning {order} behöver {order} fria konstanter, svaret har {len(consts)}"
        if not independent_constants(sol, consts, var):
            return "incorrect", "konstanterna är inte oberoende"
    residual = lhs.subs(f(var), sol).doit()
    try:
        r = sp.simplify(residual)
    except Exception:  # noqa: BLE001
        r = residual
    if r != 0:
        rng = random.Random(99)
        worst = numeric_diff(residual, free_syms(residual), rng)
        if worst is None:
            return "undecided", "kunde inte avgöra substitutionen"
        if worst > 1e-7:
            return "incorrect", "uppfyller inte ekvationen (substitution)"
        return "undecided", "uppfyller ekvationen numeriskt men inte symboliskt bevisat"
    conditions = parse_conditions(spec)
    if not conditions:
        return "correct", "uppfyller ekvationen (substitution)"
    # Initial conditions, checked after the substitution passed: the first failing one decides.
    undecided = None
    for label, k, point, value in conditions:
        got = sp.diff(sol, var, k).subs(var, point) if k else sol.subs(var, point)
        result, _note = compare(got, value)
        if result == "incorrect":
            return "incorrect", f"uppfyller ekvationen men inte {label}"
        if result == "undecided" and undecided is None:
            undecided = label
    if undecided is not None:
        return "undecided", f"uppfyller ekvationen, men villkoret {undecided} kunde inte avgöras"
    return "correct", "uppfyller ekvationen och villkoren"


def check_list(spec, answer, ordered):
    keys = [parse(v) if not isinstance(v, (int, float)) else sp.sympify(v) for v in spec["values"]]
    ans = parse_list(answer)
    if len(ans) != len(keys):
        return "incorrect", f"{len(ans)} element, väntade {len(keys)}"
    if ordered:
        results = [compare(a, k) for a, k in zip(ans, keys)]
        if any(r[0] == "incorrect" for r in results):
            return "incorrect", "minst ett element är fel"
        if all(r[0] == "correct" for r in results):
            return "correct", "alla element lika"
        return "undecided", "minst ett element kunde inte avgöras"
    # Unordered: match each key to a distinct answer (backtracking; lists are small).
    table = [[compare(a, k)[0] for a in ans] for k in keys]

    def match(i, used, undecided):
        if i == len(keys):
            return "undecided" if undecided else "correct"
        best = None
        for j in range(len(ans)):
            if j in used or table[i][j] == "incorrect":
                continue
            r = match(i + 1, used | {j}, undecided or table[i][j] == "undecided")
            if r == "correct":
                return r
            best = best or r
        return best

    r = match(0, frozenset(), False)
    if r is None:
        return "incorrect", "mängderna är olika"
    return r, "alla element matchar" if r == "correct" else "vissa element kunde inte avgöras"


def check_limit(spec, answer):
    key = str(spec["value"]).strip()
    if is_dne(key):
        return ("correct", "existerar ej") if is_dne(answer) else ("incorrect", "gränsvärdet existerar inte")
    if is_dne(answer):
        return "incorrect", "gränsvärdet existerar"
    return compare(parse(answer), parse(key), spec.get("tolerance"))


def check_interval(spec, answer):
    key = parse_interval(spec["value"])
    ans = parse_interval(answer)
    try:
        if key.symmetric_difference(ans) == sp.S.EmptySet:
            return "correct", "samma mängd"
        diff = sp.simplify(key.symmetric_difference(ans))
        if diff == sp.S.EmptySet:
            return "correct", "samma mängd"
        return "incorrect", "olika mängder"
    except Exception:  # noqa: BLE001
        return "undecided", "kunde inte jämföra mängderna"


def check(spec, answer):
    t = spec.get("type")
    if answer is None or str(answer).strip() == "":
        return "incorrect", "tomt svar"
    if t == "text":
        return "undecided", "fritt svar, bedöms av AI"
    if t == "expression":
        return check_expression(spec, answer)
    if t == "ode":
        return check_ode(spec, answer)
    if t == "tuple":
        return check_list(spec, answer, spec.get("ordered", True) is not False)
    if t == "set":
        return check_list(spec, answer, False)
    if t == "limit":
        return check_limit(spec, answer)
    if t == "interval":
        return check_interval(spec, answer)
    raise AnswerError(f"Unknown answer type '{t}'.")


# ---------- preview / validate ----------


# Preview shows polynomials from lowest to highest exponent.
ORDER = "rev-lex"


def latex_of(type_, text, spec=None, vars_=None):
    """vars_: an expression spec's variable names, parsed as plain symbols like in check_expression."""
    if type_ == "text":
        return None
    if type_ == "limit":
        if is_dne(text):
            return r"\text{existerar ej}"
        return sp.latex(parse(text), order=ORDER)
    if type_ == "interval":
        return sp.latex(parse_interval(text), order=ORDER)
    if type_ in ("tuple", "set"):
        items = parse_list(text)
        inner = ", ".join(sp.latex(x, order=ORDER) for x in items)
        return rf"\left({inner}\right)" if type_ == "tuple" else rf"\left\{{{inner}\right\}}"
    if type_ == "ode":
        spec = spec or {}
        var, fname, _f = ode_parts(spec)
        return f"{fname} = " + sp.latex(ode_answer(spec, text), order=ORDER)
    extra = {v: sp.Symbol(v) for v in (vars_ or [])}
    return sp.latex(parse(strip_lhs(text, None) if "=" in normalize(text) else text, extra), order=ORDER)


def validate(spec):
    t = spec.get("type")
    if t == "text":
        if not str(spec.get("key", "")).strip():
            raise AnswerError("A text spec needs a key.")
        return None
    if t == "expression":
        extra = {v: sp.Symbol(v) for v in (spec.get("vars") or [])}
        return sp.latex(parse(spec["value"], extra))
    if t == "ode":
        lhs = parse_ode(spec)
        if not spec.get("order"):
            raise AnswerError("An ode spec needs the order.")
        if spec.get("conditions"):
            if not spec.get("particular"):
                raise AnswerError("conditions (initial conditions) need particular: true.")
            try:
                parse_conditions(spec)
            except AnswerError as ex:
                raise AnswerError(f"A condition doesn't parse: {ex}") from ex
        return sp.latex(sp.Eq(lhs, 0))
    if t in ("tuple", "set"):
        vals = spec.get("values")
        if not isinstance(vals, list) or not vals:
            raise AnswerError(f"A {t} spec needs a non-empty list 'values'.")
        return ", ".join(sp.latex(parse(str(v))) for v in vals)
    if t == "limit":
        return latex_of("limit", str(spec["value"]))
    if t == "interval":
        return latex_of("interval", str(spec["value"]))
    raise AnswerError(f"Unknown answer type '{t}'.")


def handle(req):
    op = req.get("op")
    if op == "ping":
        return {"ok": True}
    try:
        if op == "preview":
            return {"latex": latex_of(req.get("type"), req.get("text", ""), req.get("spec"), req.get("vars"))}
        if op == "validate":
            return {"latex": validate(req.get("spec") or {})}
        if op == "check":
            result, note = check(req.get("spec") or {}, req.get("answer"))
            return {"result": result, "note": note}
        return {"error": f"unknown op {op}"}
    except AnswerError as ex:
        if op == "check":
            return {"result": "incorrect", "note": f"kunde inte tolka svaret: {ex}"}
        return {"error": str(ex)}
    except KeyError as ex:
        return {"error": f"missing field {ex}"} if op != "check" else {"result": "undecided", "note": f"spec saknar fältet {ex}"}
    except Exception as ex:  # noqa: BLE001
        if op == "check":
            return {"result": "undecided", "note": f"fel i kontrollen: {ex.__class__.__name__}: {ex}"}
        return {"error": f"{ex.__class__.__name__}: {ex}"}


def main():
    sys.stdout.reconfigure(encoding="utf-8")
    sys.stdin.reconfigure(encoding="utf-8")
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
        except json.JSONDecodeError:
            continue
        out = handle(req)
        out["id"] = req.get("id")
        sys.stdout.write(json.dumps(out, ensure_ascii=False) + "\n")
        sys.stdout.flush()


if __name__ == "__main__":
    main()
