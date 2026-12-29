#!/usr/bin/env python3
# Copyright 2026 Kontaxt(콘택스트)
# SPDX-License-Identifier: Apache-2.0
"""가상자산 거래내역 세무 자료 공통 규격(VADT) 1.0.0-draft.2 자료 묶음 검증기.

참고 구현이다. 규격 본문과 이 프로그램이 다르면 규격 본문이 우선한다.
이 프로그램은 자료가 제공자가 만든 진본인지 확인하지 않는다.
표준 라이브러리만 쓰며 Python 3.9 이상에서 동작한다.

사용법:
    python3 -I vadt_validate.py <묶음 폴더 또는 .zip> [--schemas <스키마 폴더>] [--json]

종료 코드: 오류가 없으면 0, 오류가 있으면 1, 검증을 마칠 수 없으면 2이다.
2는 읽을 수 없는 입력, 이 검증기의 처리 한도 초과, 검증기 내부 오류를 뜻하며
자료 묶음이 규격에 맞지 않는다는 판정이 아니다.
"""
import argparse
import bisect
import datetime as dt
import functools
import hashlib
import json
import math
import pathlib
import re
import stat
import struct
import sys
import unicodedata
import zipfile
import zlib
from collections import defaultdict
from decimal import ROUND_DOWN, Decimal, getcontext

getcontext().prec = 120

HERE = pathlib.Path(__file__).resolve().parent
DEFAULT_SCHEMAS = HERE.parent / "스키마"
SPEC_MAJOR, SPEC_MINOR = 1, 0

L1_TYPES = ["assets", "trades", "krw_transfers", "asset_transfers", "other_changes", "balances"]
L2_TYPES = ["tax_statement", "annual_summary", "opening_holdings"]
EVENT_TYPES = ["trades", "krw_transfers", "asset_transfers", "other_changes"]
BASE_AS_OF = "2029-01-01T00:00:00.000+09:00"
KRW = "KRW"
BUNDLE = "(묶음)"
D5_LAST = 20                      # 이 판의 부속서 D.5 사항 번호는 1~20이다.
MAX_ROWS = 100000                 # 규격 한도: 파일당 데이터 행(6.3)
MAX_FILE_BYTES = 256 << 20        # 규격 한도: 파일당 바이트(매니페스트 files[].bytes의 최댓값)
MAX_MANIFEST_BYTES = 2 << 20      # 규격 한도: 매니페스트(7.6)
MAX_TOTAL_ROWS = 2000000          # 이 검증기의 처리 한도
MAX_TOTAL_BYTES = 4 << 30         # 이 검증기의 처리 한도
MAX_ZIP_RATIO = 200               # 이 검증기의 처리 한도: 항목의 압축률(ZIP_RATIO_FLOOR보다 큰 항목만 본다)
ZIP_RATIO_FLOOR = 1 << 20
MAX_LINE_BYTES = 1 << 20          # 부속서 A의 형식으로는 이보다 긴 행이 나올 수 없다
CHUNK_BYTES = 1 << 20
MAX_ITEMS_PER_KIND = 50
EIGHT = Decimal("0.00000001")
ZERO = Decimal(0)

FILE_RE = re.compile(r"(assets|trades|krw_transfers|asset_transfers|other_changes|balances|tax_statement|annual_summary|opening_holdings)(?:\.([0-9]{4}))?\.csv")
FIELD_RE = re.compile(r'"((?:[^"]|"")*)"|([^",]*)')
SIGNED_DECIMAL_RE = re.compile(r"-?(0|[1-9][0-9]{0,29})(\.[0-9]{1,30})?")
TEXT_FIRST_BAD_RE = re.compile("[=+\\-@＝＋－＠\t\r\n  　  ]")
PRIOR_SYMBOLS_RE = re.compile(r"[^;@\s]+@[0-9]{4}-[0-9]{2}-[0-9]{2}(;[^;@\s]+@[0-9]{4}-[0-9]{2}-[0-9]{2})*")
CONTROL_ASCII_RE = re.compile(r"[\x00-\x1f\x7f]")
BARE_NEWLINE_RE = re.compile(r"(?<!\r)\n|\r(?!\n)")
SAFE_KEY_RE = re.compile(r"[A-Za-z0-9_-]+")
HEX_TXID_RE = re.compile(r"(0[xX])?[0-9A-Fa-f]+")
# 파일 구성 규칙(6.2, 6.3)을 어긴 매니페스트 항목은 F6이 아니라 F1로 알린다.
FILE_RULE_RE = re.compile(r"manifest\.files\[[0-9]+\]\.((rows|bytes): [0-9]+ 이하여야 한다|path: 형식이 맞지 않는다)")
LOCAL_HEADER = struct.Struct("<4s2B4HL2L2H")
SOURCE_FILE = {"체결": "trades", "원화입출금": "krw_transfers", "가상자산입출금": "asset_transfers", "잔고변동": "other_changes"}
ID_COLUMN = {"trades": "체결ID", "krw_transfers": "원화입출금ID", "asset_transfers": "입출금ID", "other_changes": "변동ID", "tax_statement": "명세ID"}
TIME_COLUMN = {"trades": "체결일시", "krw_transfers": "완료일시", "asset_transfers": "완료일시", "other_changes": "반영일시", "tax_statement": "거래일시"}
TRANSFER_CODE = {"출금": "06", "입금": "07", "상속출금": "08", "상속입금": "09"}
DIRECTION = {"01": -1, "02": 1, "03": -1, "04": 1, "05": 0, "06": -1, "07": 1, "08": -1, "09": 1, "99": 1}
REVERSAL_KINDS = {"입금취소": ("입금", "상속입금"), "출금반환": ("출금", "상속출금")}
# 표 1이 거래명세 행을 정한 변동유형. 그 밖의 변동유형은 제공자 분류를 따른다(부속서 D.5 8)).
RULED_CHANGES = ("스테이킹보상", "에어드랍", "하드포크", "대여대가", "수수료")
# 길이를 제한해 긴 문자열에서 시간이 제곱으로 늘지 않게 한다(매니페스트의 x- 값은 2 MiB까지 될 수 있다).
EMAIL_RE = re.compile(r"[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,255}\.[A-Za-z]{2,}")
PII_PATTERNS = [
    ("주민등록번호", re.compile(r"(?<![0-9])[0-9]{6}-?[1-8][0-9]{6}(?![0-9])")),
    ("전화번호", re.compile(r"(?<![0-9])01[016789]-?[0-9]{3,4}-?[0-9]{4}(?![0-9])")),
    ("이메일", EMAIL_RE),
    ("가상자산주소", re.compile(r"(?<![A-Za-z0-9])(0x[0-9a-fA-F]{40}|bc1[0-9a-z]{25,90}|[13][1-9A-HJ-NP-Za-km-z]{25,34})(?![A-Za-z0-9])")),
    ("계좌번호", re.compile(r"(?<![0-9])(?!(?:19|20)[0-9]{2}-[01][0-9]-[0-3][0-9](?![0-9]))[0-9]{2,6}-[0-9]{2,6}-[0-9]{2,8}(?![0-9])")),
]
# 식별자·TXID·원거래 칸은 형식상 숫자와 붙임표가 흔하므로 붙임표를 넣은 꼴과 이메일만 찾는다.
ID_PII_PATTERNS = [
    ("주민등록번호", re.compile(r"(?<![0-9])[0-9]{6}-[1-8][0-9]{6}(?![0-9])")),
    ("전화번호", re.compile(r"(?<![0-9])01[016789]-[0-9]{3,4}-[0-9]{4}(?![0-9])")),
    ("이메일", EMAIL_RE),
]
ID_DOMAINS = {"식별자", "명세ID", "TXID", "원거래"}
UNSAFE_CATEGORIES = frozenset(("Cc", "Cf", "Cs", "Zl", "Zp"))
# 연간 집계 열과, 그 열의 계산이 부속서 D.5의 어느 사항에 걸리는지(1절의 표).
A2_GATES = {
    "대여수량": (6, 10, 19), "대여가액": (6, 10, 19), "대여수수료": (6, 10, 19),
    "양도등수량": (8, 10, 19), "양도등가액": (8, 10, 19), "양도등수수료": (8, 10, 19), "감소수량": (8, 10, 19),
    "기타증가수량": (8, 14, 10, 19), "기타감소수량": (8, 14, 10, 19),
    "기초재고수량": (14, 10, 19),
}


class StopValidation(Exception):
    """검증을 이어 갈 수 없을 때 쓴다(읽을 수 없는 입력 등)."""


class ResourceLimit(StopValidation):
    """이 검증기의 처리 한도를 넘었을 때 쓴다. 자료 묶음이 규격에 맞지 않는다는 뜻이 아니다."""


def shown(value):
    """화면 표시를 어지럽히는 글자(Cc, Cf, Cs, Zl, Zp)를 <U+XXXX>로 바꾼다. 목록과 객체는 안의 문자열을 바꾼다."""
    if isinstance(value, str):
        if value.isascii() and value.isprintable():
            return value
        return "".join(f"<U+{ord(ch):04X}>" if unicodedata.category(ch) in UNSAFE_CATEGORIES else ch for ch in value)
    if isinstance(value, list):
        return [shown(v) for v in value]
    if isinstance(value, dict):
        return {shown(k): shown(v) for k, v in value.items()}
    return value


def q(value):
    """신뢰할 수 없는 값을 따옴표로 감싸 보인다. 제어 문자 등은 JSON 이스케이프가 아니라 <U+XXXX>로 바꾼다."""
    return json.dumps(shown(value), ensure_ascii=False)


class Report:
    def __init__(self):
        self.items = []
        self.counts = defaultdict(int)

    def add(self, level, code, message, file=None, row=None):
        key = (level, code, file)
        self.counts[key] += 1
        if self.counts[key] > MAX_ITEMS_PER_KIND:
            return
        self.items.append({"level": level, "code": code, "file": file, "row": row, "message": message})

    def error(self, code, message, file=None, row=None):
        self.add("오류", code, message, file, row)

    def warn(self, code, message, file=None, row=None):
        self.add("경고", code, message, file, row)

    def stop(self, message):
        self.add("검증불가", "X", message, BUNDLE)

    def finish(self):
        for (level, code, file), count in sorted(self.counts.items(), key=lambda kv: str(kv[0])):
            if count > MAX_ITEMS_PER_KIND:
                self.items.append({"level": level, "code": code, "file": file, "row": None,
                                   "message": f"같은 종류의 {level} {count - MAX_ITEMS_PER_KIND}건은 표시하지 않았다"})

    def total(self, level):
        return sum(count for (lv, _, _), count in self.counts.items() if lv == level)

    def has_errors(self, prefix=None):
        return any(count and lv == "오류" and (prefix is None or code.startswith(prefix))
                   for (lv, code, _), count in self.counts.items())


def gate(pkg, rep, items, code, message, file=None, row=None, level="오류"):
    """부속서 D.5의 사항에 걸린 검사를 알린다.

    제공자가 그 사항을 매니페스트 references.ntsFilingDifferences에 적었으면(9.1) 원래 코드 대신 T8 경고로 알린다.
    """
    hit = sorted(set(items) & pkg.declared)
    if hit:
        rep.warn("T8", f"({', '.join(f'D.5-{n}' for n in hit)} 제출 차이) {message}", file, row)
    else:
        rep.add(level, code, message, file, row)


def D(text):
    return Decimal(text)


def dz(text):
    return Decimal(text) if text else ZERO


def trunc8(value):
    return value.quantize(EIGHT, rounding=ROUND_DOWN)


def floor_won(value):
    return value.quantize(Decimal(1), rounding=ROUND_DOWN)


def fmt(value):
    return format(value, "f")


def last_place(text):
    """적힌 십진수의 마지막 자리 한 단위."""
    return Decimal(1).scaleb(-len(text.partition(".")[2]))


def parse_time(text):
    return dt.datetime.fromisoformat(text)


def same_decimal(a, b):
    """두 칸이 모두 비었거나 같은 수이다."""
    if not a or not b:
        return not a and not b
    return D(a) == D(b)


def load_json(path):
    return json.loads(path.read_text(encoding="utf-8"))


# ---------------------------------------------------------------- JSON Schema(부분 구현)

def is_number(x):
    return isinstance(x, (int, float)) and not isinstance(x, bool)


JS_TYPES = {
    "object": lambda x: isinstance(x, dict),
    "array": lambda x: isinstance(x, list),
    "string": lambda x: isinstance(x, str),
    "integer": lambda x: (isinstance(x, int) and not isinstance(x, bool)) or (isinstance(x, float) and x.is_integer()),
    "number": is_number,
    "boolean": lambda x: isinstance(x, bool),
    "null": lambda x: x is None,
}


def json_equal(a, b):
    """JSON Schema의 같음. true와 1은 다르고 1.0과 1은 같다."""
    if isinstance(a, bool) or isinstance(b, bool):
        return isinstance(a, bool) and isinstance(b, bool) and a == b
    if isinstance(a, list) and isinstance(b, list):
        return len(a) == len(b) and all(json_equal(x, y) for x, y in zip(a, b))
    if isinstance(a, dict) and isinstance(b, dict):
        return a.keys() == b.keys() and all(json_equal(a[k], b[k]) for k in a)
    if isinstance(a, (list, dict)) or isinstance(b, (list, dict)):
        return False
    return a == b


def json_key(x):
    """uniqueItems 비교용 키. json_equal과 같은 기준이다."""
    if isinstance(x, bool):
        return ("b", x)
    if is_number(x):
        return ("n", x)
    if isinstance(x, str):
        return ("s", x)
    if isinstance(x, list):
        return ("l", tuple(json_key(v) for v in x))
    if isinstance(x, dict):
        return ("d", frozenset((k, json_key(v)) for k, v in x.items()))
    return ("z",)


@functools.lru_cache(maxsize=None)
def js_regex(pattern):
    """ECMA-262의 $는 문자열 끝에서만 맞는다. Python의 $는 끝 줄바꿈 앞에서도 맞으므로 맨 끝의 $만 \\Z로 바꾼다."""
    if pattern.endswith("$"):
        body = pattern[:-1]
        if (len(body) - len(body.rstrip("\\"))) % 2 == 0:
            pattern = body + r"\Z"
    return re.compile(pattern)


def js_child(path, key):
    return f"{path}.{key}" if SAFE_KEY_RE.fullmatch(key) else f"{path}[{q(key)}]"


def js_ok(inst, schema, root, path):
    probe = []
    js_validate(inst, schema, root, path, probe)
    return not probe


def js_validate(inst, schema, root, path, out):
    if schema is True:
        return
    if schema is False:
        out.append(f"{path}: 이 자리에는 값을 둘 수 없다")
        return
    if "$ref" in schema:
        node = root
        for part in schema["$ref"][2:].split("/"):
            node = node[part]
        js_validate(inst, node, root, path, out)
    if "type" in schema:
        kinds = schema["type"] if isinstance(schema["type"], list) else [schema["type"]]
        if not any(JS_TYPES[k](inst) for k in kinds):
            out.append(f"{path}: {'·'.join(kinds)} 형식이어야 한다")
            return
    if "const" in schema and not json_equal(inst, schema["const"]):
        out.append(f"{path}: 허용하는 값과 다르다(허용값 {q(schema['const'])})")
    if "enum" in schema and not any(json_equal(inst, v) for v in schema["enum"]):
        out.append(f"{path}: 허용값 가운데 하나여야 한다: {q(inst)}")
    if isinstance(inst, str):
        js_string(inst, schema, path, out)
    if is_number(inst):
        if "minimum" in schema and inst < schema["minimum"]:
            out.append(f"{path}: {schema['minimum']} 이상이어야 한다")
        if "maximum" in schema and inst > schema["maximum"]:
            out.append(f"{path}: {schema['maximum']} 이하여야 한다")
    if isinstance(inst, list):
        js_array(inst, schema, root, path, out)
    if isinstance(inst, dict):
        js_object(inst, schema, root, path, out)
    js_combinators(inst, schema, root, path, out)


def js_string(inst, schema, path, out):
    if "minLength" in schema and len(inst) < schema["minLength"]:
        out.append(f"{path}: 값이 너무 짧다")
    if "maxLength" in schema and len(inst) > schema["maxLength"]:
        out.append(f"{path}: 값이 너무 길다")
    if "pattern" in schema and not js_regex(schema["pattern"]).search(inst):
        out.append(f"{path}: 형식이 맞지 않는다: {q(inst)}")


def js_array(inst, schema, root, path, out):
    if "minItems" in schema and len(inst) < schema["minItems"]:
        out.append(f"{path}: 항목이 {schema['minItems']}개 이상이어야 한다")
    if "maxItems" in schema and len(inst) > schema["maxItems"]:
        out.append(f"{path}: 항목이 {schema['maxItems']}개 이하여야 한다")
    if schema.get("uniqueItems") and len({json_key(x) for x in inst}) != len(inst):
        out.append(f"{path}: 같은 항목이 두 번 이상 있다")
    if "items" in schema:
        for i, item in enumerate(inst):
            js_validate(item, schema["items"], root, f"{path}[{i}]", out)


def js_object(inst, schema, root, path, out):
    for key in schema.get("required", []):
        if key not in inst:
            out.append(f"{path}: 필수 키가 없다({key})")
    props = schema.get("properties", {})
    pattern_props = schema.get("patternProperties", {})
    for key, value in inst.items():
        matched = False
        if key in props:
            js_validate(value, props[key], root, js_child(path, key), out)
            matched = True
        for pattern, sub in pattern_props.items():
            if js_regex(pattern).search(key):
                js_validate(value, sub, root, js_child(path, key), out)
                matched = True
        if not matched and schema.get("additionalProperties") is False:
            out.append(f"{path}: 정의되지 않은 키가 있다: {q(key)}")


