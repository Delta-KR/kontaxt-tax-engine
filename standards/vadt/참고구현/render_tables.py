#!/usr/bin/env python3
# Copyright 2026 Kontaxt(콘택스트)
# SPDX-License-Identifier: Apache-2.0
"""스키마 파일에서 규격 본문의 부속서 A(A.2 이후의 항목 표)와 부속서 B(코드표)를 만든다.

표식 사이의 표는 이 프로그램으로만 고친다. 부속서의 제목, A.1과 B의 도입문은 표식 밖에 있어 본문에서 고친다.
스키마와 본문이 다르게 보이면 본문이 우선하므로 스키마를 고친 뒤 이 프로그램을 다시 실행한다.

사용법:
    python3 -I render_tables.py <규격 본문 .md>
"""
import json
import pathlib
import sys

HERE = pathlib.Path(__file__).resolve().parent
SCHEMAS = HERE.parent / "스키마"
ORDER = [
    ("assets", "A.2"),
    ("trades", "A.3"),
    ("krw_transfers", "A.4"),
    ("asset_transfers", "A.5"),
    ("other_changes", "A.6"),
    ("balances", "A.7"),
    ("tax_statement", "A.8"),
    ("annual_summary", "A.9"),
    ("opening_holdings", "A.10"),
]


def cell(text):
    return (text or "").replace("|", "\\|")


def annex_a():
    lines = []
    for name, number in ORDER:
        schema = json.loads((SCHEMAS / "tables" / f"{name}.json").read_text(encoding="utf-8"))
        level_tag = "적합 등급 1" if schema["x-conformance"] == 1 else "적합 등급 2"
        lines += [
            f"### {number} {schema['title']}({schema['x-file']}, {level_tag})",
            "",
            schema["description"],
            "",
            f"기본 키: {', '.join(schema['primaryKey'])}. 정렬 기준: {', '.join(schema['x-sort'])}.",
            "",
            "| 번호 | 열 이름 | 영문 키 | 요구 | 형식 | 설명과 조건 | 서식 대응 |",
            "|---|---|---|---|---|---|---|",
        ]
        for i, field in enumerate(schema["fields"], start=1):
            desc = field["description"]
            if field.get("x-condition"):
                desc += " 조건: " + field["x-condition"]
            lines.append(
                f"| {i} | {cell(field['name'])} | {field['x-key']} | {field['x-level']} | {cell(field['x-domain'])} | {cell(desc)} | {cell(field.get('x-nts', ''))} |"
            )
        lines.append("")
    return "\n".join(lines).rstrip() + "\n"


def annex_b():
    codes = json.loads((SCHEMAS / "codes.json").read_text(encoding="utf-8"))
    lines = []
    for title, table in codes["tables"].items():
        used = ", ".join(table["usedBy"])
        lines += [f"### {table['number']} {title}", "", f"쓰는 곳: {used}", ""]
        values = table["values"]
        if title == "변동유형":
            lines += ["| 코드 | 뜻 | 허용 방향 | 허용 자산 | 꼭 적을 칸 | 서식 대응(참고) | 근거 |", "|---|---|---|---|---|---|---|"]
            for v in values:
                needs = ", ".join(v["requires"]) or "-"
                lines.append(f"| {v['code']} | {cell(v['description'])} | {', '.join(v['directions'])} | {v['assets']} | {needs} | {cell(v['nts'])} | {v['basis']} |")
        elif title == "거래유형":
            lines += ["| 코드 | 이름 | 뜻 |", "|---|---|---|"]
            for v in values:
                lines.append(f"| {v['code']} | {v['name']} | {cell(v['description'])} |")
        elif any("nts" in v for v in values):
            lines += ["| 코드 | 뜻 | 서식 대응(참고) |", "|---|---|---|"]
            for v in values:
                lines.append(f"| {v['code']} | {cell(v['description'])} | {cell(v.get('nts', ''))} |")
        else:
            lines += ["| 코드 | 뜻 |", "|---|---|"]
            for v in values:
                lines.append(f"| {v['code']} | {cell(v['description'])} |")
        lines.append("")
    return "\n".join(lines).rstrip() + "\n"


def replace_block(text, tag, body):
    start = f"[//]: # ({tag} 시작)"
    end = f"[//]: # ({tag} 끝)"
    a = text.index(start) + len(start)
    b = text.index(end)
    return text[:a] + "\n" + body + "\n" + text[b:]  # 끝 표식이 표의 행으로 보이지 않도록 빈 줄을 둔다.


def main():
    doc = pathlib.Path(sys.argv[1])
    text = doc.read_text(encoding="utf-8")
    text = replace_block(text, "부속서A", annex_a())
    text = replace_block(text, "부속서B", annex_b())
    doc.write_text(text, encoding="utf-8")
    print("부속서 A·B를 갱신했다:", doc.name)


if __name__ == "__main__":
    main()