def js_combinators(inst, schema, root, path, out):
    for sub in schema.get("allOf", []):
        js_validate(inst, sub, root, path, out)
    if "anyOf" in schema and not any(js_ok(inst, sub, root, path) for sub in schema["anyOf"]):
        out.append(f"{path}: 허용하는 형식 가운데 어느 것에도 맞지 않는다")
    if "oneOf" in schema:
        n = sum(1 for sub in schema["oneOf"] if js_ok(inst, sub, root, path))
        if n != 1:
            out.append(f"{path}: 허용하는 형식 가운데 정확히 하나에 맞아야 한다(맞는 형식 {n}개)")
    if "not" in schema and js_ok(inst, schema["not"], root, path):
        out.append(f"{path}: 함께 둘 수 없는 키나 값이 있다")
    if "if" in schema:
        if js_ok(inst, schema["if"], root, path):
            if "then" in schema:
                js_validate(inst, schema["then"], root, path, out)
        elif "else" in schema:
            js_validate(inst, schema["else"], root, path, out)


# ---------------------------------------------------------------- 묶음 읽기

def has_zip64(extra):
    pos = 0
    while pos + 4 <= len(extra):
        tag, length = struct.unpack_from("<HH", extra, pos)
        if tag == 0x0001:
            return True
        pos += 4 + length
    return False


def check_zip_layout(path, archive, rep):
    """ZIP의 모든 바이트가 중앙 디렉터리가 가리키는 항목에 속하고 로컬 헤더가 중앙 디렉터리와 맞는지 본다(6.4).

    로컬 헤더가 없거나 이름이 다른 항목의 이름을 돌려준다. 그 항목은 읽지 않는다.
    """
    bad = set()
    expected = 0
    try:
        with open(path, "rb") as fh:
            size = fh.seek(0, 2)
            for info in sorted(archive.infolist(), key=lambda x: x.header_offset):
                if expected is not None and info.header_offset != expected:
                    rep.error("F1", f"ZIP 항목 앞이나 사이에 중앙 디렉터리가 가리키지 않는 바이트가 있거나 항목이 겹친다: {q(info.filename)}", BUNDLE)
                expected, ok = local_entry_end(fh, info, rep)
                if not ok:
                    bad.add(info.filename)
            if expected is not None and expected != archive.start_dir:
                rep.error("F1", "마지막 ZIP 항목과 중앙 디렉터리 사이에 다른 바이트가 있다", BUNDLE)
            if not archive.comment:
                fh.seek(max(0, size - 22))
                tail = fh.read(22)
                if len(tail) != 22 or tail[:4] != b"PK\x05\x06" or tail[20:22] != b"\x00\x00":
                    rep.error("F1", "ZIP 파일이 중앙 디렉터리 끝 레코드로 끝나지 않는다(뒤에 덧붙인 바이트가 있다)", BUNDLE)
    except OSError as exc:
        raise StopValidation(f"ZIP 파일을 읽을 수 없다: {exc}")
    return bad


def local_entry_end(fh, info, rep):
    """로컬 헤더를 읽어 이 항목이 끝나는 위치와 로컬 헤더가 맞는지를 돌려준다. 로컬 헤더가 없으면 위치는 None."""
    fh.seek(info.header_offset)
    head = fh.read(LOCAL_HEADER.size)
    if len(head) != LOCAL_HEADER.size or head[:4] != b"PK\x03\x04":
        rep.error("F1", f"ZIP 항목의 로컬 헤더가 없다: {q(info.filename)}", BUNDLE)
        return None, False
    fields = LOCAL_HEADER.unpack(head)
    flags, name_len, extra_len = fields[3], fields[10], fields[11]
    name = fh.read(name_len)
    extra = fh.read(extra_len)
    try:
        local_name = name.decode("utf-8" if flags & 0x800 else "cp437")
    except UnicodeDecodeError:
        local_name = None
    ok = local_name == info.orig_filename
    if not ok:
        rep.error("F1", f"ZIP 항목의 로컬 헤더 이름이 중앙 디렉터리의 이름과 다르다: {q(info.filename)}", BUNDLE)
    end = info.header_offset + LOCAL_HEADER.size + name_len + extra_len + info.compress_size
    if flags & 0x08:
        fh.seek(end)
        signed = fh.read(4) == b"PK\x07\x08"
        end += (4 if signed else 0) + 4 + (16 if has_zip64(extra) else 8)
    return end, ok


def zip_folder_entry_ok(info):
    """__MACOSX/ 폴더 항목이 넘겨도 되는 꼴이다(6.4): 내용이 없는 폴더 항목이고 암호화와 압축 방식 규칙을 지킨다."""
    return (stat.S_IFMT(info.external_attr >> 16) in (0, stat.S_IFDIR) and info.file_size == 0 and not info.flag_bits & 0x1
            and info.compress_type in (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED))


def zip_member_problem(info):
    """ZIP 파일 항목이 6.4에 맞지 않는 까닭(특수 항목, 암호화, 압축 방식). 맞으면 None."""
    if stat.S_IFMT(info.external_attr >> 16) not in (0, stat.S_IFREG):
        return "ZIP 항목은 일반 파일이어야 한다(심볼릭 링크나 특수 파일은 넣을 수 없다)"
    if info.flag_bits & 0x1:
        return "암호화한 ZIP 항목은 넣을 수 없다"
    if info.compress_type not in (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED):
        return "ZIP 항목은 저장 또는 Deflate 방식이어야 한다"
    return None


class Source:
    """묶음 폴더나 ZIP에서 파일을 크기 한도 안에서 읽는다."""

    def __init__(self, target, rep):
        self.rep = rep
        self.path = pathlib.Path(target)
        self.entries = {}
        self.hidden = []
        self.unreadable = set()
        self.read_total = 0
        self.zip = None
        if self.path.is_symlink():
            raise StopValidation("묶음 경로가 심볼릭 링크이다")
        if self.path.is_dir():
            self.kind = "dir"
            self.scan_dir()
        elif self.path.is_file() and self.path.suffix.lower() == ".zip":
            self.kind = "zip"
            self.scan_zip()
        else:
            raise StopValidation(f"묶음 폴더나 .zip 파일이 아니다: {q(str(target))}")

    def scan_dir(self):
        rep = self.rep
        for child in sorted(self.path.iterdir()):
            name = child.name
            if name == ".DS_Store" and not child.is_symlink() and child.is_file():
                self.hidden.append((name, None))
                continue
            if name == "__MACOSX" and not child.is_symlink() and child.is_dir():
                subs = sorted(child.iterdir())
                # __MACOSX 폴더 자체도 다시 압축하며 생기는 항목이므로 넘긴다(6.4).
                self.hidden.append((name, None))
                for sub in subs:
                    if sub.name.startswith("._") and not sub.is_symlink() and sub.is_file():
                        self.hidden.append((f"__MACOSX/{sub.name}", sub.name[2:]))
                    else:
                        rep.error("F1", f"__MACOSX 폴더에 넣을 수 없는 항목이 있다: {q('__MACOSX/' + sub.name)}", BUNDLE)
                continue
            if name.startswith("."):
                rep.error("F1", f"이름이 점으로 시작하는 항목은 넣을 수 없다: {q(name)}", BUNDLE)
            elif child.is_symlink():
                rep.error("F1", f"심볼릭 링크는 넣을 수 없다: {q(name)}", BUNDLE)
                self.unreadable.add(name)
            elif child.is_dir():
                rep.error("F1", f"묶음 안에 폴더를 둘 수 없다: {q(name)}", BUNDLE)
            elif not child.is_file():
                rep.error("F1", f"일반 파일이 아닌 항목은 넣을 수 없다: {q(name)}", BUNDLE)
                self.unreadable.add(name)
            else:
                self.entries[name] = child

    def scan_zip(self):
        rep = self.rep
        try:
            self.zip = zipfile.ZipFile(self.path)
        except (zipfile.BadZipFile, OSError, ValueError, struct.error) as exc:
            raise StopValidation(f"ZIP 파일을 열 수 없다: {exc}")
        if self.zip.comment:
            rep.error("F1", "ZIP 파일에 주석을 넣어서는 안 된다", BUNDLE)
        bad = check_zip_layout(self.path, self.zip, rep)
        for info in self.zip.infolist():
            name = info.filename
            if info.comment:
                rep.error("F1", f"ZIP 항목에 주석을 넣어서는 안 된다: {q(info.orig_filename)}", BUNDLE)
            if name in bad:
                self.unreadable.add(name)
                continue
            if info.orig_filename != name:
                # zipfile은 이름을 NUL 앞에서 자른다. 다른 해석기는 다른 이름으로 읽으므로 그 항목을 읽지 않는다.
                rep.error("F1", f"ZIP 항목 이름에 NUL 문자가 있다: {q(info.orig_filename)}", BUNDLE)
                continue
            problem = None if name.endswith("/") else zip_member_problem(info)
            if problem:
                # 넘겨도 되는 운영체제 항목(.DS_Store, __MACOSX/._)도 일반 파일이어야 한다(6.4).
                rep.error("F1", f"{problem}: {q(name)}", BUNDLE)
                self.unreadable.add(name)
            elif name == ".DS_Store":
                self.hidden.append((name, None))
            elif name.startswith("__MACOSX/._") and "/" not in name[len("__MACOSX/"):]:
                self.hidden.append((name, name[len("__MACOSX/._"):]))
            elif name == "__MACOSX/" and zip_folder_entry_ok(info):
                # macOS가 다시 압축하며 넣는 내용 없는 폴더 항목이다(6.4).
                self.hidden.append((name, None))
            elif name.endswith("/"):
                rep.error("F1", f"ZIP 항목은 최상위 파일이어야 한다(폴더를 둘 수 없다): {q(name)}", BUNDLE)
            elif name.startswith(".") or name.startswith("__MACOSX"):
                rep.error("F1", f"이름이 점으로 시작하거나 __MACOSX 아래에 있는 항목은 넣을 수 없다: {q(name)}", BUNDLE)
            elif "/" in name or "\\" in name:
                rep.error("F1", f"ZIP 항목은 최상위 파일이어야 한다(폴더를 둘 수 없다): {q(name)}", BUNDLE)
            elif name in self.entries:
                rep.error("F1", f"ZIP에 같은 이름의 항목이 두 번 있다: {q(name)}", BUNDLE)
            else:
                self.entries[name] = info

    def classify_hidden(self, listed):
        """운영체제 항목을 매니페스트에 맞춰 나눈다. 최상위 .DS_Store, __MACOSX 폴더와 그 안의
        ._manifest.json, ._<매니페스트에 적은 파일> 항목만 넘어간다(6.4)."""
        allowed = set(listed) | {"manifest.json"}
        for name, target in self.hidden:
            if target is None or target in allowed:
                self.rep.warn("P2", f"다시 압축하며 생긴 운영체제 항목을 읽지 않고 넘겼다(6.4): {q(name)}", BUNDLE)
            else:
                self.rep.error("F1", f"매니페스트에 없는 파일의 __MACOSX 항목은 넣을 수 없다: {q(name)}", BUNDLE)

    def names(self):
        return list(self.entries)

    def size(self, name):
        entry = self.entries[name]
        return entry.stat().st_size if self.kind == "dir" else entry.file_size

    def check_ratio(self, name):
        """압축을 풀기 전에 항목의 압축률을 본다. 규격의 요구사항이 아니라 이 검증기의 처리 한도이다(10.5)."""
        if self.kind == "zip":
            info = self.entries[name]
            if info.file_size > ZIP_RATIO_FLOOR and info.file_size > MAX_ZIP_RATIO * max(info.compress_size, 1):
                raise ResourceLimit(f"압축률이 {MAX_ZIP_RATIO}배를 넘는 ZIP 항목이다: {q(name)}")

    def stream(self, name, limit):
        """limit 바이트까지 조각으로 읽는다. 파일이 더 길면 limit + 1 바이트째에서 멈춘다."""
        entry = self.entries[name]
        try:
            handle = entry.open("rb") if self.kind == "dir" else self.zip.open(entry)
            with handle:
                left = limit + 1
                while left > 0:
                    chunk = handle.read(min(CHUNK_BYTES, left))
                    if not chunk:
                        break
                    left -= len(chunk)
                    self.read_total += len(chunk)
                    if self.read_total > MAX_TOTAL_BYTES:
                        raise ResourceLimit(f"묶음 전체 크기가 {MAX_TOTAL_BYTES >> 30} GiB를 넘는다")
                    yield chunk
        except (zipfile.BadZipFile, OSError, EOFError, RuntimeError, zlib.error) as exc:
            raise StopValidation(f"파일을 읽을 수 없다({q(name)}): {exc}")

    def read_small(self, name, limit):
        """limit 바이트까지 읽는다. 더 길면 None을 돌려준다."""
        if self.size(name) > limit:
            return None
        data = b"".join(self.stream(name, limit))
        return None if len(data) > limit else data


def no_duplicate_keys(pairs):
    seen = {}
    for key, value in pairs:
        if key in seen:
            raise ValueError(f"한 객체 안에 같은 키가 두 번 있다: {q(key)}")
        seen[key] = value
    return seen


def reject_constant(name):
    raise ValueError(f"JSON에 쓸 수 없는 값이 있다: {name}")


def finite_float(text):
    value = float(text)
    if not math.isfinite(value):
        raise ValueError(f"JSON 수의 범위를 넘는 값이 있다: {text}")
    return value


def check_json_string(text, path, out):
    """매니페스트 문자열(키 포함)의 7.6 규칙: NFC이고 줄바꿈 문자(7.2 f)), 제어 문자, 서식 문자, 서로게이트가 없다."""
    if text.isascii() and not CONTROL_ASCII_RE.search(text):
        return
    if has_bad_chars(text):
        out.append(f"{path}: 문자열에 줄바꿈 문자, 제어 문자, 서식 문자, 서로게이트를 넣을 수 없다(7.6)")
    elif not unicodedata.is_normalized("NFC", text):
        out.append(f"{path}: NFC로 정규화하지 않은 문자열이다(7.1)")


def manifest_strings(node, path, out):
    if isinstance(node, dict):
        for key, value in node.items():
            child = js_child(path, key)
            check_json_string(key, f"{child}(키)", out)
            manifest_strings(value, child, out)
    elif isinstance(node, list):
        for i, value in enumerate(node):
            manifest_strings(value, f"{path}[{i}]", out)
    elif isinstance(node, str):
        check_json_string(node, path, out)


def x_strings(node, path, out, inside=False):
    """x- 키 아래에 든 문자열 값을 모은다."""
    if isinstance(node, dict):
        for key, value in node.items():
            x_strings(value, js_child(path, key), out, inside or key.startswith("x-"))
    elif isinstance(node, list):
        for i, value in enumerate(node):
            x_strings(value, f"{path}[{i}]", out, inside)
    elif isinstance(node, str) and inside:
        out.append((path, node))


def manifest_pii(manifest, rep):
    """매니페스트의 자유 문자열과 x- 키의 값에서 12.1의 정보로 보이는 값을 찾는다(P4)."""
    targets = []
    provider = manifest["provider"]
    targets.append(("manifest.provider.name", provider["name"]))
    if "realNameAccountBank" in provider:
        targets.append(("manifest.provider.realNameAccountBank.name", provider["realNameAccountBank"]["name"]))
    correction = manifest.get("correction")
    if correction:
        targets.append(("manifest.correction.reason", correction["reason"]))
        for i, entry in enumerate(correction.get("changedRecords", [])):
            for j, value in enumerate(entry["ids"]):
                targets.append((f"manifest.correction.changedRecords[{i}].ids[{j}]", value))
    if "recipient" in manifest.get("delivery", {}):
        targets.append(("manifest.delivery.recipient", manifest["delivery"]["recipient"]))
    x_strings(manifest, "manifest", targets)
    for path, value in targets:
        for label, pat in PII_PATTERNS:
            if pat.search(value):
                rep.warn("P4", f"12.1의 정보로 보이는 값({label})이 있다. 개인정보를 적어서는 안 된다: {q(path)}", "manifest.json")
                break
    for i, value in enumerate(manifest.get("references", {}).get("filedInOtherPeriod", [])):
        for label, pat in ID_PII_PATTERNS:
            if pat.search(value):
                rep.warn("P4", f"12.1의 정보로 보이는 값({label})이 있다. 개인정보를 적어서는 안 된다: {q(f'manifest.references.filedInOtherPeriod[{i}]')}", "manifest.json")
                break


def manifest_times(manifest):
    out = [manifest["generatedAt"], manifest["period"]["start"], manifest["period"]["end"]] + list(manifest["balanceSnapshots"])
    brno = manifest["provider"].get("basePriceProviderBRNO")
    if isinstance(brno, list):
        out += [entry["from"] for entry in brno]
    return out


def check_manifest(src, schemas_dir, codes, rep):
    if "manifest.json" not in src.entries:
        if "manifest.json" not in src.unreadable:
            rep.error("F1", "manifest.json이 없다", BUNDLE)
        return None
    raw = src.read_small("manifest.json", MAX_MANIFEST_BYTES)
    if raw is None:
        rep.error("F6", f"manifest.json이 {MAX_MANIFEST_BYTES >> 20} MiB를 넘는다", "manifest.json")
        return None
    if raw.startswith(b"\xef\xbb\xbf"):
        rep.error("F6", "manifest.json에 BOM을 넣어서는 안 된다", "manifest.json")
        raw = raw[3:]
    try:
        manifest = json.loads(raw.decode("utf-8"), object_pairs_hook=no_duplicate_keys,
                              parse_constant=reject_constant, parse_float=finite_float)
    except (UnicodeDecodeError, ValueError, RecursionError) as exc:
        rep.error("F6", f"manifest.json을 읽을 수 없다: {exc}", "manifest.json")
        return None
    strings = []
    manifest_strings(manifest, "manifest", strings)
    for p in strings:
        rep.error("F6", p, "manifest.json")
    problems = []
    if isinstance(manifest, dict) and manifest.get("packageType") == "original" and ("supersedes" in manifest or "correction" in manifest):
        problems.append("manifest: packageType이 original이면 supersedes와 correction을 적어서는 안 된다(11.1)")
    schema = load_json(schemas_dir / "manifest.schema.json")
    js_validate(manifest, schema, schema, "manifest", problems)
    files = manifest.get("files") if isinstance(manifest, dict) else None
    limit = schema["properties"]["files"].get("maxItems")
    stop = False
    if isinstance(files, list) and limit is not None and len(files) > limit:
        # 기록 파일 수 한도는 파일 구성 규칙(6.3)이므로 F1로 알린다.
        problems.remove(f"manifest.files: 항목이 {limit}개 이하여야 한다")
        rep.error("F1", f"기록 파일이 {limit:,}개를 넘는다. 대상 기간을 나누어 여러 자료 묶음으로 만들어야 한다(6.3)", "manifest.json")
        stop = True
    for p in [p for p in problems if FILE_RULE_RE.match(p)]:
        problems.remove(p)
        rep.error("F1", f"{p}(6.2, 6.3)", "manifest.json")
        stop = True
    for p in problems:
        rep.error("F6", p, "manifest.json")
    if problems or stop:
        return None
    if not check_manifest_values(manifest, codes, rep):
        return None
    if manifest["packageType"] == "test":
        rep.warn("P1", "시험 묶음이다. 세금 계산에 쓰지 않는 것이 좋다(11.1)", "manifest.json")
    manifest_pii(manifest, rep)
    return manifest


def check_manifest_values(manifest, codes, rep):
    """스키마로 나타낼 수 없는 매니페스트 규칙. 검증을 이어 갈 수 없으면 False."""
    far = [s for s in manifest_times(manifest) if int(s[:4]) > 9998]
    if far:
        raise ResourceLimit(f"이 검증기는 연도가 9998보다 큰 일시를 다루지 못한다: {', '.join(q(s) for s in far)}")
    try:
        for s in manifest_times(manifest):
            parse_time(s)
    except ValueError as exc:
        rep.error("F6", f"있을 수 없는 일시가 있다: {exc}", "manifest.json")
        return False
    references = manifest.get("references", {})
    dates = [references["ntsAssetCodeTableDate"]] if "ntsAssetCodeTableDate" in references else []
    dates += [entry["revision"] for entry in references.get("ntsForms", [])]
    for text in dates:
        try:
            dt.date.fromisoformat(text)
        except ValueError:
            rep.error("F6", f"있을 수 없는 날짜가 있다: {q(text)}", "manifest.json")
    check_version(manifest["specificationVersion"], codes["specificationVersion"], rep)
    start, end = parse_time(manifest["period"]["start"]), parse_time(manifest["period"]["end"])
    if start >= end:
        rep.error("F6", "대상 기간의 시작 일시가 끝 일시보다 앞서야 한다", "manifest.json")
        return False
    if end > parse_time(manifest["generatedAt"]):
        rep.error("F6", "대상 기간의 끝 일시가 묶음을 만든 일시(generatedAt)보다 늦을 수 없다", "manifest.json")
    if manifest.get("supersedes") == manifest["packageId"]:
        rep.error("F6", "정정 묶음이 자기 자신을 대체할 수 없다(supersedes와 packageId가 같다)", "manifest.json")
    brno = manifest["provider"].get("basePriceProviderBRNO")
    if isinstance(brno, list):
        froms = [parse_time(entry["from"]) for entry in brno]
        if any(b <= a for a, b in zip(froms, froms[1:])):
            rep.error("F6", "provider.basePriceProviderBRNO 배열은 from의 오름차순이어야 하며 같은 from을 두 번 적을 수 없다", "manifest.json")
    items = manifest.get("references", {}).get("ntsFilingDifferences", [])
    unknown = [s for s in items if not 1 <= int(s.rsplit("-", 1)[1]) <= D5_LAST]
    if unknown:
        rep.warn("P3", f"이 판의 부속서 D.5에 없는 번호를 무시하였다: {', '.join(q(s) for s in unknown)}", "manifest.json")
    return True


def check_version(version, own, rep):
    """MAJOR가 다르면 검증할 수 없다. 판이 다르고 어느 한쪽이 초안 판이면 호환을 보장하지 않으므로(11.4) P3로 알린다."""
    core, _, pre = version.partition("-")
    own_pre = own.partition("-")[2]
    if int(core.split(".")[0]) != SPEC_MAJOR:
        raise StopValidation(f"이 검증기는 {SPEC_MAJOR}.x 판만 검증한다: {q(version)}")
    if version != own and (pre or own_pre):
        rep.warn("P3", f"초안 판이 검증기의 판과 다르다: {q(version)}(검증기 {own})", "manifest.json")


def full_years(start, end):
    s, e = parse_time(start), parse_time(end)
    years = []
    for year in range(s.year, e.year + 1):
        y0 = parse_time(f"{year:04d}-01-01T00:00:00.000+09:00")
        y1 = parse_time(f"{year + 1:04d}-01-01T00:00:00.000+09:00")
        if year >= 2029 and s <= y0 and y1 <= e:
            years.append(year)
    return years


def applicable_types(manifest):
    start, end = manifest["period"]["start"], manifest["period"]["end"]
    types = set(L1_TYPES)
    if manifest["conformance"] == 2:
        types.add("tax_statement")
        if full_years(start, end):
            types.add("annual_summary")
        if parse_time(start) <= parse_time(BASE_AS_OF) < parse_time(end):
            types.add("opening_holdings")
    return types


def required_snapshots(start, end):
    snaps = {start, end}
    s, e = parse_time(start), parse_time(end)
    for year in range(s.year, e.year + 1):
        text = f"{year:04d}-01-01T00:00:00.000+09:00"
        if s <= parse_time(text) <= e:
            snaps.add(text)
    return snaps


# ---------------------------------------------------------------- CSV 형식

def split_line(line):
    """CSV 한 행을 값 목록으로 나눈다. 따옴표 규칙에 맞지 않으면 None이다. 큰따옴표로 감싼 빈 값이 있었는지도 돌려준다."""
    if '"' not in line:
        return line.split(","), False
    out, quoted_empty = [], False
    pos, n = 0, len(line)
    while True:
        m = FIELD_RE.match(line, pos)
        if m.group(1) is not None:
            quoted_empty = quoted_empty or m.group(1) == ""
            out.append(m.group(1).replace('""', '"'))
        else:
            out.append(m.group(2))
        pos = m.end()
        if pos == n:
            return out, quoted_empty
        if line[pos] != ",":
            return None, False
        pos += 1
        if pos == n:
            out.append("")
            return out, quoted_empty


def has_bad_chars(value):
    """줄바꿈 문자(CR, LF, U+0085, U+2028, U+2029)나 Cc, Cf, Cs 범주의 글자가 있다."""
    if value.isascii():
        return CONTROL_ASCII_RE.search(value) is not None
    return any(ch in "  " or unicodedata.category(ch) in ("Cc", "Cf", "Cs") for ch in value)


field_regex = functools.lru_cache(maxsize=None)(re.compile)


def domain_ok(field, value):
    domain = field["x-domain"]
    constraints = field.get("constraints", {})
    if "enum" in constraints:
        return value in constraints["enum"], "허용값이 아니다"
    pattern = constraints.get("pattern")
    if pattern and not field_regex(pattern).fullmatch(value):
        return False, "형식이 맞지 않는다"
    if domain in ("양의십진수",) and D(value) <= 0:
        return False, "0보다 커야 한다"
    if domain == "부호십진수" and value.startswith("-") and D(value) == 0:
        return False, "0에는 부호를 붙이지 않는다"
    if domain == "일시":
        try:
            parse_time(value)
        except ValueError:
            return False, "있을 수 없는 일시이다"
    if domain == "텍스트":
        if any(unicodedata.category(ch) in ("Cc", "Cf") for ch in value):
            return False, "제어 문자나 서식 문자가 있다"
        if unicodedata.category(value[0]) == "Zs":
            return False, "첫 글자가 공백 문자(유니코드 Zs)이다(7.3)"
    return True, ""


def scan_pii(field, value, fname, index, rep):
    domain = field["x-domain"]
    patterns = PII_PATTERNS if domain == "텍스트" else ID_PII_PATTERNS if domain in ID_DOMAINS else ()
    for label, pat in patterns:
        if pat.search(value):
            rep.warn("P4", f"{field['name']} 칸에 {label}로 보이는 값이 있다. 12.1의 정보를 적어서는 안 된다", fname, index)
            return


def check_extra_value(column, value, fname, index, rep):
    """상위 MINOR 판의 모르는 뒤쪽 열 값(11.4 b)). 읽지 않더라도 글자 규칙과 개인정보는 확인한다."""
    if not value:
        return
    if has_bad_chars(value):
        rep.error("F3", f"상위 판의 열 값에 줄바꿈 문자, 제어 문자, 서식 문자를 넣을 수 없다: {q(column)}", fname, index)
        return
    if not SIGNED_DECIMAL_RE.fullmatch(value) and (TEXT_FIRST_BAD_RE.match(value) or unicodedata.category(value[0]) == "Zs"):
        rep.error("F3", f"상위 판의 열 값이 텍스트 첫 글자 규칙(7.3)에 맞지 않는다: {q(column)}", fname, index)
    for label, pat in PII_PATTERNS:
        if pat.search(value):
            rep.warn("P4", f"상위 판의 열에 {label}로 보이는 값이 있다. 12.1의 정보를 적어서는 안 된다: {q(column)}", fname, index)
            return


def decode_csv(data, fname, rep):
    """BOM, UTF-8, NFC, 줄바꿈 규칙을 확인하고 행 목록을 돌려준다. 읽을 수 없으면 None."""
    bom = data.startswith(b"\xef\xbb\xbf")
    if not bom:
        rep.error("F2", "파일이 BOM(EF BB BF)으로 시작하지 않는다", fname)
    try:
        text = data.decode("utf-8-sig" if bom else "utf-8")
    except UnicodeDecodeError as exc:
        rep.error("F2", f"UTF-8로 읽을 수 없다: {exc}", fname)
        return None
    if not unicodedata.is_normalized("NFC", text):
        rep.error("F2", "NFC로 정규화하지 않은 글자가 있다", fname)
    if BARE_NEWLINE_RE.search(text):
        rep.error("F2", "행은 CR LF로 끝나야 한다", fname)
        return None
    if not text.endswith("\r\n"):
        rep.error("F2", "마지막 행도 CR LF로 끝나야 한다", fname)
    lines = text.split("\r\n")
    if lines and lines[-1] == "":
        lines.pop()
    if not lines:
        rep.error("F2", "머리 행이 없다", fname)
        return None
    return lines


def header_extra(header, names, minor):
    """머리 행이 부속서 A와 같으면 빈 목록, 상위 MINOR 판의 뒤쪽 열이 더해졌으면 그 열 이름 목록, 다르면 None(11.4 b))."""
    if header == names:
        return []
    if header and minor > SPEC_MINOR and header[: len(names)] == names:
        return header[len(names):]
    return None


def check_unused_file(path, data, count, schema, manifest, rep):
    """넣지 않는 파일(6.2): 넣는다면 머리 행만 있어야 하고 그 머리 행도 부속서 A와 같아야 한다(10.2 F1, F2, P3)."""
    if count > 0:
        rep.error("F1", f"이 묶음에 넣어서는 안 되는 파일에 기록이 있다: {q(path)}", BUNDLE)
        return
    lines = decode_csv(data, path, rep)
    if lines is None:
        return
    if len(lines) > 1:
        rep.error("F1", f"이 묶음에 넣어서는 안 되는 파일에 기록이 있다: {q(path)}", BUNDLE)
        return
    names = [f["name"] for f in schema["fields"]]
    minor = int(manifest["specificationVersion"].split(".")[1])
    if header_extra(split_line(lines[0])[0], names, minor) is None:
        rep.error("F2", f"머리 행이 부속서 A와 다르다. 규격의 머리 행: {','.join(names)}", path)
        return
    rep.warn("P3", f"넣지 않는 파일이 머리 행만으로 들어 있다: {q(path)}", BUNDLE)


def load_part(kind, fname, data, schema, manifest, codes, rep):
    """나눈 파일 하나를 읽어 행 사전 목록으로 만든다."""
    fields = schema["fields"]
    names = [f["name"] for f in fields]
    minor = int(manifest["specificationVersion"].split(".")[1])
    change_codes = {v["code"] for v in codes["tables"]["변동유형"]["values"]}
    lines = decode_csv(data, fname, rep)
    if lines is None:
        return []
    extra_names = header_extra(split_line(lines[0])[0], names, minor)
    if extra_names is None:
        rep.error("F2", f"머리 행이 부속서 A와 다르다. 규격의 머리 행: {','.join(names)}", fname)
        return []
    if extra_names:
        rep.warn("P3", f"상위 판에서 더한 뒤쪽 열은 값을 읽지 않고 글자 규칙과 개인정보만 확인하였다: {len(extra_names)}개", fname)
    rows = []
    for index, line in enumerate(lines[1:], start=1):
        if line == "":
            rep.error("F2", "빈 행이 있다", fname, index)
            continue
        row, quoted_empty = split_line(line)
        if row is None:
            rep.error("F2", "따옴표 규칙(7.2 e))에 맞지 않는 값이 있다", fname, index)
            continue
        if quoted_empty:
            rep.error("F2", "빈 값을 큰따옴표로 감쌌다(7.2 e))", fname, index)
        if len(row) != len(names) + len(extra_names):
            rep.error("F3", f"이 행에는 값이 {len(row)}개 있다. 머리 행의 열 수({len(names) + len(extra_names)}개)와 같아야 한다", fname, index)
            continue
        record = dict(zip(names, row))
        record["_file"], record["_row"] = fname, index
        record["_bad"] = load_values(kind, record, fields, minor, change_codes, fname, index, rep)
        for column, value in zip(extra_names, row[len(names):]):
            check_extra_value(column, value, fname, index, rep)
        rows.append(record)
    return rows


def load_values(kind, record, fields, minor, change_codes, fname, index, rep):
    """한 행의 값마다 필수 여부, 글자, 형식, 개인정보를 확인한다. 형식 오류가 있으면 True."""
    bad = False
    for field in fields:
        name = field["name"]
        value = record[name]
        if value == "":
            if field["x-level"] == "M":
                rep.error("F4", f"필수 항목 {name} 칸이 비어 있다", fname, index)
                bad = True
            continue
        if has_bad_chars(value):
            rep.error("F3", f"{name} 값에 줄바꿈 문자, 제어 문자, 서식 문자를 넣을 수 없다: {q(value)}", fname, index)
            bad = True
            continue
        if kind == "other_changes" and name == "변동유형" and value not in change_codes and minor > SPEC_MINOR:
            rep.warn("P3", f"상위 판의 변동유형을 기타로 읽었다: {q(value)}", fname, index)
            record[name] = "기타"
            record["_unknown_type"] = True
            continue
        ok, why = domain_ok(field, value)
        if not ok:
            rep.error("F3", f"{name} 값 {q(value)}: {why}", fname, index)
            bad = True
        else:
            scan_pii(field, value, fname, index, rep)
    return bad


# ---------------------------------------------------------------- 묶음 구성과 형식

def fill_position(r):
    """체결의 반영 자리(일시, 장부순번). 장부순번이 없으면 0으로 본다."""
    return parse_time(r["체결일시"]), int(r["장부순번"]) if r.get("장부순번") else 0


def declared_items(manifest):
    """references.ntsFilingDifferences에 적은 이 판의 부속서 D.5 사항 번호."""
    items = set()
    for text in manifest.get("references", {}).get("ntsFilingDifferences", []):
        n = int(text.rsplit("-", 1)[1])
        if 1 <= n <= D5_LAST:
            items.add(n)
    return items


class Package:
    def __init__(self, manifest, codes):
        self.manifest = manifest
        self.start = manifest["period"]["start"]
        self.end = manifest["period"]["end"]
        self.tables = {}
        self.present = set()
        self.schemas = {}
        self.codes = codes
        self.change_rules = {v["code"]: v for v in codes["tables"]["변동유형"]["values"]}
        self.declared = declared_items(manifest)
        self.filed_elsewhere = set(manifest.get("references", {}).get("filedInOtherPeriod", []))
        self.filed_used = set()
        self.unpaid_partial = set()  # 체결 일부가 다른 기간에 있고 이 묶음의 체결에는 수수료가 없는 주문
        brno = manifest["provider"].get("basePriceProviderBRNO")
        self.brno = brno if not isinstance(brno, list) else [(parse_time(e["from"]), e["brno"]) for e in brno]
        self._cache = {}

    def rows(self, kind):
        return self.tables.get(kind, [])

    def good(self, kind):
        return [r for r in self.tables.get(kind, []) if not r["_bad"]]

    def cached(self, name, make):
        if name not in self._cache:
            self._cache[name] = make()
        return self._cache[name]

    def index(self):
        """원천 기록 네 파일의 ID별 행."""
        return self.cached("index", lambda: {kind: {r[ID_COLUMN[kind]]: r for r in self.good(kind)} for kind in EVENT_TYPES})

    def orders(self):
        """주문ID별로 2029년 1월 1일 0시 이후의 체결을 반영 순서대로 모은다."""
        def make():
            base = parse_time(BASE_AS_OF)
            out = defaultdict(list)
            for r in self.good("trades"):
                if r["주문ID"] and parse_time(r["체결일시"]) >= base:
                    out[r["주문ID"]].append(r)
            return dict(out)
        return self.cached("orders", make)

    def grouped(self):
        """주문 행(원천기록종류 주문)이 가리키는 주문의 체결ID와 그 주문ID. 이 체결들은 원천 기록 한 건으로 본다.
        부속서 D.5-2를 밝히지 않은 묶음에서는 주문 행을 쓸 수 없으므로(T1) 체결을 묶지 않는다."""
        def make():
            if 2 not in self.declared:
                return {}
            wanted = {r["원천기록ID"] for r in self.good("tax_statement") if r["원천기록종류"] == "주문"}
            return {f["체결ID"]: oid for oid in sorted(wanted) for f in self.orders().get(oid, [])}
        return self.cached("grouped", make)

    def linked_assets(self):
        """연결ID별로 그 연결ID를 쓴 잔고 변동의 자산."""
        def make():
            out = defaultdict(set)
            for x in self.good("other_changes"):
                if x["연결ID"] and x["자산"] != KRW:
                    out[x["연결ID"]].add(x["자산"])
            return out
        return self.cached("linked_assets", make)

    def order_quotes(self):
        """주문ID별 체결의 결제자산."""
        return self.cached("order_quotes", lambda: {oid: {f["결제자산"] for f in fills} for oid, fills in self.orders().items()})

    def order_positions(self):
        """묶은 주문의 기록키마다 마지막 체결의 (일시, 장부순번). 주문은 이 자리의 기록 한 건이다(9.1)."""
        def make():
            out = {}
            for oid in set(self.grouped().values()):
                out[("주문", oid)] = max(fill_position(f) for f in self.orders()[oid])
            return out
        return self.cached("order_positions", make)

    def events(self):
        return self.cached("events", lambda: event_deltas(self))

    def brno_at(self, when):
        """그 거래일시에 적용되는 provider.basePriceProviderBRNO. 적용할 값이 없으면 None."""
        if self.brno is None or isinstance(self.brno, str):
            return self.brno
        i = bisect.bisect_right([t for t, _ in self.brno], parse_time(when))
        return self.brno[i - 1][1] if i else None


def read_listed(src, path, entry, rep, minor):
    """매니페스트의 bytes, hash, rows와 맞춰 보며 파일을 한 번 읽는다. 크기가 다르면 읽지 않고 None을 돌려준다.
    줄바꿈까지 MAX_LINE_BYTES를 넘는 행이 있으면 내용을 들고 있지 않는다. 이 판의 열만으로는 그런 행이 나올 수 없으므로 F3이고,
    상위 MINOR 판이면 모르는 열 때문일 수 있으므로 이 검증기의 처리 한도로 끝낸다."""
    declared = int(entry["bytes"])  # JSON Schema의 integer는 219.0도 받는다.
    actual = src.size(path)
    if actual != declared:
        rep.error("F6", f"파일 크기가 매니페스트의 bytes와 다르다: {q(path)}({actual} ≠ {declared})", "manifest.json")
        return None, 0
    src.check_ratio(path)
    digest = hashlib.sha256()
    data = bytearray()
    crlf, last = 0, b""
    size, run, too_long = 0, 0, False
    for chunk in src.stream(path, min(declared, MAX_FILE_BYTES)):
        digest.update(chunk)
        crlf += chunk.count(b"\r\n") + (1 if last == b"\r" and chunk[:1] == b"\n" else 0)
        last = chunk[-1:]
        size += len(chunk)
        first = chunk.find(b"\n")
        # 조각 안의 행은 조각보다 길 수 없으므로 앞 조각에서 이어진 행만 재면 된다.
        longest = run + len(chunk) if first < 0 else run + first + 1
        run = run + len(chunk) if first < 0 else len(chunk) - chunk.rfind(b"\n") - 1
        if longest > MAX_LINE_BYTES and not too_long:
            too_long = True
            del data[:]  # 끝까지 해시만 계산하고 내용은 들고 있지 않는다.
        if not too_long:
            data += chunk
    if size != declared:
        rep.error("F6", f"파일 크기가 매니페스트의 bytes와 다르다: {q(path)}({size} ≠ {declared})", "manifest.json")
        return None, 0
    if "sha256:" + digest.hexdigest() != entry["hash"]:
        rep.error("F6", f"해시가 매니페스트와 다르다. 파일이 바뀌었을 수 있다: {q(path)}", "manifest.json")
    rows = max(0, crlf - 1)
    if rows != entry["rows"]:
        rep.error("F6", f"행 수가 매니페스트와 다르다: {q(path)}({rows} ≠ {entry['rows']})", "manifest.json")
    if too_long:
        if minor > SPEC_MINOR:
            raise ResourceLimit(f"한 행이 {MAX_LINE_BYTES >> 20} MiB를 넘는다(상위 판의 모르는 열일 수 있다): {q(path)}")
        rep.error("F3", f"한 행이 {MAX_LINE_BYTES >> 20} MiB를 넘는다. 부속서 A의 형식으로는 이렇게 긴 행이 나올 수 없다", path)
        return None, 0
    return data, rows


def listed_files(src, manifest, rep):
    listed = {}
    for entry in manifest["files"]:
        path = entry["path"]
        m = FILE_RE.fullmatch(path)
        if not m or m.group(1) != entry["recordType"]:
            rep.error("F1", f"파일 이름과 recordType이 맞지 않는다: {q(path)}, {q(entry['recordType'])}", "manifest.json")
            continue
        number = m.group(2)
        if "part" in entry and (number is None or int(number) != entry["part"]):
            rep.error("F6", f"part 값이 파일 이름의 번호와 맞지 않는다: {q(path)}", "manifest.json")
        if path in listed:
            rep.error("F1", f"같은 파일이 매니페스트에 두 번 적혀 있다: {q(path)}", "manifest.json")
            continue
        listed[path] = entry
    src.classify_hidden(listed)
    for name in src.names():
        if name != "manifest.json" and name not in listed:
            rep.error("F1", f"매니페스트에 없는 파일이 묶음에 있다(읽지 않았다): {q(name)}", BUNDLE)
    return listed


def check_part_numbers(kind, parts, rep):
    numbered = [p for p, _ in parts if FILE_RE.fullmatch(p).group(2)]
    if numbered and len(numbered) != len(parts):
        rep.error("F1", f"나눈 파일과 나누지 않은 파일을 함께 두어서는 안 된다: {kind}", BUNDLE)
    for i, path in enumerate(numbered, start=1):
        if FILE_RE.fullmatch(path).group(2) != f"{i:04d}":
            rep.error("F1", f"나눈 파일 번호가 0001부터 이어지지 않는다: {kind}", BUNDLE)
            break


def check_files(src, manifest, schemas_dir, codes, rep):
    pkg = Package(manifest, codes)
    listed = listed_files(src, manifest, rep)
    applicable = applicable_types(manifest)
    by_type = defaultdict(list)
    unreadable = set()
    for path, entry in sorted(listed.items()):
        if path in src.unreadable:
            unreadable.add(entry["recordType"])
            continue
        if path not in src.entries:
            rep.error("F1", f"매니페스트에 적힌 파일이 묶음에 없다: {q(path)}", BUNDLE)
            continue
        by_type[entry["recordType"]].append((path, entry))
    for kind in sorted(applicable):
        if kind not in by_type and kind not in unreadable:
            rep.error("F1", f"넣어야 하는 파일이 없다. 기록이 없어도 머리 행만 있는 파일을 넣어야 한다: {kind}.csv", BUNDLE)
    total_rows = 0
    minor = int(manifest["specificationVersion"].split(".")[1])
    for kind, parts in sorted(by_type.items()):
        check_part_numbers(kind, parts, rep)
        schema = load_json(schemas_dir / "tables" / f"{kind}.json")
        rows = []
        for path, entry in parts:
            data, count = read_listed(src, path, entry, rep, minor)
            if data is None:
                continue
            if kind not in applicable:
                check_unused_file(path, data, count, schema, manifest, rep)
                continue
            if count > MAX_ROWS:
                rep.error("F1", f"데이터 행이 {MAX_ROWS}행을 넘는다. 6.3에 따라 나누어야 한다", path)
                continue
            total_rows += count
            if total_rows > MAX_TOTAL_ROWS:
                raise ResourceLimit(f"묶음 전체 데이터 행이 {MAX_TOTAL_ROWS}행을 넘는다")
            rows.extend(load_part(kind, path, data, schema, manifest, codes, rep))
            del data
        if kind in applicable:
            pkg.schemas[kind] = schema
            pkg.present.add(kind)
            pkg.tables[kind] = rows
    return pkg


def sort_key(row, columns):
    key = []
    for c in columns:
        value = row.get(c, "")
        if c in ("장부순번",):
            key.append(int(value) if value else 0)
        elif c in ("체결일시", "완료일시", "반영일시", "거래일시", "기준시점") and value:
            key.append(parse_time(value))
        else:
            key.append(value)
    return tuple(key)


def check_keys_order_period(pkg, rep):
    start, end = parse_time(pkg.start), parse_time(pkg.end)
    for kind in pkg.present:
        schema = pkg.schemas[kind]
        keys = schema["primaryKey"]
        seen = set()
        for r in pkg.good(kind):
            key = tuple(r[k] for k in keys)
            if key in seen:
                rep.error("F5", f"기본 키 값이 두 번 나온다: {q('|'.join(key))}", r["_file"], r["_row"])
            seen.add(key)
        columns = schema["x-sort"]
        previous = None
        for r in pkg.good(kind):
            current = sort_key(r, columns)
            if previous is not None and current < previous:
                rep.error("F8", f"행이 정렬 기준({', '.join(columns)})의 오름차순이 아니다", r["_file"], r["_row"])
            previous = current
    check_ledger_sequence(pkg, rep)
    for kind in EVENT_TYPES + ["tax_statement"]:
        column = TIME_COLUMN[kind]
        for r in pkg.good(kind):
            t = parse_time(r[column])
            if not (start <= t < end):
                rep.error("F7", f"{column} 값이 대상 기간 밖이다: {r[column]}", r["_file"], r["_row"])
    declared = set(pkg.manifest["balanceSnapshots"])
    for r in pkg.good("balances"):
        if r["기준시점"] not in declared:
            rep.error("F6", f"잔고 파일의 기준시점이 매니페스트 balanceSnapshots에 없다: {r['기준시점']}", r["_file"], r["_row"])
    for s in declared:
        if not (start <= parse_time(s) <= end):
            rep.error("F7", f"기준시점이 대상 기간 밖이다: {s}", "manifest.json")


def check_ledger_sequence(pkg, rep):
    seqs = [(r.get("장부순번", ""), r) for kind in EVENT_TYPES for r in pkg.good(kind)]
    filled = [s for s, _ in seqs if s]
    if filled and len(filled) != len(seqs):
        rep.error("F8", "장부순번은 원천 기록 네 파일에 모두 적거나 모두 비워야 한다", BUNDLE)
    elif filled:
        seen = {}
        for s, r in seqs:
            if s in seen:
                rep.error("F5", f"장부순번이 두 번 나온다: {s}", r["_file"], r["_row"])
            seen[s] = r
        last = None
        for s, r in sorted(seqs, key=lambda x: int(x[0])):
            t = parse_time(r[TIME_COLUMN[file_kind(r)]])
            if last is not None and t < last:
                rep.error("F8", "장부순번 순서와 일시 순서가 맞지 않는다", r["_file"], r["_row"])
            last = t


def file_kind(row):
    return FILE_RE.fullmatch(row["_file"]).group(1)


def check_corrections(pkg, rep):
    """정정 묶음이 삭제했다고 적은 기록이 묶음에 남아 있지 않은지 본다(P5)."""
    correction = pkg.manifest.get("correction")
    if not correction:
        return
    for entry in correction.get("changedRecords", []):
        kind = entry["recordType"]
        if entry["change"] != "removed" or kind not in pkg.present:
            continue
        keys = pkg.schemas[kind]["primaryKey"]
        present = {"|".join(r[k] for k in keys) for r in pkg.rows(kind)}
        for record_id in entry["ids"]:
            if record_id in present:
                rep.warn("P5", f"정정 묶음이 삭제했다고 적은 기록이 묶음에 남아 있다: {q(record_id)}({kind})", "manifest.json")


# ---------------------------------------------------------------- 원천 기록 내용

def asset_index(pkg):
    return {r["자산ID"]: r for r in pkg.good("assets")}


def prior_symbols_ok(text):
    if not PRIOR_SYMBOLS_RE.fullmatch(text):
        return False
    try:
        for item in text.split(";"):
            dt.date.fromisoformat(item.rsplit("@", 1)[1])
    except ValueError:
        return False
    return True


def check_assets(pkg, rep):
    assets = asset_index(pkg)
    level2 = pkg.manifest["conformance"] == 2
    symbols = defaultdict(int)
    for r in pkg.good("assets"):
        symbols[r["자산심볼"]] += 1
    for r in pkg.good("assets"):
        f, i = r["_file"], r["_row"]
        if r["자산ID"] == KRW:
            rep.error("R4", "KRW는 원화의 예약값이라 자산 목록에 적어서는 안 된다", f, i)
        if level2 and not r["국세청자산코드"]:
            rep.error("R4", "적합 등급 2이면 국세청자산코드를 적어야 한다", f, i)
        if (r["국세청자산코드"] == "999999" or symbols[r["자산심볼"]] > 1) and not (r["네트워크"] and r["컨트랙트"]):
            rep.error("R4", "국세청자산코드가 999999이거나 다른 가상자산과 심볼이 같으면 네트워크와 컨트랙트를 적어야 한다", f, i)
        if r["이전심볼"] and not prior_symbols_ok(r["이전심볼"]):
            rep.error("R4", f"이전심볼은 심볼@YYYY-MM-DD를 세미콜론으로 이어 적어야 한다: {q(r['이전심볼'])}", f, i)
    for kind in pkg.present:
        if kind == "assets":
            continue
        refs = [f["name"] for f in pkg.schemas[kind]["fields"] if f["x-domain"] == "자산ID"]
        for r in pkg.good(kind):
            for col in refs:
                value = r[col]
                if value and value != KRW and value not in assets:
                    rep.error("R4", f"{col} 값이 자산 목록에 없다: {q(value)}", r["_file"], r["_row"])
    return assets


def check_trade_rows(pkg, rep):
    for r in pkg.good("trades"):
        f, i = r["_file"], r["_row"]
        if r["자산"] == r["결제자산"]:
            rep.error("R1", "자산과 결제자산이 같다", f, i)
        if r["자산"] == KRW:
            rep.error("R1", "매매 대상 자산에 KRW를 적을 수 없다(자산은 가상자산이어야 한다)", f, i)
        fee = D(r["수수료"])
        if fee > 0 and not r["수수료자산"]:
            rep.error("R1", "수수료가 0보다 크면 수수료자산을 적어야 한다", f, i)
        qty, price, amount, settled = (D(r[k]) for k in ("체결수량", "체결가격", "체결금액", "정산금액"))
        if abs(qty * price - amount) > max(amount * Decimal("0.000001"), last_place(r["체결금액"])):
            rep.warn("C4", f"체결수량 × 체결가격({fmt(qty * price)})과 체결금액({r['체결금액']})의 차이가 크다", f, i)
        if r["수수료자산"] == r["결제자산"]:
            expect = amount + fee if r["매매구분"] == "매수" else amount - fee
        else:
            expect = amount
        if abs(expect - settled) > last_place(r["정산금액"]):
            rep.warn("C3", f"체결금액과 수수료로 계산한 정산금액({fmt(expect)})과 적힌 정산금액({r['정산금액']})의 차이가 정산금액 끝자리 한 단위를 넘는다", f, i)


def check_transfer_rows(pkg, rep):
    for r in pkg.good("asset_transfers"):
        f, i = r["_file"], r["_row"]
        if r["자산"] == KRW:
            rep.error("R2", "가상자산 입출금의 자산은 가상자산이어야 한다", f, i)
        if D(r["수수료"]) > 0 and not r["수수료자산"]:
            rep.error("R2", "수수료가 0보다 크면 수수료자산을 적어야 한다", f, i)
        if r["전송경로"] == "블록체인" and not r["TXID"]:
            rep.error("R2", "전송경로가 블록체인이면 TXID를 적어야 한다", f, i)
        if r["전송경로"] == "내부" and r["TXID"]:
            rep.error("R2", "전송경로가 내부이면 TXID를 비워야 한다", f, i)
        if r["상대사업자"] and r["상대방구분"] != "다른사업자":
            rep.error("R2", "상대사업자는 상대방구분이 다른사업자일 때만 적을 수 있다", f, i)


def check_row_rules(pkg, rep):
    check_trade_rows(pkg, rep)
    check_transfer_rows(pkg, rep)
    rules = pkg.change_rules
    index = pkg.index()
    links = defaultdict(lambda: defaultdict(set))
    for r in pkg.good("other_changes"):
        f, i = r["_file"], r["_row"]
        kind = r["변동유형"]
        rule = rules[kind]
        if not r.get("_unknown_type"):
            if r["방향"] not in rule["directions"]:
                rep.error("R3", f"방향이 변동유형에 허용된 값이 아니다: {r['방향']}(변동유형 {kind}, 허용 {'·'.join(rule['directions'])})", f, i)
            if rule["assets"] == "KRW" and r["자산"] != KRW:
                rep.error("R3", f"자산은 KRW여야 한다(변동유형 {kind})", f, i)
            if rule["assets"] == "가상자산" and r["자산"] == KRW:
                rep.error("R3", f"자산은 가상자산이어야 한다(변동유형 {kind})", f, i)
            for need in rule["requires"]:
                if not r[need]:
                    rep.error("R3", f"{need} 칸을 적어야 한다(변동유형 {kind})", f, i)
            if kind in ("토큰전환", "소액전환") and r["연결ID"]:
                links[(kind, r["연결ID"])]["방향"].add(r["방향"])
        if kind == "대여대가" and r["자산"] == KRW:
            if not r["관련자산"]:
                rep.error("R3", "금전으로 받은 대여 대가에는 관련자산을 적어야 한다", f, i)
            elif r["관련자산"] == KRW:
                rep.error("R3", "관련자산은 가상자산이어야 한다", f, i)
        if D(r["수수료"]) > 0 and not r["수수료자산"]:
            rep.error("R3", "수수료가 0보다 크면 수수료자산을 적어야 한다", f, i)
        if r["원거래"]:
            check_original(rep, r, index, f, i)
    for (kind, link), info in links.items():
        if info["방향"] != {"증가", "감소"}:
            rep.error("R3", f"같은 연결ID에 증가 행과 감소 행이 모두 있어야 한다: {q(link)}(변동유형 {kind})", "other_changes.csv")


def check_original(rep, r, index, f, i):
    """원거래가 묶음에 있는지(R5), 입금취소와 출금반환이면 같은 자산의 입금·출금을 가리키는지(R3) 본다."""
    source_type, _, source_id = r["원거래"].partition(":")
    kind = SOURCE_FILE[source_type]
    original = index[kind].get(source_id)
    if original is None:
        rep.warn("R5", f"원거래가 이 묶음에 없다(앞선 기간의 기록이면 정상이다): {q(r['원거래'])}", f, i)
        return
    change = r["변동유형"]
    if change not in REVERSAL_KINDS or r.get("_unknown_type"):
        return
    wanted = REVERSAL_KINDS[change]
    if kind == "asset_transfers":
        ok, quantity = original["구분"] in wanted and original["자산"] == r["자산"], D(original["수량"])
    elif kind == "krw_transfers":
        ok, quantity = original["구분"] in wanted and r["자산"] == KRW, D(original["금액"])
    else:
        ok, quantity = False, ZERO
    need = "입금" if change == "입금취소" else "출금"
    if not ok:
        rep.error("R3", f"원거래가 같은 자산의 {need} 기록이 아니다(변동유형 {change}): {q(r['원거래'])}", f, i)
    elif D(r["수량"]) > quantity:
        rep.warn("R5", f"수량이 원거래의 수량보다 크다: {r['수량']}(원거래 {fmt(quantity)})", f, i)


def event_deltas(pkg):
    """원천 기록을 (일시, 장부순번, 자산, 증감, 기록키, 행) 목록으로 만든다(8.1의 표).

    주문 행으로 옮겨 적은 주문의 체결은 기록키를 ("주문", 주문ID) 하나로 묶는다.
    """
    grouped = pkg.grouped()
    out = []

    def add(kind, r, time_col, asset, change):
        key = (kind, r[ID_COLUMN[kind]])
        if kind == "trades" and r["체결ID"] in grouped:
            key = ("주문", grouped[r["체결ID"]])
        seq = int(r["장부순번"]) if r.get("장부순번") else None
        out.append((parse_time(r[time_col]), seq, asset, change, key, r))

    for r in pkg.good("trades"):
        qty, settled, fee = D(r["체결수량"]), D(r["정산금액"]), D(r["수수료"])
        sign = 1 if r["매매구분"] == "매수" else -1
        add("trades", r, "체결일시", r["자산"], sign * qty)
        add("trades", r, "체결일시", r["결제자산"], -sign * settled)
        if fee > 0 and r["수수료자산"] and r["수수료자산"] != r["결제자산"]:
            add("trades", r, "체결일시", r["수수료자산"], -fee)
    for r in pkg.good("krw_transfers"):
        amount, fee = D(r["금액"]), D(r["수수료"])
        add("krw_transfers", r, "완료일시", KRW, (amount if r["구분"] == "입금" else -amount) - fee)
    for r in pkg.good("asset_transfers"):
        qty, fee = D(r["수량"]), D(r["수수료"])
        incoming = r["구분"] in ("입금", "상속입금")
        add("asset_transfers", r, "완료일시", r["자산"], qty if incoming else -qty)
        if fee > 0 and r["수수료자산"]:
            add("asset_transfers", r, "완료일시", r["수수료자산"], -fee)
    for r in pkg.good("other_changes"):
        qty, fee = D(r["수량"]), D(r["수수료"])
        add("other_changes", r, "반영일시", r["자산"], qty if r["방향"] == "증가" else -qty)
        if fee > 0 and r["수수료자산"]:
            add("other_changes", r, "반영일시", r["수수료자산"], -fee)
    out.sort(key=lambda e: (e[0], e[1] if e[1] is not None else 0))
    return out


def snapshot_map(pkg):
    snaps = {s: {} for s in pkg.manifest["balanceSnapshots"]}
    for r in pkg.good("balances"):
        if r["기준시점"] in snaps:
            snaps[r["기준시점"]][r["자산"]] = D(r["수량"])
    return snaps


def check_roll_forward(pkg, rep):
    snaps = snapshot_map(pkg)
    times = sorted(snaps, key=parse_time)
    if not times:
        return
    evs = pkg.events()
    running = defaultdict(Decimal, snaps[times[0]])
    negative_start = {a for a, v in running.items() if v < 0}  # C5는 시작 잔고가 0 이상인 자산만 본다.
    reported = set()
    i = 0
    for t_text in times[1:]:
        t = parse_time(t_text)
        while i < len(evs) and evs[i][0] < t:
            # 장부순번이 없으면 같은 일시의 기록 순서를 알 수 없으므로 증가를 먼저 반영해 음수 경고를 판단한다.
            j = i
            while j < len(evs) and evs[j][0] == evs[i][0]:
                j += 1
            group = evs[i:j]
            if all(e[1] is None for e in group):
                group = sorted(group, key=lambda e: e[3] < 0)
            for _, _, asset, change, _, r in group:
                running[asset] += change
                if running[asset] < 0 and asset not in negative_start and asset not in reported:
                    rep.warn("C5", f"이 기록을 반영하면 {asset} 잔고가 0보다 작아진다. 빠진 기록이 있을 수 있다", r["_file"], r["_row"])
                    reported.add(asset)
            i = j
        expected = snaps[t_text]
        for asset in sorted(set(running) | set(expected)):
            if running.get(asset, ZERO) != expected.get(asset, ZERO):
                rep.error("C1", f"{asset}: 앞 기준시점 잔고와 그 뒤 원천 기록의 증감을 더한 값({fmt(running.get(asset, ZERO))})이 {t_text} 잔고({fmt(expected.get(asset, ZERO))})와 다르다", "balances.csv")
                running[asset] = expected.get(asset, ZERO)
    for need in sorted(required_snapshots(pkg.start, pkg.end)):
        if need not in snaps:
            rep.error("C2", f"balanceSnapshots에 이 기준시점의 잔고가 없다: {need}", "manifest.json")


# ---------------------------------------------------------------- 세무 명세: 행마다

def row_key(r):
    """세무 명세 행이 가리키는 원천 기록의 기록키(event_deltas와 같은 꼴)."""
    stype, sid = r["원천기록종류"], r["원천기록ID"]
    return (SOURCE_FILE[stype], sid) if stype in SOURCE_FILE else (stype, sid)


def check_statement(pkg, rep, assets):
    rows = pkg.good("tax_statement")
    by_source = defaultdict(list)
    for r in rows:
        check_row_cells(pkg, rep, r)
        check_row_valuation(pkg, rep, r)
        check_row_assets(rep, r, assets)
        check_row_balance(rep, r)
        check_row_source(pkg, rep, r)
        check_row_unit_price(rep, r)
        by_source[(r["원천기록종류"], r["원천기록ID"])].append(r)
    check_completeness(pkg, rep, by_source)
    check_statement_balances(pkg, rep, rows)
    return by_source


def no_price_allowed(r):
    """가액산정방법 시가없음을 쓸 수 있는 행: 99, 가상자산으로 받은 대여 대가의 05, 가상자산수수료 01."""
    code = r["거래유형"]
    return code == "99" or (code == "05" and bool(r["자산ID"])) or (code == "01" and r["행구분"] == "가상자산수수료")


def check_row_cells(pkg, rep, r):
    """T1: 표 2의 칸 규칙(9.2), 2029년 이후의 거래(9.1), 행구분."""
    f, i = r["_file"], r["_row"]
    code = r["거래유형"]
    money = code == "05" and not r["자산ID"]
    if parse_time(r["거래일시"]) < parse_time(BASE_AS_OF):
        rep.error("T1", "세무 명세 기록에는 2029년 1월 1일 0시 이후의 거래만 적는다(9.1)", f, i)
    if money:
        for col in ("자산코드", "자산심볼", "거래수량", "단가", "TXID"):
            if r[col]:
                rep.error("T1", f"금전으로 받은 대여 대가 행은 {col} 칸을 비워야 한다", f, i)
        if not r["관련자산"]:
            rep.error("T1", "금전으로 받은 대여 대가 행에는 관련자산을 적어야 한다", f, i)
    else:
        for col in ("자산ID", "자산코드", "자산심볼", "거래수량"):
            if not r[col]:
                rep.error("T1", f"{col} 칸이 비어 있다(거래유형 {code})", f, i)
    no_price = r["가액산정방법"] == "시가없음"
    if no_price and not no_price_allowed(r):
        rep.error("T1", "가액산정방법 시가없음은 거래유형 99, 가상자산으로 받은 대여 대가의 05, 가상자산수수료 01 행에만 쓴다", f, i)
        no_price = False
    check_amount_cells(rep, r, code, no_price, f, i)
    if code in ("01", "02", "03", "04") and r["TXID"]:
        rep.error("T1", "거래유형이 01~04이면 TXID를 비워야 한다", f, i)
    if r["행구분"] == "가상자산수수료" and code != "01":
        rep.error("T1", "행구분 가상자산수수료는 거래유형 01에만 쓴다", f, i)
    if r["행구분"] == "대여대가" and code != "99":
        rep.error("T1", "행구분 대여대가는 거래유형 99에만 쓴다", f, i)
    if r["자산ID"] == KRW or r["관련자산"] == KRW:
        rep.error("T1", "세무 명세 행의 자산ID와 관련자산은 가상자산이어야 한다", f, i)


def check_amount_cells(rep, r, code, no_price, f, i):
    """거래가액·수수료·단가 칸. 시가없음 행은 그 거래유형의 거래가액 칸과 단가를 비운다."""
    disposal = code in ("01", "03", "05")
    acquisition = code in ("02", "04", "99")
    value_col = "양도등거래가액" if disposal else "취득등거래가액" if acquisition else None
    for col, needed in (("양도등거래가액", disposal), ("취득등거래가액", acquisition)):
        if no_price and col == value_col:
            if r[col]:
                rep.error("T1", f"가액산정방법이 시가없음이면 {col} 칸을 비워야 한다", f, i)
        elif needed and not r[col]:
            rep.error("T1", f"{col} 칸에 값을 적어야 한다(거래유형 {code})", f, i)
        elif not needed and r[col]:
            rep.error("T1", f"{col} 칸을 비워야 한다(거래유형 {code})", f, i)
    if disposal and not r["양도등수수료"]:
        rep.error("T1", f"양도등수수료 칸에 값을 적어야 한다(거래유형 {code}, 없으면 0)", f, i)
    if not disposal and r["양도등수수료"]:
        rep.error("T1", f"양도등수수료 칸을 비워야 한다(거래유형 {code})", f, i)
    lending_99 = code == "99" and r["행구분"] == "대여대가"
    if acquisition and not lending_99 and not r["취득등수수료"]:
        rep.error("T1", f"취득등수수료 칸에 값을 적어야 한다(거래유형 {code}, 없으면 0)", f, i)
    if (not acquisition or lending_99) and r["취득등수수료"]:
        rep.error("T1", "이 행은 취득등수수료 칸을 비워야 한다(행구분이 대여대가인 99 행 포함)", f, i)
    if no_price and r["단가"]:
        rep.error("T1", "가액산정방법이 시가없음이면 단가 칸을 비워야 한다", f, i)
    if r["자산ID"] and code in ("01", "02", "03", "04", "05", "99") and not r["단가"] and not no_price:
        rep.error("T1", f"단가 칸에 값을 적어야 한다(거래유형 {code})", f, i)
    if (r["양도등거래가액"] or r["취득등거래가액"]) and not r["가액산정방법"]:
        rep.error("T1", "가액을 적은 행에는 가액산정방법을 적어야 한다", f, i)
    if code in ("06", "07", "08", "09") and r["가액산정방법"]:
        rep.error("T1", "거래유형이 06~09이면 가액산정방법을 비워야 한다", f, i)


def check_row_valuation(pkg, rep, r):
    """T1: 9.3의 방법별 필수 칸, 기축환산·외화환산의 가액 계산, 서식 ⑦ 사업자."""
    f, i = r["_file"], r["_row"]
    method = r["가액산정방법"]
    if method in ("기축환산", "외화환산") and not r["기축자산"]:
        rep.error("T1", f"기축자산을 적어야 한다(가액산정방법 {method})", f, i)
    if method == "기축환산":
        if not r["기축자산원화가격"] or not r["가격출처사업자번호"]:
            rep.error("T1", "가액산정방법이 기축환산이면 기축자산원화가격과 가격출처사업자번호를 적어야 한다", f, i)
        elif pkg.brno is None:
            rep.error("T1", "기축환산 행이 있으면 매니페스트에 provider.basePriceProviderBRNO를 적어야 한다", f, i)
        else:
            expected = pkg.brno_at(r["거래일시"])
            if expected is None:
                rep.error("T1", "이 거래일시에 적용할 provider.basePriceProviderBRNO가 없다", f, i)
            elif r["가격출처사업자번호"] != expected:
                rep.error("T1", f"기축환산의 가격출처사업자번호가 이 거래일시의 provider.basePriceProviderBRNO(서식 ⑦)와 다르다: {r['가격출처사업자번호']}(매니페스트 {expected})", f, i)
    if method == "외화환산":
        if not r["환율"]:
            rep.error("T1", "가액산정방법이 외화환산이면 환율을 적어야 한다", f, i)
        if not r["외화통화"]:
            rep.error("T1", "가액산정방법이 외화환산이면 외화통화를 적어야 한다", f, i)
    if method == "기타" and not r["비고"]:
        rep.error("T1", "가액산정방법이 기타이면 비고에 방법을 적어야 한다", f, i)
    # 교환거래의 두 행은 체결 검사에서 본다(check_exchange_value).
    exchange_row = r["원천기록종류"] in ("체결", "주문") and r["거래유형"] in ("03", "04") and r["행구분"] == "일반"
    rate = r["기축자산원화가격"] if method == "기축환산" else r["환율"] if method == "외화환산" else ""
    amount = r["양도등거래가액"] or r["취득등거래가액"]
    if rate and amount and r["거래수량"] and r["자산ID"] == r["기축자산"] and r["자산ID"] and not exchange_row:
        expect = trunc8(D(rate) * D(r["거래수량"]))
        if D(amount) != expect:
            basis = "기축자산원화가격" if method == "기축환산" else "환율"
            gate(pkg, rep, (3,), "T1", f"기축자산 행의 가액이 {basis} × 거래수량을 7.5 d)에 따라 버린 값과 다르다: {amount}(계산 {fmt(expect)})", f, i)


def check_row_assets(rep, r, assets):
    """T5: 행이 옮겨 적은 자산코드·자산심볼과 자산 목록(대상 기간 끝의 값)의 차이."""
    if not r["자산ID"] or r["자산ID"] not in assets:
        return
    f, i = r["_file"], r["_row"]
    reg = assets[r["자산ID"]]
    if reg["국세청자산코드"] and r["자산코드"] and reg["국세청자산코드"] != r["자산코드"]:
        rep.warn("T5", f"자산코드가 자산 목록의 국세청자산코드와 다르다. 코드가 바뀌었는지 확인한다: {r['자산코드']}(자산 목록 {reg['국세청자산코드']})", f, i)
    if r["자산심볼"] and reg["자산심볼"] != r["자산심볼"]:
        rep.warn("T5", f"자산심볼이 자산 목록의 심볼과 다르다. 심볼이 바뀌었는지 확인한다: {r['자산심볼']}(자산 목록 {reg['자산심볼']})", f, i)


def check_row_balance(rep, r):
    """T2: 거래후잔고 산식(표 2)."""
    if not (r["거래전잔고"] and r["거래후잔고"]):
        return
    code = r["거래유형"]
    before, after = D(r["거래전잔고"]), D(r["거래후잔고"])
    expect = before if code == "05" and not r["자산ID"] else before + DIRECTION[code] * dz(r["거래수량"])
    if expect != after:
        rep.error("T2", f"거래후잔고({r['거래후잔고']})가 거래전잔고와 거래수량으로 계산한 값({fmt(expect)})과 다르다", r["_file"], r["_row"])


def check_row_source(pkg, rep, r):
    """T3, 원천 기록과의 거래일시(T4), 주문 행(T1·T3·T5), 원화 입출금과 금전 대여 대가 행의 원천(T4)."""
    f, i = r["_file"], r["_row"]
    stype, sid = r["원천기록종류"], r["원천기록ID"]
    index = pkg.index()
    src = None
    if stype == "제공자기록":
        rep.warn("T3", f"원천 기록으로 확인할 수 없는 행이다(제공자기록 {q(sid)}). 다른 기간의 원천 기록이면 비고에 그 종류와 ID를 적는다(9.1)", f, i)
    elif stype == "주문":
        check_order_row(pkg, rep, r, f, i)
    else:
        kind = SOURCE_FILE[stype]
        src = index[kind].get(sid)
        if src is None:
            rep.error("T3", f"원천기록ID에 해당하는 원천 기록이 없다: {q(sid)}(원천기록종류 {stype})", f, i)
        elif r["거래일시"] != src[TIME_COLUMN[kind]]:
            gate(pkg, rep, (18,), "T4", f"거래일시가 원천 기록의 일시와 다르다: {r['거래일시']}(원천 기록 {src[TIME_COLUMN[kind]]})", f, i)
    check_base_asset(pkg, rep, r, src, f, i)
    if stype == "원화입출금":
        rep.error("T4", "원화 입출금으로는 세무 명세 행을 만들지 않는다(표 1)", f, i)
    elif r["거래유형"] == "05" and not r["자산ID"] and stype != "제공자기록":
        lending = src is not None and stype == "잔고변동" and src["변동유형"] == "대여대가" and src["자산"] == KRW
        if not lending and not (stype == "잔고변동" and src is None):
            rep.error("T4", "자산ID가 빈 05 행(금전으로 받은 대여 대가)의 원천 기록은 자산이 KRW인 대여대가 변동이어야 한다", f, i)


def check_base_asset(pkg, rep, r, src, f, i):
    """T1: 체결에서 나온 행의 기축자산은 그 체결의 결제자산이다(9.3 b), c), 부속서 A.8)."""
    stype = r["원천기록종류"]
    if not r["기축자산"] or stype not in ("체결", "주문"):
        return
    quotes = pkg.order_quotes().get(r["원천기록ID"]) if stype == "주문" else {src["결제자산"]} if src else None
    if quotes and r["기축자산"] not in quotes:
        rep.error("T1", f"기축자산이 그 체결의 결제자산이 아니다: {r['기축자산']}(결제자산 {', '.join(sorted(quotes))})", f, i)


def check_order_row(pkg, rep, r, f, i):
    """원천기록종류 주문: 부속서 D.5-2를 적은 경우에만 쓰며, 원천기록ID는 2029년 이후 체결의 주문ID이다."""
    sid = r["원천기록ID"]
    if 2 not in pkg.declared:
        rep.error("T1", "원천기록종류 주문은 매니페스트 references.ntsFilingDifferences에 D.5-2를 적은 경우에만 쓴다(9.1)", f, i)
    fills = pkg.orders().get(sid)
    if not fills:
        rep.error("T3", f"원천기록종류 주문의 원천기록ID에 해당하는 2029년 1월 1일 0시 이후의 체결이 없다: {q(sid)}", f, i)
    elif 2 in pkg.declared and r["거래일시"] != fills[-1]["체결일시"]:
        rep.warn("T5", f"주문 행의 거래일시는 그 주문의 마지막 체결일시로 적는 것이 좋다: {r['거래일시']}(마지막 체결 {fills[-1]['체결일시']})", f, i)


def check_row_unit_price(rep, r):
    """T7: 단가 정의. T5: 06~09 행의 단가 비움, 가상자산수수료 행의 양도등수수료 0."""
    f, i = r["_file"], r["_row"]
    if r["자산ID"] and r["단가"] and r["거래수량"]:
        amount = r["양도등거래가액"] or r["취득등거래가액"]
        if amount:
            expect = trunc8(D(amount) / D(r["거래수량"]))
            if D(r["단가"]) != expect:
                rep.warn("T7", f"단가({r['단가']})가 가액 ÷ 거래수량을 7.5 d)에 따라 버린 값({fmt(expect)})과 다르다", f, i)
    if r["거래유형"] in ("06", "07", "08", "09") and r["단가"]:
        rep.warn("T5", "거래유형 06~09에는 단가를 적지 않는 것이 이 규격의 방법이다", f, i)
    if r["행구분"] == "가상자산수수료" and r["양도등수수료"] and D(r["양도등수수료"]) != 0:
        rep.warn("T5", f"가상자산수수료 행의 양도등수수료는 0이다(9.2): {r['양도등수수료']}", f, i)


# ---------------------------------------------------------------- 세무 명세: 원천 기록마다(T4, T5)

def find_rows(rows, code, asset, kinds=None):
    if isinstance(kinds, str):
        kinds = (kinds,)
    return [r for r in rows if r["거래유형"] == code and r["자산ID"] == asset and (kinds is None or r["행구분"] in kinds)]


def expect_row(pkg, rep, rows, label, code, asset, qty, kinds, level, f, i, missing_gate=()):
    """원천 기록에 대응하는 행을 찾는다. level이 오류이면 T4, 경고이면 T5로 알린다."""
    found = find_rows(rows, code, asset, kinds)
    shown = "·".join(kinds) if isinstance(kinds, tuple) else kinds
    if not found:
        msg = f"원천 기록에 대응하는 거래명세 행이 없다: {label}(거래유형 {code}, {asset}{', ' + shown if shown else ''})"
        if level == "오류":
            gate(pkg, rep, missing_gate, "T4", msg, f, i)
        else:
            rep.warn("T5", msg, f, i)
        return None
    r = found[0]
    r["_matched"] = True
    if qty is not None:
        check_row_qty(pkg, rep, r, qty, label, level)
    return r


def check_extra_rows(pkg, rep, rows, label, level="오류", items=()):
    """표 1이 이 원천 기록에 정하지 않은 행(9.2). level이 오류이면 T4(items의 사항을 밝혔으면 T8), 경고이면 T5로 알린다."""
    for x in rows:
        if not x.get("_matched"):
            msg = f"표 1이 이 원천 기록에 정하지 않은 행이다: 거래유형 {x['거래유형']}, {x['자산ID'] or '자산 칸 비움'}({label})"
            if level == "오류":
                gate(pkg, rep, items, "T4", msg, x["_file"], x["_row"])
            else:
                rep.warn("T5", msg, x["_file"], x["_row"])


def check_row_qty(pkg, rep, r, qty, label, level="오류"):
    """행의 거래수량이 원천 기록의 수량과 같은지 본다(9.2). 다르면 T4(부속서 D.5-18을 밝혔으면 T8), 보완 행이면 T5.
    주문 행의 거래수량이 이 묶음의 체결 합계보다 크면 체결 일부가 다른 기간의 자료 묶음에 있는 주문이다(부속서 D.5-2, T8)."""
    if r["거래수량"] and D(r["거래수량"]) != qty:
        msg = f"거래수량이 원천 기록의 수량과 다르다: {r['거래수량']}(원천 기록 {fmt(qty)}, {label}, 거래유형 {r['거래유형']})"
        if level == "오류":
            items = (2, 18) if r["원천기록종류"] == "주문" and r["행구분"] == "일반" and D(r["거래수량"]) > qty else (18,)
            gate(pkg, rep, items, "T4", msg, r["_file"], r["_row"])
        else:
            rep.warn("T5", msg, r["_file"], r["_row"])


def fee_cell(r):
    return r["취득등수수료"] if r["거래유형"] in ("02", "04", "99") else r["양도등수수료"]


def fee_krw_value(fee, fee_asset, fee_row):
    """수수료의 원화 가액. 원화 수수료는 그 금액, 가상자산 수수료는 가상자산수수료 행의 가액이다. 알 수 없으면 None."""
    if fee == 0:
        return ZERO
    if fee_asset == KRW:
        return fee
    if fee_row is not None and fee_row["양도등거래가액"]:
        return D(fee_row["양도등거래가액"])
    return None


def check_fee_cells(rep, main, other, value, label):
    """T5: 수수료의 원화 가액은 표 1이 정한 행(매수는 04, 매도는 03, 원화 마켓은 그 행)에 적고 다른 행은 0이다."""
    if main is not None and value is not None:
        cell = fee_cell(main)
        if cell and D(cell) != value:
            rep.warn("T5", f"수수료 칸이 수수료의 원화 가액과 다르다: {cell}(수수료 원화 가액 {fmt(value)}, {label})", main["_file"], main["_row"])
    if other is not None:
        cell = fee_cell(other)
        if cell and D(cell) != 0:
            rep.warn("T5", f"이 행의 수수료 칸은 0이어야 한다(표 1): {cell}({label})", other["_file"], other["_row"])


def check_exchange_value(pkg, rep, row, q_row, label):
    """T1: 교환거래 행의 기축환산·외화환산(9.3 b), c)). 가액은 결제자산 쪽 행의 거래수량으로 계산한다."""
    method = row["가액산정방법"]
    if method not in ("기축환산", "외화환산"):
        return
    f, i = row["_file"], row["_row"]
    rate = row["기축자산원화가격"] if method == "기축환산" else row["환율"]
    amount = row["양도등거래가액"] or row["취득등거래가액"]
    if rate and amount and q_row is not None and q_row["거래수량"]:
        expect = trunc8(D(rate) * D(q_row["거래수량"]))
        if D(amount) != expect:
            basis = "기축자산원화가격" if method == "기축환산" else "환율"
            gate(pkg, rep, (3,), "T1", f"교환거래 행의 가액이 {basis} × 결제자산 쪽 행의 거래수량을 7.5 d)에 따라 버린 값과 다르다: {amount}(계산 {fmt(expect)}, {label})", f, i)


def trade_terms(r):
    terms = {k: r[k] for k in ("자산", "결제자산", "매매구분", "수수료자산")}
    terms.update({k: D(r[k]) for k in ("체결수량", "체결금액", "정산금액", "수수료")})
    return terms


def check_trade(pkg, rep, rows, label, t, f, i):
    """체결(또는 주문 한 건)에 대응하는 행. 원화 마켓 01·02, 가상자산 마켓 03·04와 가상자산수수료 01(표 1)."""
    x, quote, side = t["자산"], t["결제자산"], t["매매구분"]
    qty, amount, settled, fee, fee_asset = t["체결수량"], t["체결금액"], t["정산금액"], t["수수료"], t["수수료자산"]
    partial = t.get("부분", False)  # 체결 일부가 다른 기간에 있는 주문: 행의 가액과 수수료는 주문 전체의 값이다(9.1).
    if quote == KRW:
        code = "02" if side == "매수" else "01"
        main = expect_row(pkg, rep, rows, label, code, x, qty, "일반", "오류", f, i)
        if main is not None:
            value = main["취득등거래가액"] if code == "02" else main["양도등거래가액"]
            if value and D(value) != amount and not partial:
                rep.warn("T5", f"가액이 체결금액과 다르다: {value}(체결금액 {fmt(amount)}, {label})", main["_file"], main["_row"])
        fee_level, fee_main, fee_other = "경고", main, None
    else:
        quote_fee = fee if fee_asset == quote else ZERO
        q_qty = settled - quote_fee if side == "매수" else settled + quote_fee
        x_code, q_code = ("04", "03") if side == "매수" else ("03", "04")
        x_row = expect_row(pkg, rep, rows, label, x_code, x, qty, "일반", "오류", f, i)
        q_row = expect_row(pkg, rep, rows, label, q_code, quote, None, "일반", "오류", f, i)
        if q_row is not None and q_row["거래수량"] and D(q_row["거래수량"]) != q_qty and not partial:
            rep.warn("T5", f"결제자산 쪽 행의 거래수량이 정산금액과 결제자산 수수료로 계산한 값과 다르다: {q_row['거래수량']}(계산 {fmt(q_qty)}, {label})", q_row["_file"], q_row["_row"])
        for row in (x_row, q_row):
            if row is not None:
                check_exchange_value(pkg, rep, row, q_row, label)
        got, gave = (x_row, q_row) if side == "매수" else (q_row, x_row)
        if got is not None and gave is not None and got["취득등거래가액"] and gave["양도등거래가액"] and D(got["취득등거래가액"]) != D(gave["양도등거래가액"]):
            rep.warn("T5", f"교환거래의 03 행과 04 행의 원화 가액이 다르다({label})", got["_file"], got["_row"])
        fee_level = "오류" if side == "매수" else "경고"
        fee_main, fee_other = (got, gave) if side == "매수" else (gave, got)
    fee_row = None
    if fee > 0 and fee_asset and fee_asset != KRW:
        fee_row = expect_row(pkg, rep, rows, label + " 수수료", "01", fee_asset, None if partial else fee, "가상자산수수료", fee_level, f, i)
    if not partial:
        check_fee_cells(rep, fee_main, fee_other, fee_krw_value(fee, fee_asset, fee_row), label)
    check_extra_rows(pkg, rep, rows, label, items=(2, 18) if partial else ())


def check_order(pkg, rep, oid, fills, rows):
    """주문 행으로 옮겨 적은 주문(부속서 D.5-2): 모든 체결을 합친 한 건으로 본다. 일시는 마지막 체결의 일시이다."""
    last = fills[-1]
    label = f"주문 {q(oid)}"
    filed_in_other_period(pkg, rep, [f"주문:{oid}"] + [f"체결:{x['체결ID']}" for x in fills], (2, 18), rows, label, last["_file"], last["_row"])
    shapes = {(x["자산"], x["결제자산"], x["매매구분"]) for x in fills}
    # 수수료자산은 수수료가 0보다 큰 체결끼리 비교한다. 수수료 0인 체결은 합계에 더하는 것이 없고 비워도 된다(부속서 A.3).
    paid = [x for x in fills if D(x["수수료"]) > 0]
    if len(shapes) > 1 or len({x["수수료자산"] for x in paid}) > 1:
        rep.error("T4", f"같은 주문의 체결이 자산·결제자산·매매구분·수수료자산이 달라 주문 단위로 옮겨 적을 수 없다: {q(oid)}", last["_file"], last["_row"])
        return
    terms = trade_terms(last)
    if paid:
        terms["수수료자산"] = paid[0]["수수료자산"]
    for col in ("체결수량", "체결금액", "정산금액", "수수료"):
        terms[col] = sum((D(x[col]) for x in fills), ZERO)
    # 체결 합계와 같은 행이 있으면 주문이 이 묶음에서 끝난 것이다. 그 밖에 더 큰 행이 있으면 체결 일부가 다른 기간에 있다(9.1).
    mains = [D(x["거래수량"]) for x in rows if x["자산ID"] == terms["자산"] and x["행구분"] == "일반" and x["거래수량"]]
    terms["부분"] = terms["체결수량"] not in mains and any(m > terms["체결수량"] for m in mains)
    if terms["부분"] and not paid:
        pkg.unpaid_partial.add(oid)
    check_trade(pkg, rep, rows, label, terms, last["_file"], last["_row"])


def filed_in_other_period(pkg, rep, entries, items, own, label, f, i):
    """references.filedInOtherPeriod에 적은 원천 기록이면 행이 없는 것을 알리고 True를 돌려준다(9.1).
    부속서 D.5의 해당 사항을 밝혔으면 T8, 밝히지 않았으면 T4이다. 그 기록에 행이 있으면 T5이며 평소대로 검사한다."""
    listed = [e for e in entries if e in pkg.filed_elsewhere]
    if not listed:
        return False
    pkg.filed_used.update(listed)
    if own:
        rep.warn("T5", f"references.filedInOtherPeriod에 적은 기록에 거래명세 행이 있다({label})", f, i)
        return False
    hint = "" if set(items) & pkg.declared else ". 이 목록은 부속서 D.5의 해당 사항을 밝혀야 쓸 수 있다"
    gate(pkg, rep, items, "T4", f"원천 기록에 대응하는 거래명세 행이 없다: {label}(references.filedInOtherPeriod에 적은 기록{hint})", f, i)
    return True


def check_trades_complete(pkg, rep, by_source):
    base = parse_time(BASE_AS_OF)
    grouped = pkg.grouped()
    for oid in sorted(set(grouped.values())):
        check_order(pkg, rep, oid, pkg.orders()[oid], by_source.get(("주문", oid), []))
    for r in pkg.good("trades"):
        own = by_source.get(("체결", r["체결ID"]), [])
        if parse_time(r["체결일시"]) < base and not own:
            continue
        if r["체결ID"] in grouped:
            if own:
                rep.error("T4", f"같은 주문을 주문 행과 체결 행으로 함께 옮겨 적었다: {q(grouped[r['체결ID']])}(체결 {q(r['체결ID'])})", own[0]["_file"], own[0]["_row"])
            continue
        label = f"체결 {q(r['체결ID'])}"
        entries = [f"체결:{r['체결ID']}"] + ([f"주문:{r['주문ID']}"] if r["주문ID"] else [])
        if filed_in_other_period(pkg, rep, entries, (2, 18), own, label, r["_file"], r["_row"]):
            continue
        check_trade(pkg, rep, own, label, trade_terms(r), r["_file"], r["_row"])


def same_hex_txid(a, b):
    """두 TXID가 16진수 표기이고 대소문자와 0x 접두만 다르다. 다른 인코딩은 대소문자가 다르면 다른 값이다."""
    if not (HEX_TXID_RE.fullmatch(a) and HEX_TXID_RE.fullmatch(b)):
        return False

    def norm(text):
        text = text.lower()
        return text[2:] if text.startswith("0x") else text
    return norm(a) == norm(b)


def check_txid(pkg, rep, row, src, label):
    """06~09 행의 TXID. 블록체인 전송이면 원천 기록의 TXID와 같고, 내부 이전이면 비운다.
    빈 TXID는 표기 차이가 아니므로 부속서 D.5-18을 밝혀도 T4이다."""
    if src["전송경로"] == "블록체인":
        if row["TXID"] == src["TXID"]:
            return
        if not row["TXID"]:
            rep.error("T4", f"블록체인 전송의 행에 TXID가 없다({label})", row["_file"], row["_row"])
        elif same_hex_txid(row["TXID"], src["TXID"]):
            rep.warn("T5", "TXID 표기가 원천 기록과 다르다(대소문자 또는 0x)", row["_file"], row["_row"])
        else:
            gate(pkg, rep, (18,), "T4", f"TXID가 원천 기록의 TXID와 다르다({label})", row["_file"], row["_row"])
    elif row["TXID"]:
        rep.warn("T5", f"전송경로가 내부인 이전·인입 행은 TXID를 비우는 것이 이 규격의 방법이다(부속서 D.5, {label})", row["_file"], row["_row"])


def check_change_txid(pkg, rep, row, src, label):
    """잔고 변동에서 나온 05~09·99 행의 TXID(표 2). 블록체인 거래가 있으면 원천 기록의 TXID를 적고 없으면 비운다(보완, T5).
    두 칸에 모두 TXID가 있는데 대소문자와 0x 접두 말고도 다르면 T4이다(부속서 D.5-18을 밝혔으면 T8).
    06~09 행의 빈 TXID는 표기 차이가 아니므로 원천 기록에 TXID가 있으면 T4이다."""
    mine, theirs = row["TXID"], src["TXID"]
    f, i = row["_file"], row["_row"]
    if mine == theirs:
        return
    if not theirs:
        rep.warn("T5", f"원천 기록에 TXID가 없으면 행의 TXID를 비우는 것이 이 규격의 방법이다(부속서 D.5 13), {label})", f, i)
    elif not mine and row["거래유형"] in ("06", "07", "08", "09"):
        rep.error("T4", f"블록체인 전송의 행에 TXID가 없다({label})", f, i)
    elif not mine:
        rep.warn("T5", f"블록체인 거래가 있으면 원천 기록의 TXID를 적는 것이 이 규격의 방법이다(표 2, {label})", f, i)
    elif same_hex_txid(mine, theirs):
        rep.warn("T5", "TXID 표기가 원천 기록과 다르다(대소문자 또는 0x)", f, i)
    else:
        gate(pkg, rep, (18,), "T4", f"TXID가 원천 기록의 TXID와 다르다({label})", f, i)


def check_transfers_complete(pkg, rep, by_source):
    base = parse_time(BASE_AS_OF)
    for r in pkg.good("asset_transfers"):
        rows = by_source.get(("가상자산입출금", r["입출금ID"]), [])
        if parse_time(r["완료일시"]) < base and not rows:
            continue
        label = f"가상자산 입출금 {q(r['입출금ID'])}"
        f, i = r["_file"], r["_row"]
        if filed_in_other_period(pkg, rep, [f"가상자산입출금:{r['입출금ID']}"], (18,), rows, label, f, i):
            continue
        code = TRANSFER_CODE[r["구분"]]
        main = expect_row(pkg, rep, rows, label, code, r["자산"], D(r["수량"]), "일반", "오류", f, i)
        if main is not None:
            check_txid(pkg, rep, main, r, label)
        fee = D(r["수수료"])
        if fee > 0 and r["수수료자산"] and r["수수료자산"] != KRW:
            level = "오류" if code in ("06", "08") else "경고"
            expect_row(pkg, rep, rows, label + " 수수료", "01", r["수수료자산"], fee, "가상자산수수료", level, f, i)
        check_extra_rows(pkg, rep, rows, label)


def check_reward_rows(pkg, rep, r, rows, label):
    """그 밖의 잔고 변동: 스테이킹보상, 에어드랍, 하드포크(가상자산). 수수료의 원화 가액을 적을 행을 돌려준다
    (05 행이 있으면 05 행, 아니면 행구분이 일반인 99 행)."""
    f, i = r["_file"], r["_row"]
    asset, qty = r["자산"], D(r["수량"])
    lend = []
    if r["변동유형"] == "스테이킹보상":
        acq = expect_row(pkg, rep, rows, label, "99", asset, qty, ("일반", "대여대가"), "오류", f, i, missing_gate=(15,))
        lend = find_rows(rows, "05", asset)
        if lend:
            # 05 행은 제공자 분류이지만(부속서 D.5-15) 적었다면 그 거래수량도 원천 기록과 같아야 한다(9.2).
            lend[0]["_matched"] = True
            check_row_qty(pkg, rep, lend[0], qty, label)
        if acq is not None and lend:
            if acq["행구분"] != "대여대가":
                rep.warn("T5", f"스테이킹보상을 05 행과 99 행으로 적으면 99 행의 행구분은 대여대가이다({label})", acq["_file"], acq["_row"])
            if not same_decimal(lend[0]["양도등거래가액"], acq["취득등거래가액"]):
                rep.warn("T5", f"05 행과 99 행의 가액이 다르다({label})", acq["_file"], acq["_row"])
        if acq is not None and not lend and acq["행구분"] == "대여대가":
            rep.warn("T5", f"05 행 없이 99 행의 행구분을 대여대가로 적었다({label})", acq["_file"], acq["_row"])
    else:
        acq = expect_row(pkg, rep, rows, label, "99", asset, qty, "일반", "오류", f, i)
    if lend:
        return lend[0]
    return acq if acq is not None and acq["행구분"] != "대여대가" else None


def check_money_lending(rep, r, rows, label, fee_row):
    """금전으로 받은 대여 대가: 자산ID가 빈 05 행 한 행(표 1)."""
    f, i = r["_file"], r["_row"]
    money = [x for x in rows if x["거래유형"] == "05" and not x["자산ID"]]
    if not money:
        rep.error("T4", f"금전으로 받은 대여 대가에 대응하는 05 행이 없다({label})", f, i)
        return
    if len(money) > 1:
        rep.error("T4", f"금전으로 받은 대여 대가의 05 행이 두 번 이상 있다({label})", money[1]["_file"], money[1]["_row"])
    for x in money:
        x["_matched"] = True
    m = money[0]
    if m["관련자산"] != r["관련자산"]:
        rep.error("T4", f"05 행의 관련자산이 원천 기록과 다르다: {m['관련자산']}(원천 기록 {r['관련자산']}, {label})", m["_file"], m["_row"])
    if m["양도등거래가액"] and D(m["양도등거래가액"]) != D(r["수량"]):
        rep.warn("T5", f"05 행 양도등거래가액이 받은 금액과 다르다: {m['양도등거래가액']}(받은 금액 {r['수량']}, {label})", m["_file"], m["_row"])
    check_fee_cells(rep, m, None, fee_krw_value(D(r["수수료"]), r["수수료자산"], fee_row), label)


def check_classified_rows(pkg, rep, r, rows, label, fee_row):
    """표 1이 행을 정하지 않은 변동유형(제공자 분류, 부속서 D.5 8)). 행의 유무는 보지 않고, 적은 행의 자산은 이 기록의 자산,
    수수료자산, 관련자산이나 같은 연결ID로 묶은 기록의 자산이며(T4), 이 기록의 자산 행의 거래수량은 수량과 같고(T4),
    수수료의 원화 가액은 05 행이나 행구분이 일반인 99 행에 적는다(T5). 원화 증감으로는 행을 만들지 않는다(표 1, T4)."""
    if not rows:
        return
    asset, fee, fee_asset = r["자산"], D(r["수수료"]), r["수수료자산"]
    if asset == KRW:
        for x in rows:
            rep.error("T4", f"원화 증감으로는 세무 명세 행을 만들지 않는다(표 1, {label})", x["_file"], x["_row"])
        return
    own = {asset, fee_asset, r["관련자산"]} - {"", KRW}
    linked = pkg.linked_assets().get(r["연결ID"], ())
    for x in rows:
        if x["자산ID"] and x["자산ID"] not in own and x["자산ID"] not in linked:
            rep.error("T4", f"행의 자산이 원천 기록의 자산이 아니다: {x['자산ID']}({label})", x["_file"], x["_row"])
        elif x["자산ID"] == asset and x is not fee_row:
            check_row_qty(pkg, rep, x, D(r["수량"]), label)
    carriers = find_rows(rows, "05", asset) or find_rows(rows, "99", asset, "일반")
    if carriers:
        check_fee_cells(rep, carriers[0], None, fee_krw_value(fee, fee_asset, fee_row), label)


def check_changes_complete(pkg, rep, by_source):
    base = parse_time(BASE_AS_OF)
    for r in pkg.good("other_changes"):
        rows = by_source.get(("잔고변동", r["변동ID"]), [])
        if parse_time(r["반영일시"]) < base and not rows:
            continue
        label = f"잔고 변동 {q(r['변동ID'])}"
        f, i = r["_file"], r["_row"]
        if filed_in_other_period(pkg, rep, [f"잔고변동:{r['변동ID']}"], (18,), rows, label, f, i):
            continue
        kind, asset, qty = r["변동유형"], r["자산"], D(r["수량"])
        fee, fee_asset = D(r["수수료"]), r["수수료자산"]
        fee_row = None
        if fee > 0 and fee_asset and fee_asset != KRW and kind != "수수료" and rows:
            fee_row = expect_row(pkg, rep, rows, label + " 수수료", "01", fee_asset, fee, "가상자산수수료", "경고", f, i)
        if kind in ("스테이킹보상", "에어드랍", "하드포크") and asset != KRW:
            carrier = check_reward_rows(pkg, rep, r, rows, label)
            check_fee_cells(rep, carrier, None, fee_krw_value(fee, fee_asset, fee_row), label)
            check_extra_rows(pkg, rep, rows, label)
        elif kind == "대여대가" and asset != KRW:
            lend = expect_row(pkg, rep, rows, label, "05", asset, qty, "일반", "오류", f, i)
            acq = expect_row(pkg, rep, rows, label, "99", asset, qty, "대여대가", "오류", f, i)
            # 서식의 규칙이므로 오류이다. 한쪽만 시가없음(빈 가액)이어도 두 행의 가액이 다른 것이다(표 1).
            if lend is not None and acq is not None and not same_decimal(lend["양도등거래가액"], acq["취득등거래가액"]):
                rep.error("T4", f"05 행과 99 행의 가액이 다르다({label})", acq["_file"], acq["_row"])
            check_fee_cells(rep, lend, None, fee_krw_value(fee, fee_asset, fee_row), label)
            check_extra_rows(pkg, rep, rows, label)
        elif kind == "수수료" and asset != KRW:
            expect_row(pkg, rep, rows, label, "01", asset, qty, "가상자산수수료", "경고", f, i)
            check_extra_rows(pkg, rep, rows, label, level="경고")
        elif kind == "대여대가" and asset == KRW:
            check_money_lending(rep, r, rows, label, fee_row)
            check_extra_rows(pkg, rep, rows, label)
        else:
            check_classified_rows(pkg, rep, r, rows, label, fee_row)
        for x in rows:
            if x["거래유형"] in ("05", "06", "07", "08", "09", "99") and x["자산ID"]:
                check_change_txid(pkg, rep, x, r, label)


def source_assets(pkg, stype, sid):
    """행의 자산ID로 쓸 수 있는 원천 기록의 가상자산(9.2). 원천 기록이 없거나 행 구성을 제공자 분류에 맡긴 변동이면 None."""
    index = pkg.index()
    trade_cols = ("자산", "결제자산", "수수료자산")
    if stype == "주문":
        records, cols = pkg.orders().get(sid, []), trade_cols
    elif stype == "체결":
        records, cols = [index["trades"].get(sid)], trade_cols
    elif stype == "가상자산입출금":
        records, cols = [index["asset_transfers"].get(sid)], ("자산", "수수료자산")
    elif stype == "잔고변동":
        r = index["other_changes"].get(sid)
        ruled = r is not None and not r.get("_unknown_type") and r["변동유형"] in RULED_CHANGES
        records, cols = ([r] if ruled else []), ("자산", "수수료자산")
    else:
        return None
    records = [x for x in records if x is not None]
    if not records:
        return None
    return {x[c] for x in records for c in cols} - {"", KRW}


def check_row_source_assets(pkg, rep, by_source):
    """T4: 행의 자산은 그 원천 기록의 자산이어야 한다(9.2). 표 1이 행을 정하지 않은 변동유형은 연결ID로 묶은 기록의
    자산도 쓸 수 있으므로 check_classified_rows에서 본다."""
    for (stype, sid), rows in by_source.items():
        allowed = source_assets(pkg, stype, sid)
        if allowed is None:
            continue
        for x in rows:
            if x["자산ID"] and x["자산ID"] not in allowed:
                msg = f"행의 자산이 원천 기록의 자산이 아니다: {x['자산ID']}(원천기록종류 {stype}, 원천기록ID {q(sid)})"
                if stype == "주문" and sid in pkg.unpaid_partial and x["행구분"] == "가상자산수수료":
                    # 수수료를 다른 기간의 체결에서만 낸 주문은 이 묶음에서 수수료자산을 알 수 없다(표 4 D.5-2).
                    gate(pkg, rep, (2, 18), "T4", msg, x["_file"], x["_row"])
                else:
                    rep.error("T4", msg, x["_file"], x["_row"])


def check_completeness(pkg, rep, by_source):
    check_trades_complete(pkg, rep, by_source)
    check_transfers_complete(pkg, rep, by_source)
    check_changes_complete(pkg, rep, by_source)
    check_row_source_assets(pkg, rep, by_source)
    for entry in sorted(pkg.filed_elsewhere - pkg.filed_used):
        rep.warn("T5", f"references.filedInOtherPeriod에 적은 기록이 이 묶음의 2029년 이후 원천 기록에 없다: {q(entry)}", "manifest.json")


# ---------------------------------------------------------------- 세무 명세: 거래전잔고(T6)

def balance_timelines(pkg, start_values):
    """자산마다 반영 순서의 (일시, 장부순번) 목록과 누적 잔고, 기록키마다 처음 반영 직전의 잔고를 한 번에 만든다.

    주문 행으로 옮겨 적은 주문은 마지막 체결의 자리에 있는 기록 한 건이므로(9.1) 그 체결의 증감을 모두 그 자리에서 반영한다.
    그 사이의 다른 기록은 주문을 반영하기 전의 잔고를 본다.
    """
    moved = pkg.order_positions()
    per_asset = defaultdict(list)
    for t, seq, asset, change, key, _ in pkg.events():
        if key in moved:
            t, seq = moved[key]
        per_asset[asset].append((t, seq if seq is not None else 0, key, change))
    firsts, timelines = {}, {}
    for asset, items in per_asset.items():
        if moved:
            items.sort(key=lambda e: (e[0], e[1]))  # 안정 정렬이라 같은 자리의 기록은 원래 순서를 지킨다.
        running = start_values.get(asset, ZERO)
        keys_at = defaultdict(set)
        for t, seq, key, change in items:
            keys_at[t].add(key)
        points, totals = [], []
        for t, seq, key, change in items:
            if (asset, key) not in firsts:
                firsts[(asset, key)] = (running, len(keys_at[t]) > 1)
            running += change
            points.append((t, seq))
            totals.append(running)
        timelines[asset] = (points, totals)
    return firsts, timelines


def balance_before(timeline, start_value, t, seq):
    """그 일시(장부순번이 있으면 그 순번) 직전의 잔고. 장부순번 없이 같은 일시의 기록이 있으면 None."""
    points, totals = timeline
    if seq is not None:
        i = bisect.bisect_left(points, (t, seq))
    else:
        i = bisect.bisect_left(points, (t, -1))
        if i < len(points) and points[i][0] == t:
            return None
    return totals[i - 1] if i else start_value


def check_statement_balances(pkg, rep, rows):
    """거래전잔고를 맞춰 본다(T6, 경고). 원천 기록 한 건의 자산마다 첫 행은 원천 기록으로 계산한 잔고와, 뒤 행은 앞 행의 거래후잔고와 비교한다."""
    snaps = snapshot_map(pkg)
    if pkg.start not in snaps:
        return
    start_values = snaps[pkg.start]
    evs = pkg.events()
    have_seq = bool(evs) and all(e[1] is not None for e in evs)
    firsts, timelines = balance_timelines(pkg, start_values)
    index = pkg.index()
    seen = {}
    for r in rows:
        if r["원천기록종류"] == "제공자기록" or not r["거래전잔고"]:
            continue
        asset = r["자산ID"] or r["관련자산"]
        key = row_key(r)
        previous = seen.get((key, asset))
        seen[(key, asset)] = r["거래후잔고"]
        if previous is not None:
            if previous and D(previous) != D(r["거래전잔고"]):
                rep.warn("T6", f"거래전잔고({r['거래전잔고']})가 같은 원천 기록의 앞 행 거래후잔고({previous})와 다르다", r["_file"], r["_row"])
            continue
        info = firsts.get((asset, key))
        if info is not None:
            before, tied = info
            if tied and not have_seq:
                continue
            if before != D(r["거래전잔고"]):
                rep.warn("T6", f"거래전잔고({r['거래전잔고']})가 원천 기록으로 계산한 잔고({fmt(before)})와 다르다", r["_file"], r["_row"])
            continue
        if r["자산ID"]:
            continue
        # 금전으로 받은 대여 대가의 관련자산은 이 기록으로 증감하지 않는다.
        src = index[key[0]].get(key[1]) if key[0] in index else None
        seq = int(src["장부순번"]) if have_seq and src is not None and src["장부순번"] else None
        before = balance_before(timelines.get(asset, ([], [])), start_values.get(asset, ZERO), parse_time(r["거래일시"]), seq)
        if before is not None and before != D(r["거래전잔고"]):
            rep.warn("T6", f"거래전잔고({r['거래전잔고']})가 원천 기록으로 계산한 관련자산 잔고({fmt(before)})와 다르다", r["_file"], r["_row"])


# ---------------------------------------------------------------- 연간 집계와 기준일 보유분

def statement_effects(pkg, by_source):
    """(연도, 자산)마다 기타증가수량과 기타감소수량(표 3).

    원천 기록 한 건(주문 행으로 옮긴 주문은 그 체결 전체)마다 그 기록의 잔고 증감과 그 기록을 가리키는 행의
    수량 효과의 차이를 구한다. 제공자기록 행은 (연도, 자산)마다 모두 한 건으로 보며 그 증감은 0이다.
    """
    effects = defaultdict(lambda: [ZERO, ZERO])
    for t, seq, asset, change, key, _ in pkg.events():
        if asset != KRW:
            effects[(t.year, asset, key)][0] += change
    for (stype, sid), rows in by_source.items():
        for r in rows:
            if not r["자산ID"] or not r["거래수량"]:
                continue
            year = parse_time(r["거래일시"]).year
            key = ("제공자기록",) if stype == "제공자기록" else row_key(r)
            effects[(year, r["자산ID"], key)][1] += DIRECTION[r["거래유형"]] * D(r["거래수량"])
    other = defaultdict(lambda: [ZERO, ZERO])
    for (year, asset, key), (l1, stmt) in effects.items():
        diff = l1 - stmt
        if diff > 0:
            other[(year, asset)][0] += diff
        elif diff < 0:
            other[(year, asset)][1] += -diff
    return other


def aggregate(rows):
    acc = defaultdict(lambda: defaultdict(Decimal))
    for r in rows:
        code = r["거래유형"]
        a = acc[r["자산ID"] or r["관련자산"]]
        qty = dz(r["거래수량"])
        if r["가액산정방법"] == "시가없음":
            a["시가없음"] += 1
        if code in ("01", "03"):
            a["양도등수량"] += qty
            a["양도등가액"] += dz(r["양도등거래가액"])
            a["양도등수수료"] += dz(r["양도등수수료"])
        elif code in ("02", "04", "99"):
            a["취득등수량"] += qty
            a["취득등가액"] += dz(r["취득등거래가액"])
            a["취득등수수료"] += dz(r["취득등수수료"])
        elif code == "05":
            a["대여수량"] += qty
            a["대여가액"] += dz(r["양도등거래가액"])
            a["대여수수료"] += dz(r["양도등수수료"])
        elif code == "06":
            a["이전상속외수량"] += qty
        elif code == "08":
            a["이전상속수량"] += qty
        elif code == "07":
            a["인입상속외수량"] += qty
        elif code == "09":
            a["인입상속수량"] += qty
    return acc


def expected_columns(a, opening, other):
    expect = {
        "양도등수량": a["양도등수량"], "양도등가액": floor_won(a["양도등가액"]), "양도등수수료": floor_won(a["양도등수수료"]),
        "취득등수량": a["취득등수량"], "취득등가액": floor_won(a["취득등가액"]), "취득등수수료": floor_won(a["취득등수수료"]),
        "이전상속수량": a["이전상속수량"], "이전상속외수량": a["이전상속외수량"], "이전합계수량": a["이전상속수량"] + a["이전상속외수량"],
        "인입상속수량": a["인입상속수량"], "인입상속외수량": a["인입상속외수량"], "인입합계수량": a["인입상속수량"] + a["인입상속외수량"],
        "대여수량": a["대여수량"], "대여가액": floor_won(a["대여가액"]), "대여수수료": floor_won(a["대여수수료"]),
        "기초재고수량": opening, "기타증가수량": other[0], "기타감소수량": other[1],
    }
    expect["증가수량"] = expect["취득등수량"] + expect["인입합계수량"]
    expect["감소수량"] = expect["양도등수량"] + expect["이전합계수량"]
    return expect


def check_annual(pkg, rep, by_source, assets):
    if "annual_summary" not in pkg.present:
        return
    ctx = {
        "snaps": snapshot_map(pkg), "holdings": {r["자산ID"]: r for r in pkg.good("opening_holdings")},
        "years": full_years(pkg.start, pkg.end), "other": statement_effects(pkg, by_source), "assets": assets,
        "by_key": {(r["대상연도"], r["자산ID"]): r for r in pkg.good("annual_summary")},
    }
    for (y, asset), r in ctx["by_key"].items():
        # 연도와 KRW 행의 규칙은 부속서 D.5의 사항이 아니므로 표 4의 대상이 아니다.
        if int(y) not in ctx["years"]:
            rep.error("A1", f"대상 기간이 온전히 포함하는 연도의 행이 아니다: {y}", r["_file"], r["_row"])
        if asset == KRW:
            rep.error("A1", "연간 집계에 KRW 행을 적어서는 안 된다", r["_file"], r["_row"])
    by_year = defaultdict(list)
    for r in pkg.good("tax_statement"):
        by_year[parse_time(r["거래일시"]).year].append(r)
    for year in ctx["years"]:
        check_annual_year(pkg, rep, ctx, year, aggregate(by_year[year]))


def check_annual_year(pkg, rep, ctx, year, acc):
    snaps, other, by_key = ctx["snaps"], ctx["other"], ctx["by_key"]
    y0 = f"{year:04d}-01-01T00:00:00.000+09:00"
    y1 = f"{year + 1:04d}-01-01T00:00:00.000+09:00"
    traded = {a for a in acc if a}
    held = {a for s in (y0, y1) for a, v in snaps.get(s, {}).items() if v != 0 and a != KRW}
    changed = {a for (yy, a), v in other.items() if yy == year and (v[0] or v[1])}
    expected = traded | held | changed
    present = {a for (yy, a) in by_key if yy == str(year) and a != KRW}
    for asset in sorted(expected - present):
        items = (17, 10, 19) if asset not in traded else (10, 19)
        gate(pkg, rep, items, "A1", f"{year}년 연간 집계 행이 없는 가상자산이 있다: {q(asset)}", "annual_summary.csv")
    for asset in sorted(present - expected):
        r = by_key[(str(year), asset)]
        gate(pkg, rep, (10, 19), "A1", f"{year}년 연간 집계에 적지 않는 가상자산의 행이 있다(그해 거래명세 행, 기타증감, 연초·연말 잔고가 모두 없다): {q(asset)}", r["_file"], r["_row"])
    for asset in sorted(present):
        check_annual_row(pkg, rep, ctx, year, by_key[(str(year), asset)], acc.get(asset, defaultdict(Decimal)))


def check_annual_row(pkg, rep, ctx, year, r, a):
    f, i = r["_file"], r["_row"]
    asset = r["자산ID"]
    snaps = ctx["snaps"]
    y0 = f"{year:04d}-01-01T00:00:00.000+09:00"
    y1 = f"{year + 1:04d}-01-01T00:00:00.000+09:00"
    check_listed_symbol(rep, r, ctx["assets"].get(asset))
    expect = expected_columns(a, snaps.get(y0, {}).get(asset, ZERO), ctx["other"].get((year, asset), [ZERO, ZERO]))
    for col, value in expect.items():
        if D(r[col]) != value:
            gate(pkg, rep, A2_GATES.get(col, (10, 19)), "A2", f"{col} 값이 세무 명세와 원천 기록으로 계산한 값과 다르다: {r[col]}(계산 {fmt(value)})", f, i)
    closing = D(r["기초재고수량"]) + D(r["증가수량"]) - D(r["감소수량"]) + D(r["기타증가수량"]) - D(r["기타감소수량"])
    actual = snaps.get(y1, {}).get(asset, ZERO)
    if D(r["기말재고수량"]) != actual:
        gate(pkg, rep, (14, 10, 19), "A3", f"기말재고수량이 다음 해 1월 1일 0시 잔고와 다르다: {r['기말재고수량']}(잔고 {fmt(actual)})", f, i)
    if D(r["기말재고수량"]) != closing:
        rep.error("A3", f"기말재고수량이 기초재고수량 + 증가수량 - 감소수량 + 기타증가수량 - 기타감소수량과 다르다: {r['기말재고수량']}(계산 {fmt(closing)})", f, i)
    prev = check_annual_costs(rep, ctx, year, r)
    check_carried_cost(pkg, rep, r, prev)
    if a["시가없음"]:
        rep.warn("A5", f"시가없음 행의 가액을 0으로 더하였다(시가없음 행 {a['시가없음']}개)", f, i)
    if year == 2029 and asset in ctx["holdings"]:
        h = ctx["holdings"][asset]
        if not same_decimal(h["적용단가(거래소집계)"], r["기초재고단가(거래소집계)"]):
            gate(pkg, rep, (10, 19), "A6", f"2029년 기초재고단가가 기준일 보유분의 적용단가와 다르다: {r['기초재고단가(거래소집계)'] or '빈 값'}(적용단가 {h['적용단가(거래소집계)'] or '빈 값'})", f, i)
        if h["수정여부"] != r["기초재고수정여부"]:
            gate(pkg, rep, (10, 19), "A6", "2029년 기초재고수정여부가 기준일 보유분의 수정여부와 다르다", f, i)


def check_listed_symbol(rep, r, reg):
    """연간 집계·기준일 보유분 행의 자산코드와 자산심볼을 자산 목록(대상 기간 끝의 값)과 비교한다(T5)."""
    if reg is None:
        return
    f, i = r["_file"], r["_row"]
    if reg["국세청자산코드"] and reg["국세청자산코드"] != r["자산코드"]:
        rep.warn("T5", f"자산코드가 자산 목록의 국세청자산코드와 다르다: {r['자산코드']}(자산 목록 {reg['국세청자산코드']})", f, i)
    if reg["자산심볼"] != r["자산심볼"]:
        rep.warn("T5", f"자산심볼이 자산 목록의 심볼과 다르다: {r['자산심볼']}(자산 목록 {reg['자산심볼']})", f, i)


def previous_close(ctx, year, asset):
    """같은 묶음의 전년도 행. 전년도가 이 묶음에 없으면 None."""
    if year - 1 not in ctx["years"]:
        return None
    return ctx["by_key"].get((str(year - 1), asset))


def check_annual_costs(rep, ctx, year, r):
    """A4: 단가 칸을 적거나 비우는 조건(9.5). A5: 표 3의 산식. 같은 묶음의 전년도 행(없으면 None)을 돌려준다."""
    f, i = r["_file"], r["_row"]
    asset = r["자산ID"]
    opening_qty, increase_qty = D(r["기초재고수량"]), D(r["증가수량"])
    opening_cost, increase_cost = r["기초재고단가(거래소집계)"], r["증가단가(거래소집계)"]
    close_cost = r["기말재고단가(거래소집계)"]
    acq = D(r["취득등가액"])
    prev = previous_close(ctx, year, asset)
    if opening_qty <= 0:
        if opening_cost:
            rep.error("A4", "기초재고수량이 0 이하이면 기초재고단가를 비워야 한다", f, i)
    elif not opening_cost:
        if year == 2029:
            h = ctx["holdings"].get(asset)
            blank_ok = h is None or not h["적용단가(거래소집계)"]
        else:
            blank_ok = prev is None or not prev["기말재고단가(거래소집계)"]
        if not blank_ok:
            rep.error("A4", "기초재고수량이 0보다 크면 기초재고단가를 적어야 한다(9.5)", f, i)
    if increase_qty > 0:
        if not increase_cost:
            rep.error("A4", "증가수량이 0보다 크면 증가단가를 적어야 한다", f, i)
        elif D(increase_cost) != trunc8(acq / increase_qty):
            rep.warn("A5", f"증가단가가 취득등가액 ÷ 증가수량을 7.5 d)에 따라 버린 값과 다르다: {increase_cost}(계산 {fmt(trunc8(acq / increase_qty))})", f, i)
    elif increase_cost:
        rep.error("A4", "증가수량이 0이면 증가단가를 비워야 한다", f, i)
    base_qty = max(opening_qty, ZERO)
    denominator = base_qty + increase_qty
    if denominator == 0:
        if close_cost:
            rep.error("A4", "기초재고수량(0보다 작으면 0)과 증가수량의 합이 0이면 기말재고단가를 비워야 한다", f, i)
    elif opening_qty > 0 and not opening_cost:
        pass
    elif not close_cost:
        rep.error("A4", "기말재고단가를 적어야 한다", f, i)
    else:
        base_value = base_qty * dz(opening_cost)
        candidates = {trunc8((base_value + acq) / denominator)}
        if increase_cost:
            candidates.add(trunc8((base_value + increase_qty * D(increase_cost)) / denominator))
        if D(close_cost) not in candidates:
            rep.warn("A5", f"기말재고단가가 표 3의 산식으로 계산한 값과 다르다: {close_cost}(계산 {fmt(min(candidates))})", f, i)
    return prev


def check_carried_cost(pkg, rep, r, prev):
    """A6: 2030년 이후 기초재고수정여부가 N이면 기초재고단가는 이 묶음에 있는 전년도 기말재고단가와 같다(9.5).
    기초재고수량이 0 이하이면 기초재고단가를 비우므로(A4) 비교하지 않는다."""
    if prev is None or D(r["기초재고수량"]) <= 0 or r["기초재고수정여부"] != "N":
        return
    opening_cost, prev_cost = r["기초재고단가(거래소집계)"], prev["기말재고단가(거래소집계)"]
    if not same_decimal(prev_cost, opening_cost):
        gate(pkg, rep, (10, 19), "A6", f"기초재고단가가 전년도 기말재고단가와 다르다: {opening_cost or '빈 값'}(전년도 {prev_cost or '빈 값'})", r["_file"], r["_row"])


def check_holdings(pkg, rep, assets):
    if "opening_holdings" not in pkg.present:
        return
    rows = pkg.good("opening_holdings")
    snaps = snapshot_map(pkg).get(BASE_AS_OF)
    if snaps is None:
        rep.error("O1", f"기준일 보유분이 있으면 {BASE_AS_OF} 잔고도 있어야 한다", "opening_holdings.csv")
        return
    seen = set()
    for r in rows:
        f, i = r["_file"], r["_row"]
        asset = r["자산ID"]
        seen.add(asset)
        if r["기준시점"] != BASE_AS_OF:
            rep.error("O1", f"기준시점이 기준일과 다르다: {r['기준시점']}(기준일 {BASE_AS_OF})", f, i)
        if asset == KRW:
            rep.error("O1", "기준일 보유분에 KRW 행을 적어서는 안 된다", f, i)
            continue
        held = snaps.get(asset, ZERO)
        if D(r["보유수량"]) != held:
            gate(pkg, rep, (10,), "O1", f"보유수량이 기준일 잔고와 다르다: {r['보유수량']}(잔고 {fmt(held)})", f, i)
        check_listed_symbol(rep, r, assets.get(asset))
        check_holding_cells(rep, r, f, i)
        check_holding_cost(pkg, rep, r, f, i)
    for asset, qty in snaps.items():
        if asset != KRW and qty > 0 and asset not in seen:
            gate(pkg, rep, (10,), "O1", f"기준일에 보유한 가상자산의 행이 없다: {q(asset)}", "opening_holdings.csv")


def check_holding_cells(rep, r, f, i):
    """O2: 시가, 시가출처, 거래소취득단가, 취득단가산정방법, 적용단가, 비고의 조건(9.6, 부속서 A.10)."""
    basis, coverage = r["시가구분"], r["취득가액확인범위"]
    if basis == "없음" and r["시가"]:
        rep.error("O2", "시가구분이 없음이면 시가를 비워야 한다", f, i)
    if basis != "없음" and not r["시가"]:
        rep.error("O2", "시가를 적어야 한다", f, i)
    if basis == "2호공시" and not r["시가출처"]:
        rep.error("O2", "시가구분이 2호공시이면 시가출처를 적어야 한다", f, i)
    if coverage in ("전부", "일부") and not r["거래소취득단가"]:
        rep.error("O2", "취득가액확인범위가 전부 또는 일부이면 거래소취득단가를 적어야 한다", f, i)
    if coverage == "없음" and r["거래소취득단가"]:
        rep.error("O2", "취득가액확인범위가 없음이면 거래소취득단가를 비워야 한다", f, i)
    if bool(r["거래소취득단가"]) != bool(r["취득단가산정방법"]):
        rep.error("O2", "거래소취득단가를 적었으면 취득단가산정방법을 적어야 하며 그 밖에는 비워야 한다", f, i)
    if (r["취득단가산정방법"] == "기타" or coverage == "일부") and not r["비고"]:
        rep.error("O2", "취득단가산정방법이 기타이거나 취득가액확인범위가 일부이면 비고에 계산 방법을 적어야 한다", f, i)
    if not r["적용단가(거래소집계)"] and not (basis == "없음" and coverage == "없음"):
        rep.error("O2", "적용단가를 적어야 한다", f, i)


def check_holding_cost(pkg, rep, r, f, i):
    """O3: 적용단가가 9.6의 규칙과 같은지(수정여부가 Y이면 보지 않는다). 전부 규칙은 오류이며 부속서 D.5-16·19·10을 적었으면 T8,
    없음과 일부 규칙은 경고이다."""
    applied = r["적용단가(거래소집계)"]
    if not applied or r["수정여부"] != "N":
        return
    coverage = r["취득가액확인범위"]
    market = D(r["시가"]) if r["시가"] else None
    cost = D(r["거래소취득단가"]) if r["거래소취득단가"] else None
    if coverage == "전부" and cost is not None:
        expect = max(market, cost) if market is not None else cost
        if D(applied) != expect:
            gate(pkg, rep, (16, 19, 10), "O3", f"적용단가가 시가와 거래소취득단가 가운데 큰 값과 다르다: {applied}(계산 {fmt(expect)})", f, i)
    elif coverage == "없음" and market is not None and D(applied) != market:
        rep.warn("O3", f"취득가액을 확인할 수 없는데 적용단가가 시가와 다르다: {applied}(시가 {fmt(market)})", f, i)
    elif coverage == "일부" and market is not None and D(applied) < market:
        rep.warn("O3", f"적용단가가 시가보다 작다: {applied}(시가 {fmt(market)})", f, i)


# ---------------------------------------------------------------- 실행

def validate(target, schemas_dir):
    rep = Report()
    try:
        codes = load_json(schemas_dir / "codes.json")
        src = Source(target, rep)
        manifest = check_manifest(src, schemas_dir, codes, rep)
        if manifest is None:
            return rep, 1
        pkg = check_files(src, manifest, schemas_dir, codes, rep)
        if rep.has_errors("F"):
            return rep, 1
        check_keys_order_period(pkg, rep)
        if rep.has_errors("F"):
            return rep, 1
        check_corrections(pkg, rep)
        assets = check_assets(pkg, rep)
        check_row_rules(pkg, rep)
        check_roll_forward(pkg, rep)
        if manifest["conformance"] == 2:
            by_source = check_statement(pkg, rep, assets)
            check_annual(pkg, rep, by_source, assets)
            check_holdings(pkg, rep, assets)
    except ResourceLimit as exc:
        rep.stop(f"이 검증기의 처리 한도를 넘어 검증을 마치지 못했다. 자료 묶음이 규격에 맞지 않는다는 뜻은 아니다: {exc}")
        return rep, 2
    except StopValidation as exc:
        rep.stop(f"검증을 마칠 수 없다: {exc}")
        return rep, 2
    except Exception as exc:  # 검증기 내부 오류는 판정이 아니므로 종료 코드 2로 끝낸다(10.5).
        rep.stop(f"검증기 내부 오류로 검증을 마치지 못했다: {type(exc).__name__}: {q(str(exc))}")
        return rep, 2
    return rep, 1 if rep.has_errors() else 0


def main(argv=None):
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(errors="backslashreplace")
    parser = argparse.ArgumentParser(description="VADT 자료 묶음 검증기(참고 구현)")
    parser.add_argument("package", help="묶음 폴더 또는 .zip 파일")
    parser.add_argument("--schemas", default=str(DEFAULT_SCHEMAS), help="스키마 폴더")
    parser.add_argument("--json", action="store_true", help="결과를 JSON으로 출력")
    args = parser.parse_args(argv)
    rep, code = validate(args.package, pathlib.Path(args.schemas))
    rep.finish()
    if args.json:
        print(json.dumps({"exit": code, "items": rep.items}, ensure_ascii=False, indent=2))
        return code
    for item in rep.items:
        where = item["file"] or BUNDLE
        if item["row"]:
            where += f" 행 {item['row']}(줄 {item['row'] + 1})"
        print(f"[{item['level']} {item['code']}] {where}: {item['message']}")
    if code == 2:
        print("검증을 마치지 못했다(종료 코드 2). 규격에 맞지 않는다는 판정이 아니며, 위의 결과는 마친 단계까지의 것이다")
    print(f"오류 {rep.total('오류')}건, 경고 {rep.total('경고')}건")
    return code


if __name__ == "__main__":
    sys.exit(main())
