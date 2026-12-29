#!/usr/bin/env python3
# Copyright 2026 Kontaxt(콘택스트)
# SPDX-License-Identifier: Apache-2.0
"""참고 구현 자체 시험. 예시 자료 묶음을 고친 사례마다 검증기 결과를 확인한다.

사용법:
    python3 -I selftest.py

모든 사례가 기대대로이면 0, 하나라도 다르면 1로 끝난다.
"""
import copy
import csv
import hashlib
import importlib.util
import io
import json
import pathlib
import shutil
import stat
import sys
import tempfile
import zipfile
from decimal import Decimal

HERE = pathlib.Path(__file__).resolve().parent
SCHEMAS = HERE.parent / "스키마"
SAMPLE = HERE.parent / "예시" / "2029"
OTHER_ID = "00000000-0000-4000-8000-000000000001"


def load_module(name):
    spec = importlib.util.spec_from_file_location(name, HERE / f"{name}.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


validator = load_module("vadt_validate")
generator = load_module("make_example")


def read_table(path):
    text = path.read_bytes()[3:].decode("utf-8")
    rows = list(csv.reader(io.StringIO(text, newline="")))
    return rows[0], [dict(zip(rows[0], r)) for r in rows[1:]]


def write_table(path, header, rows):
    buf = io.StringIO(newline="")
    writer = csv.writer(buf, lineterminator="\r\n")
    writer.writerow(header)
    for r in rows:
        writer.writerow([r.get(h, "") for h in header])
    path.write_bytes(b"\xef\xbb\xbf" + buf.getvalue().encode("utf-8"))


def read_manifest(pkg):
    return json.loads((pkg / "manifest.json").read_text(encoding="utf-8"))


def write_manifest(pkg, manifest, ascii_only=False):
    (pkg / "manifest.json").write_text(json.dumps(manifest, ensure_ascii=ascii_only, indent=2) + "\n", encoding="utf-8")


def rehash(pkg):
    manifest = read_manifest(pkg)
    for entry in manifest["files"]:
        p = pkg / entry["path"]
        if p.exists():
            data = p.read_bytes()
            entry["bytes"] = len(data)
            entry["hash"] = "sha256:" + hashlib.sha256(data).hexdigest()
            entry["rows"] = max(0, data.count(b"\r\n") - 1)
    write_manifest(pkg, manifest)


def edit_text(name, old, new):
    def mutate(pkg):
        p = pkg / name
        text = p.read_bytes().decode("utf-8")
        assert old in text, (name, old)
        p.write_bytes(text.replace(old, new, 1).encode("utf-8"))
    return mutate


def edit_rows(name, fn):
    def mutate(pkg):
        header, rows = read_table(pkg / name)
        rows = fn(rows) or rows
        write_table(pkg / name, header, rows)
    return mutate


def edit_row(name, key, value, **changes):
    """key 열이 value인 행의 칸을 바꾼다."""
    return edit_rows(name, lambda rows: [dict(r, **changes) if r[key] == value else r for r in rows])


def edit_manifest(fn, ascii_only=False):
    def mutate(pkg):
        m = read_manifest(pkg)
        fn(m)
        write_manifest(pkg, m, ascii_only)
    return mutate


def declare(*items):
    """매니페스트 references.ntsFilingDifferences에 부속서 D.5 사항 번호를 적는다."""
    return edit_manifest(lambda m: m["references"].update(ntsFilingDifferences=list(items)))


def filed_elsewhere(*entries, declared=()):
    """매니페스트 references.filedInOtherPeriod를 적고, declared가 있으면 부속서 D.5 사항 번호도 적는다."""
    def fn(m):
        m["references"]["filedInOtherPeriod"] = list(entries)
        if declared:
            m["references"]["ntsFilingDifferences"] = list(declared)
    return edit_manifest(fn)


def correction(changed, reason="예시 정정(가상)"):
    def fn(m):
        m.update(packageType="correction", supersedes=OTHER_ID, correction={"reason": reason, "changedRecords": changed})
    return edit_manifest(fn)


def chain(*steps):
    def mutate(pkg):
        for step in steps:
            step(pkg)
    return mutate


def run(pkg):
    rep, code = validator.validate(str(pkg), SCHEMAS)
    errors = {i["code"] for i in rep.items if i["level"] == "오류"}
    warnings = {i["code"] for i in rep.items if i["level"] == "경고"}
    return code, errors, warnings, rep


# ---------------------------------------------------------------- 시나리오 묶음(생성기 재사용)

def build_scenario(target, change):
    """생성기의 합성 시나리오를 고쳐 일관된 묶음을 만든다. 끝나면 생성기의 모듈 값과 함수를 되돌린다."""
    original = dict(vars(generator))
    try:
        for k, v in original.items():
            if k.isupper():
                setattr(generator, k, copy.deepcopy(v))
        generator.OUT_DIR = target
        generator.ZIP_PATH = target.parent / (target.name + ".zip")
        change(generator)
        stdout, sys.stdout = sys.stdout, io.StringIO()
        try:
            generator.main()
        finally:
            sys.stdout = stdout
    finally:
        for k in list(vars(generator)):
            if k not in original:
                delattr(generator, k)
        for k, v in original.items():
            setattr(generator, k, v)
    return target


def scenario(*changes):
    def builder(tmp):
        return build_scenario(tmp / "pkg", lambda g: [change(g) for change in changes])
    return builder


def multi_year(g):
    g.END = "2031-01-01T00:00:00.000+09:00"
    g.GENERATED_AT = "2031-03-02T10:00:00.000+09:00"


def trades_2030(g):
    g.TRADES += [
        dict(체결ID="fill-0801", 주문ID="order-0801", 체결일시="2030-02-01T10:00:00.000+09:00", 장부순번="2001", 자산="BTC", 결제자산="KRW", 매매구분="매수",
             체결수량="0.01000000", 체결가격="150000000", 체결금액="1500000", 정산금액="1500750", 수수료="750", 수수료자산="KRW", 비고=""),
        dict(체결ID="fill-0802", 주문ID="order-0802", 체결일시="2030-03-01T10:00:00.000+09:00", 장부순번="2002", 자산="EXA", 결제자산="KRW", 매매구분="매도",
             체결수량="1.00000000", 체결가격="5000000", 체결금액="5000000", 정산금액="4997500", 수수료="2500", 수수료자산="KRW", 비고=""),
    ]


def change(변동ID, 반영일시, 장부순번, 변동유형, 방향, 자산, 수량, **more):
    row = dict(변동ID=변동ID, 반영일시=반영일시, 장부순번=장부순번, 변동유형=변동유형, 방향=방향, 자산=자산, 수량=수량, 수수료="0", 수수료자산="",
               연결ID="", 원거래="", 관련자산="", TXID="", 네트워크="", 원화환산가액="", 비고="")
    row.update(more)
    return row


def asset(자산ID, 자산명, 네트워크, 컨트랙트):
    return dict(자산ID=자산ID, 자산심볼=자산ID, 자산명=자산명, 국세청자산코드="999999", 네트워크=네트워크, 컨트랙트=컨트랙트, DTI="", 소수자릿수="8", 이전심볼="")


def token_swap_then_sell(g):
    g.ASSETS.append(asset("EXB", "예시코인2(가상)", "EXA Mainnet", "exb-token-v2"))
    g.OTHER_CHANGES += [
        change("chg-0101", "2029-12-01T00:00:00.000+09:00", "1101", "토큰전환", "감소", "EXA", "2.21000000", 연결ID="swap-1"),
        change("chg-0102", "2029-12-01T00:00:00.000+09:00", "1102", "토큰전환", "증가", "EXB", "2.21000000", 연결ID="swap-1"),
    ]
    g.TRADES.append(dict(체결ID="fill-0101", 주문ID="order-0101", 체결일시="2029-12-05T10:00:00.000+09:00", 장부순번="1103", 자산="EXB", 결제자산="KRW", 매매구분="매도",
                         체결수량="1.00000000", 체결가격="5000000", 체결금액="5000000", 정산금액="4997500", 수수료="2500", 수수료자산="KRW", 비고=""))


def swap_back(g):
    g.ASSETS.append(asset("EXB", "예시코인2(가상)", "EXA Mainnet", "exb-token-v2"))
    g.OTHER_CHANGES += [
        change("chg-0101", "2029-12-01T00:00:00.000+09:00", "1101", "토큰전환", "감소", "EXA", "2.21000000", 연결ID="swap-1"),
        change("chg-0102", "2029-12-01T00:00:00.000+09:00", "1102", "토큰전환", "증가", "EXB", "2.21000000", 연결ID="swap-1"),
        change("chg-0103", "2029-12-02T00:00:00.000+09:00", "1103", "토큰전환", "감소", "EXB", "2.21000000", 연결ID="swap-2"),
        change("chg-0104", "2029-12-02T00:00:00.000+09:00", "1104", "토큰전환", "증가", "EXA", "2.21000000", 연결ID="swap-2"),
    ]


def dust_and_reversal(g):
    g.OTHER_CHANGES += [
        change("chg-0201", "2029-12-10T00:00:00.000+09:00", "1201", "소액전환", "감소", "EXA", "0.01000000", 연결ID="dust-1", 원화환산가액="45000"),
        change("chg-0202", "2029-12-10T00:00:00.000+09:00", "1202", "소액전환", "증가", "KRW", "45000", 연결ID="dust-1", 원화환산가액="45000"),
        change("chg-0203", "2029-12-20T00:00:00.000+09:00", "1203", "입금취소", "감소", "KRW", "10400000", 원거래="원화입출금:krw-0001"),
    ]


def same_instant_without_sequence(g):
    for rows in (g.TRADES, g.KRW_TRANSFERS, g.ASSET_TRANSFERS, g.OTHER_CHANGES):
        for r in rows:
            r["장부순번"] = ""
    g.ASSET_TRANSFERS.append(dict(입출금ID="va-0101", 완료일시="2029-11-11T09:00:01.100+09:00", 장부순번="", 구분="입금", 자산="BTC", 네트워크="Bitcoin", 수량="1.00000000", 수수료="0", 수수료자산="",
                                  전송경로="블록체인", TXID="aa" * 32, 상대방구분="개인지갑", 상대사업자="", 요청일시="", 비고=""))
    g.TRADES.append(dict(체결ID="fill-0102", 주문ID="order-0102", 체결일시="2029-11-11T09:00:01.100+09:00", 장부순번="", 자산="BTC", 결제자산="KRW", 매매구분="매도",
                         체결수량="1.00000000", 체결가격="160000000", 체결금액="160000000", 정산금액="159920000", 수수료="80000", 수수료자산="KRW", 비고=""))
    g.TRADES.sort(key=lambda r: r["체결일시"])

    def events():
        # 장부순번이 없으므로 같은 일시에서는 입금을 먼저 반영한 장부라고 본다.
        out = []
        for kind, rows, column in (("체결", g.TRADES, "체결일시"), ("원화입출금", g.KRW_TRANSFERS, "완료일시"),
                                   ("가상자산입출금", g.ASSET_TRANSFERS, "완료일시"), ("잔고변동", g.OTHER_CHANGES, "반영일시")):
            for r in rows:
                out.append((r[column], {"가상자산입출금": 0, "체결": 1}.get(kind, 2), kind, r))
        out.sort(key=lambda e: (e[0], e[1]))
        return [(kind, r) for _, _, kind, r in out]
    g.events = events


def negative_balance(g):
    """EXA를 모두 판 뒤 받은 입금을 회수해 EXA 잔고가 0보다 작아진다(8.7)."""
    g.TRADES.append(dict(체결ID="fill-0901", 주문ID="order-0901", 체결일시="2029-12-05T10:00:00.000+09:00", 장부순번="1101", 자산="EXA", 결제자산="KRW", 매매구분="매도",
                         체결수량="2.21000000", 체결가격="5000000", 체결금액="11050000", 정산금액="11044475", 수수료="5525", 수수료자산="KRW", 비고=""))
    g.OTHER_CHANGES.append(change("chg-0901", "2029-12-20T00:00:00.000+09:00", "1102", "입금취소", "감소", "EXA", "0.20000000", 원거래="가상자산입출금:va-0002"))


def provider_records(g):
    """스테이킹 상품 이동을 06·07로 제출한 제공자(부속서 D.5-14): 제공자기록 행 두 개, ID가 서로 다르다."""
    g.PROVIDER_RECORDS = [
        dict(ID="pv-0001", 일시="2029-06-01T00:00:00.000+09:00", 거래유형="06", 자산="EXA", 수량="1.00000000", 상대방구분="같은사업자"),
        dict(ID="pv-0002", 일시="2029-06-15T00:00:00.000+09:00", 거래유형="07", 자산="EXA", 수량="1.00000000", 상대방구분="같은사업자"),
    ]


def order_level(*declared):
    def fn(g):
        g.ORDER_LEVEL = {"order-0004"}
        g.FILING_DIFFERENCES = list(declared)
    return fn


def held_only(*declared):
    def fn(g):
        g.ASSETS.append(asset("HLD", "보유코인(가상)", "HLD Chain", "native"))
        g.OPENING["HLD"] = Decimal("5.00000000")
        g.OPENING_VALUES["HLD"] = (Decimal(1000), "2호공시", None, "", "없음")
        g.FILING_DIFFERENCES = list(declared)
    return fn


def staking_as_lending(g):
    g.STAKING_AS_LENDING = True


def patch_rows(source_id, fn, func="other_change"):
    """생성기가 한 원천 기록의 행을 만든 직후 그 행들을 고친다(None이면 지운다). 연간 집계는 고친 행으로 계산된다."""
    def change_fn(g):
        original = getattr(g, func)

        def patched(st, r, *args):
            n = len(st.rows)
            original(st, r, *args)
            if source_id in (r.get("변동ID"), r.get("체결ID"), r.get("입출금ID")):
                st.rows[n:] = [x for x in (fn(row) for row in st.rows[n:]) if x is not None]
        setattr(g, func, patched)
    return change_fn


def drop_fee_rows(row):
    return None if row["행구분"] == "가상자산수수료" else row


def crypto_sell_with_fee(g):
    g.TRADES.append(dict(체결ID="fill-0402", 주문ID="order-0402", 체결일시="2029-12-11T10:00:00.000+09:00", 장부순번="1101", 자산="EXA", 결제자산="BTC", 매매구분="매도",
                         체결수량="0.50000000", 체결가격="0.04000000", 체결금액="0.02000000", 정산금액="0.01995000", 수수료="0.00005000", 수수료자산="BTC", 비고=""))
    g.PRICES[("BTC", "2029-12-11T10:00:00.000+09:00")] = Decimal(160000000)


def internal_transfer(g):
    g.ASSET_TRANSFERS.append(dict(입출금ID="va-0201", 완료일시="2029-12-12T10:00:00.000+09:00", 장부순번="1101", 구분="출금", 자산="EXA", 네트워크="", 수량="0.10000000", 수수료="0", 수수료자산="",
                                  전송경로="내부", TXID="", 상대방구분="같은사업자", 상대사업자="", 요청일시="", 비고=""))


def fee_on_03_row(pkg):
    """매수 체결 fill-0003의 수수료 원화 가액을 04 행 대신 03 행에 적고 연간 집계도 그에 맞춘다."""
    edit_row("tax_statement.csv", "명세ID", "TR:fill-0003:1", 양도등수수료="12780")(pkg)
    edit_row("tax_statement.csv", "명세ID", "TR:fill-0003:2", 취득등수수료="0")(pkg)
    edit_row("annual_summary.csv", "자산ID", "BTC", 양도등수수료="15180")(pkg)
    edit_row("annual_summary.csv", "자산ID", "EXA", 취득등수수료="0")(pkg)


def staking_fee(g):
    g.OTHER_CHANGES[0].update(수수료="0.00100000", 수수료자산="EXA")


def krw_fee_on_crypto_market(g):
    g.TRADES.append(dict(체결ID="fill-0401", 주문ID="order-0401", 체결일시="2029-12-10T10:00:00.000+09:00", 장부순번="1101", 자산="EXA", 결제자산="BTC", 매매구분="매수",
                         체결수량="0.50000000", 체결가격="0.04000000", 체결금액="0.02000000", 정산금액="0.02000000", 수수료="5000", 수수료자산="KRW", 비고=""))
    g.PRICES[("BTC", "2029-12-10T10:00:00.000+09:00")] = Decimal(160000000)


def airdrop_without_price(g):
    g.ASSETS.append(asset("AIR", "에어코인(가상)", "AIR Chain", "air-token"))
    g.OTHER_CHANGES.append(change("chg-0501", "2029-12-15T00:00:00.000+09:00", "1101", "에어드랍", "증가", "AIR", "100.00000000"))


def starts_before_2029(g):
    g.START = "2028-12-01T00:00:00.000+09:00"
    g.OPENING = {"KRW": Decimal(2400700), "BTC": Decimal("0.09000000"), "EXA": Decimal("1.50000000")}
    g.TRADES.insert(0, dict(체결ID="fill-0601", 주문ID="order-0601", 체결일시="2028-12-15T10:00:00.000+09:00", 장부순번="1000", 자산="BTC", 결제자산="KRW", 매매구분="매수",
                            체결수량="0.01000000", 체결가격="140000000", 체결금액="1400000", 정산금액="1400700", 수수료="700", 수수료자산="KRW", 비고=""))


def add_late_row(rows):
    """2028년 체결 fill-0601의 행을 2029년 1월 1일 거래일시로, 원천 기록과 다른 거래수량으로 적는다."""
    row = add_pre_2029_row(rows)[0]
    row.update(거래일시="2029-01-01T00:00:00.000+09:00", 거래수량="5.00000000", 거래전잔고="0.10000000", 거래후잔고="5.10000000", 단가="280000")
    return [row] + rows


def add_krw_change_row(rows):
    """원화 증감 기록 chg-0202를 원천으로 한 가상자산 행을 끝에 더한다."""
    return rows + [dict(rows[-1], 명세ID="OC:chg-0202:1", 거래일시="2029-12-10T00:00:00.000+09:00", 원천기록종류="잔고변동", 원천기록ID="chg-0202")]


def add_pre_2029_row(rows):
    row = {k: "" for k in rows[0]}
    row.update(명세ID="TR:fill-0601:1", 자산ID="BTC", 자산코드="000145", 자산심볼="BTC", 거래전잔고="0.09000000", 거래일시="2028-12-15T10:00:00.000+09:00",
               거래유형="02", 거래수량="0.01000000", 단가="140000000", 취득등거래가액="1400000", 취득등수수료="700", 거래후잔고="0.10000000",
               행구분="일반", 원천기록종류="체결", 원천기록ID="fill-0601", 가액산정방법="원화금액")
    return [row] + rows


def reversal(변동ID, 자산, 수량, 원거래):
    def fn(g):
        g.OTHER_CHANGES.append(change(변동ID, "2029-12-20T00:00:00.000+09:00", "1101", "입금취소", "감소", 자산, 수량, 원거래=원거래))
    return fn


def fill_fee(체결ID, 수수료, 수수료자산, 정산금액):
    """체결 한 건의 수수료를 바꾼다(정산금액도 함께 맞춘다)."""
    def fn(g):
        next(r for r in g.TRADES if r["체결ID"] == 체결ID).update(수수료=수수료, 수수료자산=수수료자산, 정산금액=정산금액)
    return fn


def deposit_between_fills(g):
    """주문 order-0004의 두 체결 사이에 BTC 입금이 있다(입금 장부순번 1013, 둘째 체결 1014)."""
    next(r for r in g.TRADES if r["체결ID"] == "fill-0005")["장부순번"] = "1014"
    g.ASSET_TRANSFERS.append(dict(입출금ID="va-0401", 완료일시="2029-11-11T09:00:01.200+09:00", 장부순번="1013", 구분="입금", 자산="BTC", 네트워크="Bitcoin", 수량="0.01000000", 수수료="0", 수수료자산="",
                                  전송경로="블록체인", TXID="cd" * 32, 상대방구분="개인지갑", 상대사업자="", 요청일시="", 비고=""))


def crypto_order_spread(g):
    """가상자산 마켓 주문 order-0003의 체결이 3월과 12월에 있고 주문 단위로 제출하였다(부속서 D.5-2)."""
    g.TRADES.append(dict(체결ID="fill-0006", 주문ID="order-0003", 체결일시="2029-12-20T10:00:00.000+09:00", 장부순번="2001", 자산="EXA", 결제자산="BTC", 매매구분="매수",
                         체결수량="0.50000000", 체결가격="0.03600000", 체결금액="0.01800000", 정산금액="0.01804500", 수수료="0.00004500", 수수료자산="BTC", 비고=""))
    g.PRICES[("BTC", "2029-12-20T10:00:00.000+09:00")] = Decimal(160000000)
    g.ORDER_LEVEL = {"order-0003"}
    g.FILING_DIFFERENCES = ["D.5-2"]


def shared_symbol(g):
    """다른 체인의 판(자산ID EXA.BSC)이 같은 심볼 EXA를 쓴다. 두 자산 모두 네트워크와 컨트랙트를 적었다(R4)."""
    g.ASSETS.append(dict(자산ID="EXA.BSC", 자산심볼="EXA", 자산명="예시코인 BSC판(가상)", 국세청자산코드="999999", 네트워크="BSC", 컨트랙트="exa-bsc-token", DTI="", 소수자릿수="8", 이전심볼=""))
    g.ASSET_TRANSFERS.append(dict(입출금ID="va-0301", 완료일시="2029-12-12T10:00:00.000+09:00", 장부순번="1101", 구분="입금", 자산="EXA.BSC", 네트워크="BSC", 수량="0.30000000", 수수료="0", 수수료자산="",
                                  전송경로="블록체인", TXID="ef" * 32, 상대방구분="개인지갑", 상대사업자="", 요청일시="", 비고=""))


def fee_in_traded_asset(g):
    """원화 마켓 매수의 수수료를 받은 EXA로 낸다. 가상자산수수료 행의 가액(체결가격)에 소수가 생긴다."""
    g.TRADES.append(dict(체결ID="fill-0a01", 주문ID="order-0a01", 체결일시="2029-12-13T10:00:00.000+09:00", 장부순번="1101", 자산="EXA", 결제자산="KRW", 매매구분="매수",
                         체결수량="0.03610076", 체결가격="4000000", 체결금액="144403", 정산금액="144403", 수수료="0.00002365", 수수료자산="EXA", 비고=""))


def event_reward(row_asset="EXA", row_qty="0.01000000", link="", partner=False, fee="", fee_cell=None):
    """이벤트보상(표 1이 행을 정하지 않은 변동유형)을 제공자 분류대로 99 행으로 제출한다."""
    when = "2029-12-15T00:00:00.000+09:00"

    def fn(g):
        more = dict(연결ID=link)
        if fee:
            more.update(수수료=fee, 수수료자산="EXA")
        g.OTHER_CHANGES.append(change("chg-0601", when, "1101", "이벤트보상", "증가", "EXA", "0.01000000", **more))
        if partner:
            g.OTHER_CHANGES.append(change("chg-0602", when, "1102", "이벤트보상", "증가", "BTC", "0.00030000", 연결ID=link))
        g.PRICES[("EXA", when)] = Decimal(4800000)
        g.PRICES[("BTC", when)] = Decimal(160000000)
        original = g.other_change

        def patched(s, r):
            if r["변동ID"] != "chg-0601":
                return original(s, r)
            qty = Decimal(row_qty)
            cell = Decimal(fee_cell) if fee_cell else g.ZERO
            s.emit(when, "99", row_asset, qty, "잔고변동", "chg-0601", value=g.value_at(row_asset, qty, when), fee=cell, method="시가", price_source=g.PRICE_SOURCE_BRNO)
            s.apply(row_asset, -qty)
            s.apply("EXA", Decimal("0.01000000"))
            if fee:
                s.emit(when, "01", "EXA", Decimal(fee), "잔고변동", "chg-0601", row_kind="가상자산수수료", value=g.value_at("EXA", Decimal(fee), when),
                       fee=g.ZERO, method="시가", price_source=g.PRICE_SOURCE_BRNO)
        g.other_change = patched
    return fn


def held_then_swapped(g):
    """보유만 하던 HLD가 토큰전환으로 HLE가 되었다(거래명세 행 없이 기타증감만 있다). 부속서 D.5-17을 밝혔다."""
    g.ASSETS.append(asset("HLD", "보유코인(가상)", "HLD Chain", "native"))
    g.ASSETS.append(asset("HLE", "보유코인2(가상)", "HLE Chain", "native"))
    g.OPENING["HLD"] = Decimal("5.00000000")
    g.OPENING_VALUES["HLD"] = (Decimal(1000), "2호공시", None, "", "없음")
    g.OTHER_CHANGES += [
        change("chg-0801", "2029-12-01T00:00:00.000+09:00", "1101", "토큰전환", "감소", "HLD", "5.00000000", 연결ID="swap-h"),
        change("chg-0802", "2029-12-01T00:00:00.000+09:00", "1102", "토큰전환", "증가", "HLE", "5.00000000", 연결ID="swap-h"),
    ]
    g.FILING_DIFFERENCES = ["D.5-17"]


def split_money_lending(g):
    """금전 대가 한 건이 두 가상자산의 대여에서 발생하여 가상자산별로 행을 나누어 적었다(8.6)."""
    g.OTHER_CHANGES += [
        change("chg-0301", "2029-12-16T00:00:00.000+09:00", "1101", "대여대가", "증가", "KRW", "3000", 관련자산="BTC", 연결ID="lend-12"),
        change("chg-0302", "2029-12-16T00:00:00.000+09:00", "1102", "대여대가", "증가", "KRW", "2000", 관련자산="EXA", 연결ID="lend-12"),
    ]


def order_only(order_id):
    """주문 하나만 주문 단위로 제출한다(부속서 D.5-2)."""
    def fn(g):
        g.ORDER_LEVEL = {order_id}
        g.FILING_DIFFERENCES = ["D.5-2"]
    return fn


def swap_order_quantities(rows):
    """주문 행 두 개의 거래수량과 거래후잔고를 맞바꾼다."""
    first = next(r for r in rows if r["명세ID"] == "OR:order-0004:1")
    second = next(r for r in rows if r["명세ID"] == "OR:order-0004:2")
    for col in ("거래수량", "거래후잔고"):
        first[col], second[col] = second[col], first[col]
    return rows


def classified_fee_kind_row(g):
    """수수료가 없는 기타 변동을 행구분 가상자산수수료인 01 행으로, 원천 기록과 다른 수량으로 적는다."""
    when = "2029-12-15T00:00:00.000+09:00"
    g.OTHER_CHANGES.append(change("chg-0601", when, "1101", "기타", "감소", "EXA", "0.10000000", 비고="시험"))
    g.PRICES[("EXA", when)] = Decimal(4800000)
    original = g.other_change

    def patched(s, r):
        if r["변동ID"] != "chg-0601":
            return original(s, r)
        s.emit(when, "01", "EXA", Decimal("1.00000000"), "잔고변동", "chg-0601", row_kind="가상자산수수료", value=g.value_at("EXA", Decimal("1.00000000"), when),
               fee=g.ZERO, method="시가", price_source=g.PRICE_SOURCE_BRNO)
        s.apply("EXA", Decimal("0.90000000"))
    g.other_change = patched


def fee_change(g):
    """체결이나 입출금에 속하지 않는 가상자산 수수료(변동유형 수수료)."""
    g.OTHER_CHANGES.append(change("chg-0551", "2029-12-15T00:00:00.000+09:00", "1101", "수수료", "감소", "EXA", "0.00100000"))
    g.PRICES[("EXA", "2029-12-15T00:00:00.000+09:00")] = Decimal(4800000)


def transfer_like_change(source_txid, row_txid):
    """회복불가차감을 제공자 분류대로 06 행으로 제출한다."""
    when = "2029-12-15T00:00:00.000+09:00"

    def fn(g):
        g.OTHER_CHANGES.append(change("chg-0701", when, "1101", "회복불가차감", "감소", "EXA", "0.01000000", TXID=source_txid))
        original = g.other_change

        def patched(s, r):
            if r["변동ID"] != "chg-0701":
                return original(s, r)
            s.emit(when, "06", "EXA", Decimal("0.01000000"), "잔고변동", "chg-0701", txid=row_txid)
        g.other_change = patched
    return fn


def lending_crypto_fee(g):
    """금전 대가 chg-0004에서 가상자산 수수료를 뗀다."""
    next(r for r in g.OTHER_CHANGES if r["변동ID"] == "chg-0004").update(수수료="0.00010000", 수수료자산="BTC")
    g.PRICES[("BTC", "2029-08-02T00:10:00.000+09:00")] = Decimal(160000000)


def provider_fee_row(g):
    """제공자기록 01 행 하나."""
    g.PROVIDER_RECORDS = [dict(ID="pv-0001", 일시="2029-06-01T00:00:00.000+09:00", 거래유형="01", 자산="EXA", 수량="0.00100000", 상대방구분="")]


def add_row(source_id, func, **changes):
    """생성기가 한 원천 기록의 행을 만든 직후 그 첫 행을 고친 행을 하나 더한다. 연간 집계는 더한 행으로 계산된다."""
    def change_fn(g):
        original = getattr(g, func)

        def patched(st, r, *args):
            n = len(st.rows)
            original(st, r, *args)
            if source_id in (r.get("변동ID"), r.get("체결ID"), r.get("입출금ID")):
                st.rows.append(dict(st.rows[n], **changes))
        setattr(g, func, patched)
    return change_fn


def no_price_99(row):
    """99 행만 시가없음으로 적는다(거래가액과 단가를 비운다)."""
    if row["거래유형"] != "99":
        return row
    return dict(row, 취득등거래가액="", 단가="", 가액산정방법="시가없음", 가격출처사업자번호="", 가격출처="")


# ---------------------------------------------------------------- 묶음 형태 바꾸기

def new_account_l1(pkg):
    """활동과 잔고가 없는 적합 등급 1 묶음(기준시점 잔고가 모두 0)."""
    pkg.mkdir(parents=True)
    files = []
    for kind in validator.L1_TYPES:
        schema = json.loads((SCHEMAS / "tables" / f"{kind}.json").read_text(encoding="utf-8"))
        write_table(pkg / f"{kind}.csv", [f["name"] for f in schema["fields"]], [])
        files.append({"path": f"{kind}.csv", "recordType": kind, "rows": 0, "bytes": 1, "hash": "sha256:" + "0" * 64})
    manifest = read_manifest(SAMPLE)
    manifest.update({"conformance": 1, "files": files})
    manifest.pop("references", None)
    write_manifest(pkg, manifest)
    rehash(pkg)


def build_new_account(tmp):
    new_account_l1(tmp / "pkg")
    return tmp / "pkg"


def build_l1_with_empty_l2(tmp):
    target = build_new_account(tmp)
    schema = json.loads((SCHEMAS / "tables" / "tax_statement.json").read_text(encoding="utf-8"))
    write_table(target / "tax_statement.csv", [f["name"] for f in schema["fields"]], [])
    m = read_manifest(target)
    m["files"].append({"path": "tax_statement.csv", "recordType": "tax_statement", "rows": 0, "bytes": 1, "hash": "sha256:" + "0" * 64})
    write_manifest(target, m)
    rehash(target)
    return target


def build_split(tmp):
    """거래명세를 두 파일로 나눈다(6.3)."""
    pkg = tmp / "pkg"
    shutil.copytree(SAMPLE, pkg)
    header, rows = read_table(pkg / "tax_statement.csv")
    (pkg / "tax_statement.csv").unlink()
    write_table(pkg / "tax_statement.0001.csv", header, rows[:8])
    write_table(pkg / "tax_statement.0002.csv", header, rows[8:])
    m = read_manifest(pkg)
    m["files"] = [e for e in m["files"] if e["path"] != "tax_statement.csv"] + [
        {"path": f"tax_statement.000{n}.csv", "recordType": "tax_statement", "part": n, "rows": 0, "bytes": 1, "hash": "sha256:" + "0" * 64}
        for n in (1, 2)]
    write_manifest(pkg, m)
    rehash(pkg)
    return pkg


def zip_of(tmp, extra=(), comment=b"", attrs=None, compression=zipfile.ZIP_DEFLATED, fp=None, methods=None):
    """예시 폴더를 ZIP으로 묶는다. extra는 (이름, 바이트)를 더하고, attrs는 이름별 external_attr를 바꾼다(extra 항목 포함).
    methods는 extra 항목의 이름별 압축 방식이다."""
    pkg = tmp / "pkg"
    if not pkg.exists():
        shutil.copytree(SAMPLE, pkg)
    z = tmp / "pkg.zip"
    attrs = attrs or {}
    with zipfile.ZipFile(fp or z, "w", compression=compression) as zf:
        for p in sorted(pkg.iterdir()):
            info = zipfile.ZipInfo(p.name, date_time=(2030, 3, 2, 10, 0, 0))
            info.compress_type = compression
            info.external_attr = attrs.get(p.name, (stat.S_IFREG | 0o644) << 16)
            zf.writestr(info, p.read_bytes())
        for name, data in extra:
            info = zipfile.ZipInfo(name, date_time=(2030, 3, 2, 10, 0, 0))
            kind = (stat.S_IFDIR | 0o755) << 16 if name.endswith("/") else (stat.S_IFREG | 0o644) << 16
            info.external_attr = attrs.get(name, kind)
            info.compress_type = (methods or {}).get(name, zipfile.ZIP_STORED)
            zf.writestr(info, data)
        zf.comment = comment
    return z


def build_zip_nul_name(tmp):
    """trades.csv 항목을 로컬 헤더와 중앙 디렉터리 모두 'trades.csv<NUL>.exe'라는 이름으로 넣는다.
    Python zipfile은 그 이름을 NUL 앞에서 잘라 trades.csv로 읽지만 다른 해석기는 다른 이름으로 읽는다."""
    pkg = tmp / "pkg"
    shutil.copytree(SAMPLE, pkg)
    (pkg / "trades.csv").rename(pkg / "trades.csvX.exe")
    z = zip_of(tmp)
    data = z.read_bytes()
    assert data.count(b"trades.csvX.exe") == 2
    z.write_bytes(data.replace(b"trades.csvX.exe", b"trades.csv\x00.exe"))
    return z


def build_dir_macosx(*names):
    """폴더 꼴 묶음에 __MACOSX 폴더를 두고 그 안에 names 항목을 만든다(names가 없으면 빈 폴더)."""
    def builder(tmp):
        pkg = tmp / "pkg"
        shutil.copytree(SAMPLE, pkg)
        (pkg / "__MACOSX").mkdir()
        for name in names:
            (pkg / "__MACOSX" / name).write_bytes(b"x")
        return pkg
    return builder


TAX_HEADER = ",".join(f["name"] for f in json.loads((SCHEMAS / "tables" / "tax_statement.json").read_text(encoding="utf-8"))["fields"])


def build_unused_tax_statement(data):
    """적합 등급 1 묶음에 넣지 않는 파일 tax_statement.csv를 주어진 바이트로 넣고 매니페스트를 맞춘다."""
    def builder(tmp):
        target = build_l1_with_empty_l2(tmp)
        (target / "tax_statement.csv").write_bytes(data)
        rehash(target)
        return target
    return builder


class Unseekable(io.RawIOBase):
    """앞으로 되돌아가 쓸 수 없는 출력. zipfile은 이때 데이터 기술자를 쓴다(macOS Finder의 ZIP과 같은 꼴)."""

    def __init__(self, raw):
        self.raw = raw

    def writable(self):
        return True

    def write(self, data):
        return self.raw.write(data)


def build_zip_descriptor(tmp):
    """macOS가 다시 압축한 ZIP처럼 데이터 기술자를 쓰고 __MACOSX/ 폴더 항목과 ._ 항목을 둔다(6.4가 넘기는 꼴)."""
    with open(tmp / "pkg.zip", "wb") as raw:
        zip_of(tmp, extra=[("__MACOSX/", b""), ("__MACOSX/._manifest.json", b"x"), ("__MACOSX/._trades.csv", b"x"), ("__MACOSX/._assets.csv", b"x")], fp=Unseekable(raw))
    return tmp / "pkg.zip"


def build_zip_prefixed(tmp):
    z = zip_of(tmp)
    z.write_bytes(b"PK\x03\x04 not a member" + z.read_bytes())
    return z


def build_zip_local_name(tmp):
    """첫 항목의 로컬 헤더 이름만 바꾼다(중앙 디렉터리의 이름은 그대로)."""
    z = zip_of(tmp)
    data = bytearray(z.read_bytes())
    data[30] = ord("X")
    z.write_bytes(bytes(data))
    return z


def build_zip_bigger(tmp):
    pkg = tmp / "pkg"
    shutil.copytree(SAMPLE, pkg)
    m = read_manifest(pkg)
    for entry in m["files"]:
        if entry["path"] == "trades.csv":
            entry["bytes"] = 10
    write_manifest(pkg, m)
    return zip_of(tmp)


def build_dir_appledouble(tmp):
    pkg = tmp / "pkg"
    shutil.copytree(SAMPLE, pkg)
    (pkg / "._trades.csv").write_bytes(b"x")
    return pkg


def build_negative_start(tmp):
    """적합 등급 1 묶음. EXA 잔고가 -1에서 시작해 회복불가차감으로 -1.5가 된다."""
    pkg = tmp / "pkg"
    new_account_l1(pkg)
    write_table(pkg / "assets.csv", read_table(pkg / "assets.csv")[0],
                [dict(자산ID="EXA", 자산심볼="EXA", 자산명="", 국세청자산코드="999999", 네트워크="EXA Mainnet", 컨트랙트="native", DTI="", 소수자릿수="8", 이전심볼="")])
    write_table(pkg / "balances.csv", ["기준시점", "자산", "수량"], [
        {"기준시점": "2029-01-01T00:00:00.000+09:00", "자산": "EXA", "수량": "-1.00000000"},
        {"기준시점": "2030-01-01T00:00:00.000+09:00", "자산": "EXA", "수량": "-1.50000000"},
    ])
    write_table(pkg / "other_changes.csv", read_table(pkg / "other_changes.csv")[0],
                [change("chg-0001", "2029-06-01T00:00:00.000+09:00", "", "회복불가차감", "감소", "EXA", "0.50000000")])
    rehash(pkg)
    return pkg


def tail_of(n):
    """krw_transfers.csv 끝에 길이 n인 행을 덧붙인다(같은 바이트라 압축이 잘 된다)."""
    def mutate(pkg):
        p = pkg / "krw_transfers.csv"
        p.write_bytes(p.read_bytes() + b"0" * n + b"\r\n")
    return mutate


long_tail = tail_of(3 << 20)


def build_zip_bomb(tmp):
    pkg = tmp / "pkg"
    shutil.copytree(SAMPLE, pkg)
    long_tail(pkg)
    rehash(pkg)
    return zip_of(tmp)


def build_minor_extra_column(tmp, value):
    """상위 MINOR 판(1.1.0)의 모르는 뒤쪽 열이 있는 묶음."""
    pkg = tmp / "pkg"
    shutil.copytree(SAMPLE, pkg)
    header, rows = read_table(pkg / "krw_transfers.csv")
    rows[0]["메모"] = value
    write_table(pkg / "krw_transfers.csv", header + ["메모"], rows)
    m = read_manifest(pkg)
    m["specificationVersion"] = "1.1.0"
    write_manifest(pkg, m)
    rehash(pkg)
    return pkg


# ---------------------------------------------------------------- 사례 이후 확인

def annual_rows(pkg):
    return {(r["대상연도"], r["자산ID"]): r for r in read_table(pkg / "annual_summary.csv")[1]}


def check_multi_year(pkg):
    a = annual_rows(pkg)
    return all(a[("2030", x)]["기초재고단가(거래소집계)"] and a[("2030", x)]["기초재고단가(거래소집계)"] == a[("2029", x)]["기말재고단가(거래소집계)"]
               for x in ("BTC", "EXA"))


def check_negative(pkg):
    a = annual_rows(pkg)
    return (a[("2029", "EXA")]["기말재고수량"] == "-0.20000000" and a[("2030", "EXA")]["기초재고수량"] == "-0.20000000"
            and a[("2030", "EXA")]["기초재고단가(거래소집계)"] == "" and a[("2030", "EXA")]["기말재고단가(거래소집계)"] == "")


def check_swap_back(pkg):
    exb = annual_rows(pkg)[("2029", "EXB")]
    return exb["기타증가수량"] == "2.21000000" and exb["기타감소수량"] == "2.21000000"


def check_provider_records(pkg):
    exa = annual_rows(pkg)[("2029", "EXA")]
    return exa["기타증가수량"] == "0.00000000" and exa["기타감소수량"] == "0.00000000" and exa["이전상속외수량"] == "1.00000000"


def statement(pkg):
    return read_table(pkg / "tax_statement.csv")[1]


def check_order_row(pkg):
    rows = [r for r in statement(pkg) if r["원천기록종류"] == "주문"]
    return len(rows) == 1 and rows[0]["원천기록ID"] == "order-0004" and rows[0]["거래수량"] == "0.03000000"


def check_krw_fee(pkg):
    rows = [r for r in statement(pkg) if r["원천기록ID"] == "fill-0401"]
    return [r["거래유형"] for r in rows] == ["03", "04"] and rows[1]["취득등수수료"] == "5000"


def check_no_price(pkg):
    row = next(r for r in statement(pkg) if r["원천기록ID"] == "chg-0501")
    return row["가액산정방법"] == "시가없음" and row["취득등거래가액"] == "" and row["단가"] == ""


def opening_cost_2030(**changes):
    """2030년 BTC 행의 기초재고단가 등을 바꾼다."""
    return edit_rows("annual_summary.csv", lambda rows: [dict(r, **changes) if (r["대상연도"], r["자산ID"]) == ("2030", "BTC") else r for r in rows])


def duplicate_order_as_fill(rows):
    order = next(r for r in rows if r["원천기록종류"] == "주문")
    return rows + [dict(order, 명세ID="TR:fill-0005:1", 원천기록종류="체결", 원천기록ID="fill-0005")]


def add_money_row(명세ID, 원천기록종류, 원천기록ID, 거래일시, 거래전잔고):
    """금전 대여 대가 행(OC:chg-0004:1, 가액 5000)을 본떠 다른 원천 기록의 05 행을 그 일시에 더하고 연간 집계의 대여가액을 맞춘다.
    원천 기록의 일시와 관련자산 잔고를 맞추어 다른 검사가 걸리지 않게 한다."""
    def rows_fn(rows):
        new = dict(next(r for r in rows if r["명세ID"] == "OC:chg-0004:1"), 명세ID=명세ID, 거래일시=거래일시,
                   원천기록종류=원천기록종류, 원천기록ID=원천기록ID, 거래전잔고=거래전잔고, 거래후잔고=거래전잔고)
        return [r for r in rows if r["거래일시"] <= 거래일시] + [new] + [r for r in rows if r["거래일시"] > 거래일시]
    return chain(edit_rows("tax_statement.csv", rows_fn), edit_row("annual_summary.csv", "자산ID", "BTC", 대여가액="160000"))


def annual_zero_row(대상연도, 자산ID, 자산코드):
    """연간 집계에 수량과 가액이 모두 0인 행을 끝에 더한다."""
    def fn(rows):
        row = {k: ("0.00000000" if "수량" in k else "0") for k in rows[0]}
        row.update({"대상연도": 대상연도, "자산ID": 자산ID, "자산코드": 자산코드, "자산심볼": 자산ID, "기초재고단가(거래소집계)": "",
                    "증가단가(거래소집계)": "", "기말재고단가(거래소집계)": "", "기초재고수정여부": "N"})
        return rows + [row]
    return edit_rows("annual_summary.csv", fn)


def change_txid(source_txid, row_txid):
    """잔고 변동 chg-0001(스테이킹보상)의 TXID와 그 99 행의 TXID를 바꾼다. 잔고는 바뀌지 않는다."""
    return chain(edit_row("other_changes.csv", "변동ID", "chg-0001", TXID=source_txid),
                 edit_row("tax_statement.csv", "명세ID", "OC:chg-0001:1", TXID=row_txid))


# ---------------------------------------------------------------- 사례

CASES = []


def case(name, mutate=None, errors=(), warnings=(), exit_code=None, rehash_after=True, builder=None, absent=(), check=None, contains=()):
    """contains의 각 문자열은 검증 결과 어느 항목의 메시지에든 들어 있어야 한다(같은 코드의 다른 검사와 구별한다)."""
    CASES.append(dict(name=name, mutate=mutate, errors=set(errors), warnings=set(warnings), exit_code=exit_code,
                      rehash=rehash_after, builder=builder, absent=set(absent), check=check, contains=tuple(contains)))


case("예시 그대로", errors=(), exit_code=0, absent={"C1", "T4", "A2", "A3", "T5", "T8"})
case("잔고 하나 바꿈", edit_text("balances.csv", "0.06470000", "0.06471000"), errors={"C1"})
case("BOM 없음", lambda p: (p / "trades.csv").write_bytes((p / "trades.csv").read_bytes()[3:]), errors={"F2"})
case("LF 줄바꿈", lambda p: (p / "trades.csv").write_bytes((p / "trades.csv").read_bytes().replace(b"\r\n", b"\n")), errors={"F2"})
case("머리 행 바꿈", edit_text("trades.csv", "체결ID,주문ID", "체결 ID,주문ID"), errors={"F2"})
case("해시 불일치", edit_text("trades.csv", "7003500", "7003501"), errors={"F6"}, rehash_after=False)
case("거래후잔고 오류", edit_row("tax_statement.csv", "명세ID", "TR:fill-0001:1", 거래후잔고="0.15000001"), errors={"T2"})
case("연간 양도등가액 오류", edit_rows("annual_summary.csv", lambda rows: [dict(r, 양도등가액=str(int(r["양도등가액"]) + 1)) if r["자산ID"] == "BTC" else r for r in rows]), errors={"A2"})
case("음수 수수료", edit_text("trades.csv", "3500,KRW", "-3500,KRW"), errors={"F3"})
case("지수 표기", edit_text("trades.csv", "7000000,7003500", "7E+6,7003500"), errors={"F3"})
case("기간 밖 일시", edit_text("trades.csv", "2029-01-10T14:03:27.481", "2028-12-31T23:59:59.999"), errors={"F7"})
case("오프셋 없음", edit_text("trades.csv", "2029-01-10T14:03:27.481+09:00", "2029-01-10T14:03:27.481Z"), errors={"F3"})
case("체결ID 중복", edit_text("trades.csv", "fill-0002,", "fill-0001,"), errors={"F5"})
case("TXID 빠짐", edit_row("asset_transfers.csv", "입출금ID", "va-0001", TXID=""), errors={"R2"})
case("기준일 보유수량 오류", edit_row("opening_holdings.csv", "자산ID", "BTC", 보유수량="0.20000000"), errors={"O1"})
case("비고 수식 시작", edit_row("trades.csv", "체결ID", "fill-0001", 비고="=SUM(A1)"), errors={"F3"})
case("비고 전각 수식 시작", edit_row("trades.csv", "체결ID", "fill-0001", 비고="＝1+1"), errors={"F3"})
case("비고 방향 제어 문자", edit_row("trades.csv", "체결ID", "fill-0001", 비고="가‮나"), errors={"F3"})
case("원천 기록 없음", edit_row("tax_statement.csv", "원천기록ID", "fill-0002", 원천기록ID="fill-9999"), errors={"T3"})
case("기준시점 미등재", edit_text("balances.csv", "2030-01-01T00:00:00.000+09:00,EXA", "2029-12-31T00:00:00.000+09:00,EXA"), errors={"F6"})
case("방향 규칙", edit_row("other_changes.csv", "변동ID", "chg-0001", 방향="감소"), errors={"R3"})
case("02 행에 양도등가액", edit_row("tax_statement.csv", "명세ID", "TR:fill-0001:1", 양도등거래가액="1", 양도등수수료="0"), errors={"T1"})
case("파일 누락", lambda p: (p / "other_changes.csv").unlink(), errors={"F1"})
case("필수 칸 빈 체결수량", edit_row("trades.csv", "체결ID", "fill-0001", 체결수량=""), errors={"F4"}, exit_code=1)
case("필수 칸 빈 거래유형", edit_row("tax_statement.csv", "명세ID", "TR:fill-0001:1", 거래유형=""), errors={"F4"}, exit_code=1)
case("빠진 매도 행", edit_rows("tax_statement.csv", lambda rows: [r for r in rows if r["원천기록ID"] != "fill-0005"]), errors={"T4"})
case("06 행 TXID 빠짐", edit_row("tax_statement.csv", "명세ID", "AT:va-0001:1", TXID=""), errors={"T4"})
case("02 행에 대여대가 행구분", edit_row("tax_statement.csv", "명세ID", "TR:fill-0001:1", 행구분="대여대가"), errors={"T1"})
case("나누지 않은 파일에 part", edit_manifest(lambda m: m["files"][1].update(part=7)), errors={"F6"}, rehash_after=False)
case("따옴표 없는 큰따옴표", lambda p: (p / "trades.csv").write_bytes((p / "trades.csv").read_bytes().replace(b"3500,KRW,\r\n", b'3500,KRW,ab"c\r\n', 1)), errors={"F2"})
case("자기 자신 대체", edit_manifest(lambda m: m.update(packageType="correction", supersedes=m["packageId"], correction={"reason": "시험"})), errors={"F6"}, rehash_after=False)
# 바뀐 기대: x- 키가 있다는 것만으로는 P4를 내지 않는다(값이 12.1의 정보로 보일 때만 낸다).
case("안쪽 x- 키 허용", edit_manifest(lambda m: m["provider"].update({"x-region": "KR"})), errors=set(), exit_code=0, rehash_after=False, absent={"P4"})
case("대소문자 x- 키 허용", edit_manifest(lambda m: m.update({"x-buildInfo": "v1"})), errors=set(), exit_code=0, rehash_after=False, absent={"P4"})
case("기준일 보유분 KRW 행", edit_rows("opening_holdings.csv", lambda rows: rows + [dict(rows[0], 자산ID="KRW", 자산코드="000000", 자산심볼="KRW", 보유수량="1000000")]), errors={"O1"})
case("매니페스트 중복 키", lambda p: (p / "manifest.json").write_text((p / "manifest.json").read_text(encoding="utf-8").replace('"packageType": "test",', '"packageType": "test",\n  "packageType": "original",', 1), encoding="utf-8"), errors={"F6"}, rehash_after=False)
case("자산 목록에 없는 자산", edit_row("trades.csv", "체결ID", "fill-0002", 자산="XYZ"), errors={"R4"})
case("자산 목록에 KRW", edit_rows("assets.csv", lambda rows: rows + [dict(rows[0], 자산ID="KRW", 자산심볼="KRW")]), errors={"R4"})
case("연간 집계 다른 연도", edit_rows("annual_summary.csv", lambda rows: [dict(rows[0], 대상연도="2028")] + rows), errors={"A1"})
case("기축환산 가격 출처 불일치", edit_rows("tax_statement.csv", lambda rows: [dict(r, 가격출처사업자번호="0000000009") if r["가액산정방법"] == "기축환산" else r for r in rows]), errors={"T1"})
case("금전 대여 대가 행에 심볼", edit_rows("tax_statement.csv", lambda rows: [dict(r, 자산심볼="BTC") if r["거래유형"] == "05" and not r["자산ID"] else r for r in rows]), errors={"T1"})
case("대여대가 99 행 수수료 0", edit_rows("tax_statement.csv", lambda rows: [dict(r, 취득등수수료="0") if r["행구분"] == "대여대가" else r for r in rows]), errors={"T1"})
case("ZIP 운영체제 항목", builder=lambda tmp: zip_of(tmp, extra=[("__MACOSX/._trades.csv", b"x"), (".DS_Store", b"x")]), errors=set(), warnings={"P2"}, exit_code=0)
case("ZIP 항목이 선언보다 큼", builder=build_zip_bigger, errors={"F6"})
case("빈 계정(기준시점 잔고 0)", builder=build_new_account, errors=set(), exit_code=0)
case("토큰 전환 뒤 매도", builder=scenario(token_swap_then_sell), errors=set(), exit_code=0, absent={"A3", "A2"})
case("소액전환과 입금취소(원화 음수 잔고)", builder=scenario(dust_and_reversal), errors=set(), exit_code=0, absent={"C1", "A2", "A3"})
case("같은 일시, 장부순번 없음", builder=scenario(same_instant_without_sequence), errors=set(), exit_code=0, absent={"C5"})
case("L1 묶음의 빈 세무 명세 파일", builder=build_l1_with_empty_l2, errors=set(), warnings={"P3"}, exit_code=0)

# ---- 여러 해, 파일 나누기, 정정 묶음
case("여러 해 묶음(2029~2030)", builder=scenario(multi_year, trades_2030), errors=set(), exit_code=0, absent={"A1", "A2", "A3", "A4", "A5", "C2"}, check=check_multi_year)
case("2030년 기초재고단가가 전년도 기말재고단가와 다름", builder=scenario(multi_year, trades_2030), mutate=opening_cost_2030(**{"기초재고단가(거래소집계)": "100"}), errors={"A6"})
case("2030년 기초재고단가를 이용자가 고침(수정여부 Y)", builder=scenario(multi_year, trades_2030), mutate=opening_cost_2030(**{"기초재고단가(거래소집계)": "100", "기초재고수정여부": "Y"}), errors=set(), exit_code=0, absent={"A6"})
case("2030년 기초재고단가 불일치(D.5-10 적음)", builder=scenario(multi_year, trades_2030), mutate=chain(declare("D.5-10"), opening_cost_2030(**{"기초재고단가(거래소집계)": "100"})), errors=set(), warnings={"T8"}, exit_code=0, absent={"A6"})
case("파일 나누기(거래명세 두 파일)", builder=build_split, errors=set(), exit_code=0, absent={"F1", "F6", "F8"})
case("정정 묶음", correction([{"recordType": "trades", "change": "modified", "ids": ["fill-0001"]}, {"recordType": "trades", "change": "removed", "ids": ["fill-0999"]}]), errors=set(), exit_code=0, rehash_after=False, absent={"P5", "P1"})
case("정정 묶음이 삭제한 기록이 남음", correction([{"recordType": "trades", "change": "removed", "ids": ["fill-0001"]}]), errors=set(), warnings={"P5"}, exit_code=0, rehash_after=False)
case("최초 묶음에 supersedes", edit_manifest(lambda m: m.update(packageType="original", supersedes=OTHER_ID)), errors={"F6"}, rehash_after=False)
case("최초 묶음(supersedes와 correction 없음)", edit_manifest(lambda m: m.update(packageType="original")), errors=set(), exit_code=0, rehash_after=False, absent={"F6", "P1"})

# ---- 기타증감과 잔고
case("제공자기록 행(기타증감은 한 건으로)", builder=scenario(provider_records), errors=set(), warnings={"T3"}, exit_code=0, absent={"A2", "A3", "T6"}, check=check_provider_records)
case("음수 가상자산 잔고와 연간 집계", builder=scenario(multi_year, negative_balance), errors=set(), warnings={"C5"}, exit_code=0, absent={"A2", "A3", "A4", "F3"}, check=check_negative)
case("되돌림 토큰 전환", builder=scenario(swap_back), errors=set(), exit_code=0, absent={"A1", "A2", "A3"}, check=check_swap_back)

# ---- 주문 단위 행(D.5-2)
case("주문 단위 행(D.5-2 적음)", builder=scenario(order_level("D.5-2")), errors=set(), exit_code=0, absent={"T1", "T4", "A2", "T6", "T8"}, check=check_order_row)
# 바뀐 기대: D.5-2를 밝히지 않으면 체결을 주문 한 건으로 묶지 않으므로 체결마다 행이 없고(T4) 기타증감도 체결마다 계산한다(A2).
case("주문 단위 행(D.5-2 안 적음)", builder=scenario(order_level()), errors={"T1", "T4", "A2"}, contains=("원천 기록에 대응하는 거래명세 행이 없다: 체결",))
case("주문 행과 체결 행을 함께", builder=scenario(order_level("D.5-2")), mutate=edit_rows("tax_statement.csv", duplicate_order_as_fill), errors={"T4"})
# 바뀐 기대: 수수료자산은 수수료가 0보다 큰 체결끼리 비교한다.
case("수수료 0인 체결의 수수료자산은 달라도 됨", builder=scenario(order_level("D.5-2"), fill_fee("fill-0005", "0", "BTC", "1600000")), errors=set(), exit_code=0, absent={"T4"})
case("수수료 0인 체결의 수수료자산은 비워도 됨", builder=scenario(order_level("D.5-2"), fill_fee("fill-0005", "0", "", "1600000")), errors=set(), exit_code=0, absent={"T4"})
case("마지막 체결의 수수료가 0이고 앞 체결이 가상자산 수수료를 냄", builder=scenario(order_level("D.5-2"), fill_fee("fill-0004", "0.00001000", "BTC", "3200000"), fill_fee("fill-0005", "0", "", "1600000")), errors=set(), exit_code=0, absent={"T4"})
case("수수료를 낸 체결의 수수료자산이 다름", builder=scenario(order_level("D.5-2")), mutate=edit_row("trades.csv", "체결ID", "fill-0005", 수수료="0.00001000", 수수료자산="BTC"), errors={"T4"}, contains=("주문 단위로 옮겨 적을 수 없다",))
case("주문 체결의 수수료가 모두 0(수수료자산이 달라도 됨)", builder=scenario(order_level("D.5-2"), fill_fee("fill-0004", "0", "KRW", "3200000"), fill_fee("fill-0005", "0", "", "1600000")), errors=set(), exit_code=0, absent={"T4"})
case("주문 체결 사이의 입금(D.5-2 적음, 거래전잔고는 마지막 체결 자리)", builder=scenario(order_level("D.5-2"), deposit_between_fills), errors=set(), exit_code=0, absent={"T4", "T6"})
case("3월과 12월에 체결한 가상자산 마켓 주문(D.5-2 적음)", builder=scenario(crypto_order_spread), errors=set(), exit_code=0, absent={"T4", "T5", "T6"})

# ---- 제출 차이 선언(9.1)
case("보유만 한 자산의 연간 집계 행 빠짐", builder=scenario(held_only()), mutate=edit_rows("annual_summary.csv", lambda rows: [r for r in rows if r["자산ID"] != "HLD"]), errors={"A1"})
case("보유만 한 자산의 행 빠짐(D.5-17 적음)", builder=scenario(held_only("D.5-17")), mutate=edit_rows("annual_summary.csv", lambda rows: [r for r in rows if r["자산ID"] != "HLD"]), errors=set(), warnings={"T8"}, exit_code=0, absent={"A1"})
case("기말재고수량이 잔고와 다름(D.5-14 적음)", chain(declare("D.5-14"), edit_row("annual_summary.csv", "자산ID", "BTC", 기말재고수량="0.06370000", 기타감소수량="0.00100000")), errors=set(), warnings={"T8"}, exit_code=0, absent={"A3", "A2"})
case("기말재고수량 내부 산식 불일치(D.5-14 적어도 오류)", chain(declare("D.5-14"), edit_row("annual_summary.csv", "자산ID", "BTC", 기말재고수량="0.06370000")), errors={"A3"}, warnings={"T8"})
case("알 수 없는 D.5 번호", declare("D.5-21"), errors=set(), warnings={"P3"}, exit_code=0, rehash_after=False)
# 대조 사례: 표 4에서 그 검사에 묶이지 않은 사항을 밝혀도 오류이다.
case("끝난 주문의 수수료 행이 수수료보다 큼", builder=scenario(order_only("order-0003"), patch_rows("fill-0003", lambda r: dict(r, 거래수량="0.00019000", 거래후잔고="0.11381000") if r["행구분"] == "가상자산수수료" else r, "trade")), errors={"T4"}, absent={"T8"}, contains=("거래수량이 원천 기록의 수량과 다르다",))
EXTRA_LARGER = add_row("fill-0005", "trade", 명세ID="OR:order-0004:2", 거래수량="0.04000000", 거래후잔고="0.05470000")
case("끝난 주문에 더 큰 여분의 행(맞는 행이 앞)", builder=scenario(order_level("D.5-2"), EXTRA_LARGER), errors={"T4"}, contains=("표 1이 이 원천 기록에 정하지 않은 행이다",))
case("끝난 주문에 더 큰 여분의 행(맞는 행이 뒤)", builder=scenario(order_level("D.5-2"), EXTRA_LARGER), mutate=edit_rows("tax_statement.csv", swap_order_quantities), errors={"T4"}, contains=("표 1이 이 원천 기록에 정하지 않은 행이다",))
case("거래한 자산의 연간 집계 행 빠짐(D.5-17은 낮추지 않음)", chain(declare("D.5-17"), edit_rows("annual_summary.csv", lambda rows: [r for r in rows if r["자산ID"] != "BTC"])), errors={"A1"}, absent={"T8"})
case("기준일 보유수량 오류(D.5-19는 O1을 낮추지 않음)", chain(declare("D.5-19"), edit_row("opening_holdings.csv", "자산ID", "BTC", 보유수량="0.20000000")), errors={"O1"}, absent={"T8"})
case("기말재고수량이 잔고와 다름(D.5-8은 A3를 낮추지 않음)", chain(declare("D.5-8"), edit_row("annual_summary.csv", "자산ID", "BTC", 기말재고수량="0.06370000", 기타감소수량="0.00100000")), errors={"A3"}, warnings={"T8"})
case("양도등수량 오류(D.5-6은 양도등을 낮추지 않음)", chain(declare("D.5-6"), edit_row("annual_summary.csv", "자산ID", "BTC", 양도등수량="0.06640000")), errors={"A2"}, absent={"T8"})
case("연간 집계의 KRW 행", annual_zero_row("2029", "KRW", "000000"), errors={"A1"})
# KRW 행과 대상 기간 밖 연도의 행은 부속서 D.5의 사항이 아니므로 밝혀도 오류이다.
case("연간 집계의 KRW 행(D.5-10 적어도 오류)", chain(declare("D.5-10"), annual_zero_row("2029", "KRW", "000000")), errors={"A1"}, absent={"T8"})
case("대상 기간 밖 연도의 연간 집계 행(D.5-19 적어도 오류)", chain(declare("D.5-19"), annual_zero_row("2030", "EXA", "999999")), errors={"A1"}, absent={"T8"})
case("적지 않는 가상자산의 연간 집계 행(D.5-10 적음)", chain(declare("D.5-10"), edit_rows("assets.csv", lambda rows: rows + [dict(rows[-1], 자산ID="ZZZ", 자산심볼="ZZZ")]), annual_zero_row("2029", "ZZZ", "999999")), errors=set(), warnings={"T8"}, exit_code=0, absent={"A1"})
case("토큰 전환으로 잔고만 바뀐 자산의 행 빠짐(D.5-17 적음)", builder=scenario(held_then_swapped), mutate=edit_rows("annual_summary.csv", lambda rows: [r for r in rows if r["자산ID"] != "HLD"]), errors=set(), warnings={"T8"}, exit_code=0, absent={"A1"})

# ---- 보상, 수수료, 시가없음
case("스테이킹보상 05·99 행(같은 가액)", builder=scenario(staking_as_lending), errors=set(), exit_code=0, absent={"T4", "T5"})
case("스테이킹보상 05·99 행(다른 가액)", builder=scenario(staking_as_lending, patch_rows("chg-0001", lambda r: dict(r, 취득등거래가액="48001") if r["거래유형"] == "99" else r)), errors=set(), warnings={"T5"}, exit_code=0)
case("잔고 변동의 가상자산 수수료 행", builder=scenario(staking_fee), errors=set(), exit_code=0, absent={"T5"})
case("잔고 변동의 가상자산 수수료 행 빠짐", builder=scenario(staking_fee, patch_rows("chg-0001", drop_fee_rows)), errors=set(), warnings={"T5"}, exit_code=0)
case("보상 99 행에 수수료 원화 가액을 적지 않음", builder=scenario(staking_fee, patch_rows("chg-0001", lambda r: dict(r, 취득등수수료="0") if r["거래유형"] == "99" else r)), errors=set(), warnings={"T5"}, exit_code=0)
case("가상자산 마켓 매수의 수수료 행 빠짐", builder=scenario(patch_rows("fill-0003", drop_fee_rows, "trade")), errors={"T4"})
case("가상자산 마켓 매도의 수수료 행", builder=scenario(crypto_sell_with_fee), errors=set(), exit_code=0, absent={"T4", "T5"})
case("가상자산 마켓 매도의 수수료 행 빠짐", builder=scenario(crypto_sell_with_fee, patch_rows("fill-0402", drop_fee_rows, "trade")), errors=set(), warnings={"T5"}, exit_code=0, absent={"T4"})
case("교환거래 수수료를 03 행에 적음(매수)", fee_on_03_row, errors=set(), warnings={"T5"}, exit_code=0)
case("가상자산 마켓의 원화 수수료", builder=scenario(krw_fee_on_crypto_market), errors=set(), exit_code=0, absent={"T4", "T5"}, check=check_krw_fee)
case("시가없음 에어드랍", builder=scenario(airdrop_without_price), errors=set(), warnings={"A5"}, exit_code=0, absent={"T1"}, check=check_no_price)
case("스테이킹보상 05 행의 거래수량이 원천 기록과 다름", builder=scenario(staking_as_lending, patch_rows("chg-0001", lambda r: dict(r, 거래수량="5.00000000", 단가="9600") if r["거래유형"] == "05" else r)), errors={"T4"}, contains=("거래수량이 원천 기록의 수량과 다르다",))
case("스테이킹보상 05 행의 거래수량이 다름(D.5-18 적음)", builder=scenario(staking_as_lending, patch_rows("chg-0001", lambda r: dict(r, 거래수량="5.00000000", 단가="9600") if r["거래유형"] == "05" else r)), mutate=declare("D.5-18"), errors=set(), warnings={"T8"}, exit_code=0)
# 바뀐 기대: 대여대가 두 행의 같은 가액은 서식의 규칙이므로 오류이다.
case("대여대가 99 행만 시가없음(05 행과 가액이 다름)", builder=scenario(patch_rows("chg-0003", no_price_99)), errors={"T4"}, warnings={"A5"}, contains=("05 행과 99 행의 가액이 다르다",))
case("잔고 변동 99 행의 TXID가 원천 기록과 다름", change_txid("ab" * 32, "cd" * 32), errors={"T4"}, contains=("TXID가 원천 기록의 TXID와 다르다",))
case("잔고 변동 99 행의 TXID가 다름(D.5-18 적음)", chain(declare("D.5-18"), change_txid("ab" * 32, "cd" * 32)), errors=set(), warnings={"T8"}, exit_code=0)
case("잔고 변동 99 행의 TXID가 대소문자만 다름", change_txid("ab" * 32, "AB" * 32), errors=set(), warnings={"T5"}, exit_code=0, absent={"T4"}, contains=("TXID 표기가 원천 기록과 다르다",))
case("원천 기록에 TXID가 없는 99 행에 TXID", edit_row("tax_statement.csv", "명세ID", "OC:chg-0001:1", TXID="ab" * 32), errors=set(), warnings={"T5"}, exit_code=0, contains=("원천 기록에 TXID가 없으면",))
case("원천 기록에 TXID가 있는 99 행에 TXID 없음", edit_row("other_changes.csv", "변동ID", "chg-0001", TXID="ab" * 32), errors=set(), warnings={"T5"}, exit_code=0, contains=("원천 기록의 TXID를 적는",))
case("체결 원천에 다른 자산의 행", builder=scenario(add_row("fill-0001", "trade", 명세ID="TR:fill-0001:2", 자산ID="EXA", 자산코드="999999", 자산심볼="EXA", 거래전잔고="1.50000000", 거래수량="0.10000000",
                                                          거래후잔고="1.60000000", 단가="5000000", 취득등거래가액="500000", 취득등수수료="0")), errors={"T4"}, contains=("행의 자산이 원천 기록의 자산이 아니다",))
case("입출금 원천에 다른 자산의 행", builder=scenario(add_row("va-0002", "transfer", 명세ID="AT:va-0002:2", 자산ID="BTC", 자산코드="000145", 자산심볼="BTC", 거래전잔고="0.09470000", 거래수량="0.00100000",
                                                           거래후잔고="0.09570000")), errors={"T4"}, contains=("행의 자산이 원천 기록의 자산이 아니다",))
case("체결 자산으로 낸 수수료 행의 단가(체결가격)", builder=scenario(fee_in_traded_asset), errors=set(), exit_code=0, absent={"T4", "T5", "T7"})
case("심볼을 함께 쓰는 두 자산", builder=scenario(shared_symbol), errors=set(), exit_code=0, absent={"T5", "F3", "R4"})

# ---- 원화 가액과 서식 ⑦
case("기축환산 가액 계산 불일치", edit_row("tax_statement.csv", "명세ID", "TR:fill-0003:1", 기축자산원화가격="142000001"), errors={"T1"})
case("기축환산 가액 계산 불일치(D.5-3 적음)", chain(declare("D.5-3"), edit_row("tax_statement.csv", "명세ID", "TR:fill-0003:1", 기축자산원화가격="142000001")), errors=set(), warnings={"T8"}, exit_code=0)
case("외화환산에 외화통화 없음", edit_rows("tax_statement.csv", lambda rows: [dict(r, 가액산정방법="외화환산", 환율="142000000") if r["가액산정방법"] == "기축환산" else r for r in rows]), errors={"T1"})
case("외화환산(외화통화 있음)", edit_rows("tax_statement.csv", lambda rows: [dict(r, 가액산정방법="외화환산", 환율="142000000", 외화통화="USD") if r["가액산정방법"] == "기축환산" else r for r in rows]), errors=set(), exit_code=0)
case("basePriceProviderBRNO 배열", edit_manifest(lambda m: m["provider"].update(basePriceProviderBRNO=[{"from": "2029-01-01T00:00:00.000+09:00", "brno": "0000000001"}, {"from": "2029-07-01T00:00:00.000+09:00", "brno": "0000000003"}])), errors=set(), exit_code=0, rehash_after=False)
case("basePriceProviderBRNO 배열 순서 틀림", edit_manifest(lambda m: m["provider"].update(basePriceProviderBRNO=[{"from": "2029-07-01T00:00:00.000+09:00", "brno": "0000000003"}, {"from": "2029-01-01T00:00:00.000+09:00", "brno": "0000000001"}])), errors={"F6"}, rehash_after=False)
case("basePriceProviderBRNO 배열에 적용할 값 없음", edit_manifest(lambda m: m["provider"].update(basePriceProviderBRNO=[{"from": "2029-04-01T00:00:00.000+09:00", "brno": "0000000001"}])), errors={"T1"}, rehash_after=False)
case("basePriceProviderBRNO 배열(앞선 from 가운데 가장 늦은 항목)", edit_manifest(lambda m: m["provider"].update(basePriceProviderBRNO=[{"from": "2028-10-01T00:00:00.000+09:00", "brno": "0000000009"}, {"from": "2029-01-01T00:00:00.000+09:00", "brno": "0000000001"}])), errors=set(), exit_code=0, rehash_after=False)
case("basePriceProviderBRNO 배열(가장 늦은 항목과 다름)", edit_manifest(lambda m: m["provider"].update(basePriceProviderBRNO=[{"from": "2028-10-01T00:00:00.000+09:00", "brno": "0000000001"}, {"from": "2029-01-01T00:00:00.000+09:00", "brno": "0000000009"}])), errors={"T1"}, rehash_after=False, contains=("가격출처사업자번호가 이 거래일시의",))

# ---- 원천 기록과 거래명세 행
case("2029년 전에 시작하는 묶음", builder=scenario(starts_before_2029), errors=set(), exit_code=0)
case("2029년 전 거래의 세무 명세 행", builder=scenario(starts_before_2029), mutate=edit_rows("tax_statement.csv", add_pre_2029_row), errors={"T1"})
case("원화 입출금을 원천으로 한 05 행", edit_row("tax_statement.csv", "명세ID", "OC:chg-0004:1", 원천기록종류="원화입출금", 원천기록ID="krw-0001"), errors={"T4"}, contains=("원화 입출금으로는 세무 명세 행을 만들지 않는다",))
# 다른 T4가 함께 나지 않도록 원천 기록의 일시와 관련자산 잔고를 맞춘 사례.
case("원화 입출금을 원천으로 한 05 행(이 검사만 걸림)", add_money_row("KT:krw-0001:1", "원화입출금", "krw-0001", "2029-01-05T09:12:33.120+09:00", "0.10000000"), errors={"T4"}, absent={"T6", "A2"}, contains=("원화 입출금으로는 세무 명세 행을 만들지 않는다",))
case("대여대가가 아닌 원화 변동을 원천으로 한 05 행(이 검사만 걸림)", add_money_row("OC:chg-0002:1", "잔고변동", "chg-0002", "2029-07-10T03:00:00.000+09:00", "0.09371000"), errors={"T4"}, absent={"T6", "A2"}, contains=("원천 기록은 자산이 KRW인 대여대가 변동이어야 한다",))
case("TXID 대소문자와 0x만 다름", edit_row("tax_statement.csv", "명세ID", "AT:va-0002:1", TXID="9A7B6C5D4E3F20112233445566778899AABBCCDDEEFF00112233445566770000"), errors=set(), warnings={"T5"}, exit_code=0)
case("TXID 다름", edit_row("tax_statement.csv", "명세ID", "AT:va-0002:1", TXID="ab" * 32), errors={"T4"})
case("TXID 다름(D.5-18 적음)", chain(declare("D.5-18"), edit_row("tax_statement.csv", "명세ID", "AT:va-0002:1", TXID="ab" * 32)), errors=set(), warnings={"T8"}, exit_code=0)
case("내부 이전", builder=scenario(internal_transfer), errors=set(), exit_code=0, absent={"T4", "T5"})
case("내부 이전 행에 TXID", builder=scenario(internal_transfer), mutate=edit_row("tax_statement.csv", "명세ID", "AT:va-0201:1", TXID="internal-0201"), errors=set(), warnings={"T5"}, exit_code=0)
case("입금취소의 원거래가 체결", builder=scenario(reversal("chg-0701", "BTC", "0.00100000", "체결:fill-0004")), errors={"R3"})
case("입금취소 수량이 원거래보다 큼", builder=scenario(reversal("chg-0702", "EXA", "0.30000000", "가상자산입출금:va-0002")), errors=set(), warnings={"R5"}, exit_code=0)
case("연간 집계 자산심볼이 자산 목록과 다름", edit_row("annual_summary.csv", "자산ID", "EXA", 자산심볼="EXZ"), errors=set(), warnings={"T5"}, exit_code=0)
case("거래명세 자산코드가 자산 목록과 다름", edit_row("tax_statement.csv", "명세ID", "TR:fill-0002:1", 자산코드="000999"), errors=set(), warnings={"T5"}, exit_code=0, absent={"T1"})
case("2호공시인데 시가출처 없음", edit_row("opening_holdings.csv", "자산ID", "EXA", 시가출처=""), errors={"O2"})
case("이전심볼 형식 틀림", edit_row("assets.csv", "자산ID", "EXA", 이전심볼="OLD(2029-06-01까지)"), errors={"R4"})
case("999999 자산에 컨트랙트 없음", edit_row("assets.csv", "자산ID", "EXA", 컨트랙트=""), errors={"R4"})

# ---- 형식과 묶음(F, P)
case("큰따옴표로 감싼 빈 값", lambda p: (p / "trades.csv").write_bytes((p / "trades.csv").read_bytes().replace(b"3500,KRW,\r\n", b'3500,KRW,""\r\n', 1)), errors={"F2"})
case("비고에 U+2028", edit_row("trades.csv", "체결ID", "fill-0001", 비고="가 나"), errors={"F3"})
case("ZIP의 .memo.txt", builder=lambda tmp: zip_of(tmp, extra=[(".memo.txt", b"memo")]), errors={"F1"})
case("ZIP 주석", builder=lambda tmp: zip_of(tmp, comment=b"note"), errors={"F1"})
case("ZIP 심볼릭 링크 항목", builder=lambda tmp: zip_of(tmp, attrs={"assets.csv": (stat.S_IFLNK | 0o777) << 16}), errors={"F1"})
case("ZIP 데이터 기술자와 __MACOSX 폴더(Finder 꼴)", builder=build_zip_descriptor, errors=set(), warnings={"P2"}, exit_code=0)
case("ZIP 앞에 덧붙인 바이트", builder=build_zip_prefixed, errors={"F1"})
case("ZIP 로컬 헤더 이름 다름", builder=build_zip_local_name, errors={"F1"})
case("ZIP __MACOSX에 매니페스트에 없는 파일", builder=lambda tmp: zip_of(tmp, extra=[("__MACOSX/._notes.txt", b"x")]), errors={"F1"})
case("ZIP __MACOSX/ 폴더 항목", builder=lambda tmp: zip_of(tmp, extra=[("__MACOSX/", b""), ("__MACOSX/._trades.csv", b"x")]), errors=set(), warnings={"P2"}, exit_code=0)
case("ZIP __MACOSX/._manifest.json", builder=lambda tmp: zip_of(tmp, extra=[("__MACOSX/._manifest.json", b"x")]), errors=set(), warnings={"P2"}, exit_code=0)
case("ZIP 내용이 있는 __MACOSX/ 폴더 항목", builder=lambda tmp: zip_of(tmp, extra=[("__MACOSX/", b"x")]), errors={"F1"}, contains=("폴더를 둘 수 없다",))
case("ZIP __MACOSX 아래 하위 폴더", builder=lambda tmp: zip_of(tmp, extra=[("__MACOSX/", b""), ("__MACOSX/sub/", b"")]), errors={"F1"})
case("ZIP __MACOSX 아래 ._가 아닌 파일", builder=lambda tmp: zip_of(tmp, extra=[("__MACOSX/", b""), ("__MACOSX/notes.txt", b"x")]), errors={"F1"})
case("ZIP 심볼릭 링크 .DS_Store", builder=lambda tmp: zip_of(tmp, extra=[(".DS_Store", b"x")], attrs={".DS_Store": (stat.S_IFLNK | 0o777) << 16}), errors={"F1"}, absent={"P2"})
case("ZIP 심볼릭 링크 __MACOSX/._ 항목", builder=lambda tmp: zip_of(tmp, extra=[("__MACOSX/._trades.csv", b"x")], attrs={"__MACOSX/._trades.csv": (stat.S_IFLNK | 0o777) << 16}), errors={"F1"}, absent={"P2"})
case("ZIP 항목 이름의 NUL", builder=build_zip_nul_name, errors={"F1"}, contains=("NUL",))
case("폴더의 ._ 파일", builder=build_dir_appledouble, errors={"F1"})
case("폴더의 __MACOSX/._ 파일", builder=build_dir_macosx("._trades.csv"), errors=set(), warnings={"P2"}, exit_code=0)
case("폴더의 빈 __MACOSX", builder=build_dir_macosx(), errors=set(), warnings={"P2"}, exit_code=0)
case("폴더의 __MACOSX/._manifest.json", builder=build_dir_macosx("._manifest.json"), errors=set(), warnings={"P2"}, exit_code=0)
case("폴더의 __MACOSX 아래 ._가 아닌 파일", builder=build_dir_macosx("notes.txt"), errors={"F1"})
case("files[].bytes를 219.0처럼 적음(폴더 꼴)", edit_manifest(lambda m: m["files"][0].update(bytes=float(m["files"][0]["bytes"]))), errors=set(), exit_code=0, rehash_after=False)
case("넣지 않는 파일의 머리 행이 다름", builder=build_unused_tax_statement(b"\xef\xbb\xbfa,b,c\r\n"), errors={"F2"}, absent={"P3"})
case("넣지 않는 파일에 BOM 없음", builder=build_unused_tax_statement((TAX_HEADER + "\r\n").encode("utf-8")), errors={"F2"})
case("넣지 않는 파일에 LF로 나눈 데이터 행", builder=build_unused_tax_statement(b"\xef\xbb\xbf" + (TAX_HEADER + "\r\nx,y\nz,w\n").encode("utf-8")), errors={"F2"}, absent={"P3"})
case("넣지 않는 파일에 끝 CR LF 없는 데이터 행", builder=build_unused_tax_statement(b"\xef\xbb\xbf" + (TAX_HEADER + "\r\nx,y").encode("utf-8")), errors={"F1", "F2"}, absent={"P3"})
case("기록 파일 5,000개 넘음", edit_manifest(lambda m: m["files"].extend({"path": f"trades.{n:04d}.csv", "recordType": "trades", "rows": 0, "bytes": 1, "hash": "sha256:" + "0" * 64} for n in range(1, 5001))), errors={"F1"}, rehash_after=False, absent={"F6"})
case("매니페스트 NaN", lambda p: (p / "manifest.json").write_text((p / "manifest.json").read_text(encoding="utf-8").replace('"conformance": 2,', '"x-n": NaN,\n  "conformance": 2,', 1), encoding="utf-8"), errors={"F6"}, rehash_after=False)
case("provider.name에 U+202E(이스케이프)", edit_manifest(lambda m: m["provider"].update(name="예시거래소‮(가상)"), ascii_only=True), errors={"F6"}, rehash_after=False)
case("provider.name에 U+2028", edit_manifest(lambda m: m["provider"].update(name="예시거래소 (가상)"), ascii_only=True), errors={"F6"}, rehash_after=False)
case("비고가 U+2003으로 시작", edit_row("trades.csv", "체결ID", "fill-0001", 비고=" =1+1"), errors={"F3"})
case("packageId 끝 줄바꿈", edit_manifest(lambda m: m.update(packageId=m["packageId"] + "\n")), errors={"F6"}, rehash_after=False)
case("x- 키 이름 끝 줄바꿈", edit_manifest(lambda m: m.update({"x-note\n": "v"})), errors={"F6"}, rehash_after=False)
case("conformance에 true", edit_manifest(lambda m: m.update(conformance=True)), errors={"F6"}, rehash_after=False)
case("초안 판이 다름", edit_manifest(lambda m: m.update(specificationVersion="1.0.0-draft.3")), errors=set(), warnings={"P3"}, exit_code=0, rehash_after=False)
case("상위 판 뒤쪽 열의 수식", builder=lambda tmp: build_minor_extra_column(tmp, '=HYPERLINK("http://example.invalid")'), errors={"F3"})
case("상위 판 뒤쪽 열의 주민등록번호", builder=lambda tmp: build_minor_extra_column(tmp, "입금자 900101-1234567"), errors=set(), warnings={"P3", "P4"}, exit_code=0)
case("상위 판 뒤쪽 열의 음수", builder=lambda tmp: build_minor_extra_column(tmp, "-123.5"), errors=set(), warnings={"P3"}, exit_code=0, absent={"F3"})
case("비고에 주민등록번호", edit_row("trades.csv", "체결ID", "fill-0001", 비고="입금자 900101-1234567"), errors=set(), warnings={"P4"}, exit_code=0)
case("정정 사유에 주민등록번호", correction([{"recordType": "trades", "change": "modified", "ids": ["fill-0001"]}], reason="고객 900101-1234567 요청에 따른 정정"), errors=set(), warnings={"P4"}, exit_code=0, rehash_after=False)
case("x- 키 값에 전화번호", edit_manifest(lambda m: m.update({"x-contact": "010-1234-5678"})), errors=set(), warnings={"P4"}, exit_code=0, rehash_after=False)
case("주문ID에 주민등록번호 꼴", edit_row("trades.csv", "체결ID", "fill-0001", 주문ID="900101-1234567"), errors=set(), warnings={"P4"}, exit_code=0)
case("TXID에 이메일 꼴", chain(edit_row("asset_transfers.csv", "입출금ID", "va-0002", TXID="hong.gildong@example.com"), edit_row("tax_statement.csv", "명세ID", "AT:va-0002:1", TXID="hong.gildong@example.com")), errors=set(), warnings={"P4"}, exit_code=0)

# ---- 다른 기간에 제출한 기록(9.1)
DROP_VA = scenario(patch_rows("va-0001", lambda r: None, "transfer"))
DROP_ORDER = scenario(patch_rows("fill-0004", lambda r: None, "trade"), patch_rows("fill-0005", lambda r: None, "trade"))
case("다른 기간에 제출한 출금(D.5-18 적음)", builder=DROP_VA, mutate=filed_elsewhere("가상자산입출금:va-0001", declared=("D.5-18",)), errors=set(), warnings={"T8"}, exit_code=0, absent={"T4"}, contains=("references.filedInOtherPeriod",))
case("다른 기간에 제출한 출금(D.5-18 안 적음)", builder=DROP_VA, mutate=filed_elsewhere("가상자산입출금:va-0001"), errors={"T4"}, absent={"T8"}, contains=("해당 사항을 밝혀야",))
case("목록에 없는 출금의 행이 없음(D.5-18 적어도 오류)", builder=DROP_VA, mutate=declare("D.5-18"), errors={"T4"}, absent={"T8"})
case("다른 기간에 제출한 주문(D.5-2 적음)", builder=DROP_ORDER, mutate=filed_elsewhere("주문:order-0004", declared=("D.5-2",)), errors=set(), warnings={"T8"}, exit_code=0, absent={"T4"})
case("다른 기간에 제출한 체결 하나(D.5-18 적음)", builder=scenario(patch_rows("fill-0004", lambda r: None, "trade")), mutate=filed_elsewhere("체결:fill-0004", declared=("D.5-18",)), errors=set(), warnings={"T8"}, exit_code=0, absent={"T4"})
case("다른 기간에 제출한 잔고 변동(D.5-18 적음)", builder=scenario(patch_rows("chg-0001", lambda r: None)), mutate=filed_elsewhere("잔고변동:chg-0001", declared=("D.5-18",)), errors=set(), warnings={"T8"}, exit_code=0, absent={"T4"})
case("filedInOtherPeriod에 적은 기록에 행이 있음", filed_elsewhere("가상자산입출금:va-0001", declared=("D.5-18",)), errors=set(), warnings={"T5"}, exit_code=0, contains=("거래명세 행이 있다",), rehash_after=False)
case("filedInOtherPeriod에 적은 기록이 묶음에 없음", filed_elsewhere("가상자산입출금:va-9999", declared=("D.5-18",)), errors=set(), warnings={"T5"}, exit_code=0, contains=("원천 기록에 없다",), rehash_after=False)
case("filedInOtherPeriod 형식 틀림", filed_elsewhere("원화입출금:krw-0001"), errors={"F6"}, rehash_after=False)
WHOLE_ORDER = patch_rows("fill-0005", lambda r: dict(r, 거래수량="0.05000000", 거래후잔고="0.04470000", 양도등거래가액="8000000", 양도등수수료="4000"), "trade")
case("주문 행의 거래수량이 체결 합계보다 큼(다른 기간의 체결, D.5-2 적음)", builder=scenario(order_level("D.5-2"), WHOLE_ORDER), errors=set(), warnings={"T8"}, exit_code=0, absent={"T4", "T5"}, contains=("거래수량이 원천 기록의 수량과 다르다",))
NO_FEE_FILLS = (fill_fee("fill-0004", "0", "KRW", "3200000"), fill_fee("fill-0005", "0", "", "1600000"))


def fee_row_on_order(asset, value):
    """주문 행 뒤에 다른 기간의 체결이 낸 수수료의 가상자산수수료 행을 더한다."""
    return add_row("fill-0005", "trade", 명세ID="OR:order-0004:2", 자산ID=asset, 자산코드="999999", 자산심볼=asset, 거래전잔고="2.01000000", 거래수량="0.00100000", 단가="4800000",
                   양도등거래가액=value, 양도등수수료="0", 거래후잔고="2.00900000", 행구분="가상자산수수료", 가액산정방법="시가")


case("수수료를 다른 기간 체결에서만 낸 주문의 수수료 행", builder=scenario(order_level("D.5-2"), *NO_FEE_FILLS, WHOLE_ORDER, fee_row_on_order("EXA", "4800")), errors=set(), warnings={"T8"}, exit_code=0, absent={"T4"}, contains=("행의 자산이 원천 기록의 자산이 아니다",))
case("이 묶음에서 수수료를 낸 주문의 다른 자산 수수료 행", builder=scenario(order_level("D.5-2"), WHOLE_ORDER, fee_row_on_order("EXA", "4800")), errors={"T4"}, contains=("행의 자산이 원천 기록의 자산이 아니다",))
case("다른 기간의 체결이 있는 주문의 여분의 행", builder=scenario(order_level("D.5-2"), WHOLE_ORDER, add_row("fill-0005", "trade", 명세ID="OR:order-0004:2")), errors=set(), warnings={"T8"}, exit_code=0, absent={"T4"}, contains=("표 1이 이 원천 기록에 정하지 않은 행이다",))
case("주문 행의 거래수량이 체결 합계보다 작음", builder=scenario(order_level("D.5-2"), patch_rows("fill-0005", lambda r: dict(r, 거래수량="0.02000000", 거래후잔고="0.07470000"), "trade")), errors={"T4"}, absent={"T8"})
case("주문 행의 거래일시가 마지막 체결일시와 다름", builder=scenario(order_level("D.5-2")), mutate=edit_rows("tax_statement.csv", lambda rows: [dict(r, 거래일시="2029-11-11T09:00:01.100+09:00") if r["원천기록종류"] == "주문" else r for r in rows]), errors=set(), warnings={"T5"}, exit_code=0, absent={"T8"}, contains=("마지막 체결일시로 적는 것이 좋다",))

case("다른 기간에 제출한 금전 대가 행(제공자기록, D.5-18 적음)", chain(edit_row("tax_statement.csv", "명세ID", "OC:chg-0004:1", 원천기록종류="제공자기록", 원천기록ID="pv-1", 비고="잔고변동:chg-0004"), filed_elsewhere("잔고변동:chg-0004", declared=("D.5-18",))), errors=set(), warnings={"T3", "T8"}, exit_code=0)
case("주문 행이 있는 주문을 filedInOtherPeriod에 적음", builder=scenario(order_level("D.5-2")), mutate=filed_elsewhere("주문:order-0004"), errors=set(), warnings={"T5"}, exit_code=0, contains=("거래명세 행이 있다",))
case("주문 행이 있는 체결을 filedInOtherPeriod에 적음", builder=scenario(order_level("D.5-2")), mutate=filed_elsewhere("체결:fill-0004"), errors=set(), warnings={"T5"}, exit_code=0, contains=("거래명세 행이 있다",))
case("filedInOtherPeriod 값에 전화번호 꼴", filed_elsewhere("체결:010-1234-5678", declared=("D.5-18",)), errors=set(), warnings={"P4"}, exit_code=0, rehash_after=False)
case("2029년 전 체결의 행이 2029년 거래일시(D.5-18 적음)", builder=scenario(starts_before_2029), mutate=chain(declare("D.5-18"), edit_rows("tax_statement.csv", add_late_row)), warnings={"T8"}, contains=("거래수량이 원천 기록의 수량과 다르다",))

# ---- 표 1이 정하지 않은 행(9.2)
EXTRA_ROW = ("표 1이 이 원천 기록에 정하지 않은 행이다",)
case("체결에 같은 유형의 둘째 행", builder=scenario(add_row("fill-0001", "trade", 명세ID="TR:fill-0001:2", 거래수량="0.02000000", 취득등거래가액="2800000", 거래전잔고="0.15000000", 거래후잔고="0.17000000")), errors={"T4"}, contains=EXTRA_ROW)
case("원화 마켓 체결에 다른 유형의 행", builder=scenario(add_row("fill-0002", "trade", 명세ID="TR:fill-0002:2", 거래유형="02", 양도등거래가액="", 양도등수수료="", 취득등거래가액="2500000", 취득등수수료="0", 거래전잔고="1.00000000", 거래후잔고="1.50000000")), errors={"T4"}, contains=EXTRA_ROW)
case("교환거래에 둘째 03 행", builder=scenario(add_row("fill-0003", "trade", 명세ID="TR:fill-0003:4", 양도등거래가액="1")), errors={"T4"}, contains=EXTRA_ROW)
case("입출금에 둘째 06 행", builder=scenario(add_row("va-0001", "transfer", 명세ID="AT:va-0001:3", TXID="ab" * 32)), errors={"T4"}, contains=EXTRA_ROW)
case("스테이킹보상에 둘째 99 행", builder=scenario(add_row("chg-0001", "other_change", 명세ID="OC:chg-0001:2")), errors={"T4"}, contains=EXTRA_ROW)
case("수수료 변동에 둘째 행은 경고", builder=scenario(fee_change, add_row("chg-0551", "other_change", 명세ID="OC:chg-0551:2")), errors=set(), warnings={"T5"}, exit_code=0, contains=EXTRA_ROW)
case("원화 변동을 원천으로 한 가상자산 행", builder=scenario(dust_and_reversal), mutate=edit_rows("tax_statement.csv", add_krw_change_row), errors={"T4"}, contains=("원화 증감으로는 세무 명세 행을 만들지 않는다",))

# ---- 교환거래의 가액(9.3)
EXCHANGE_04 = scenario(patch_rows("fill-0003", lambda r: dict(r, 취득등거래가액="6000000", 단가="6000000") if r["거래유형"] == "04" else r, "trade"))
case("교환거래 자산 쪽 행의 가액 계산 불일치", builder=EXCHANGE_04, errors={"T1"}, contains=("교환거래 행의 가액이",))
case("교환거래 자산 쪽 행의 가액 계산 불일치(D.5-3 적음)", builder=EXCHANGE_04, mutate=declare("D.5-3"), errors=set(), warnings={"T8"}, exit_code=0, absent={"T1"})
case("교환거래 매도의 자산 쪽 행 가액 계산 불일치", builder=scenario(crypto_sell_with_fee, patch_rows("fill-0402", lambda r: dict(r, 양도등거래가액="5000000", 단가="10000000") if r["거래유형"] == "03" else r, "trade")), errors={"T1"}, contains=("교환거래 행의 가액이",))
case("기축자산이 결제자산이 아님", edit_rows("tax_statement.csv", lambda rows: [dict(r, 기축자산="EXA") if r["명세ID"] in ("TR:fill-0003:1", "TR:fill-0003:2") else r for r in rows]), errors={"T1"}, contains=("기축자산이 그 체결의 결제자산이 아니다",))
case("기타로 적은 교환거래 행은 가액 계산을 보지 않음", edit_rows("tax_statement.csv", lambda rows: [dict(r, 가액산정방법="기타", 비고="제출한 방법(가상)", 기축자산원화가격="142000001") if r["명세ID"] == "TR:fill-0003:2" else r for r in rows]), errors=set(), exit_code=0, absent={"T1"})

BASE_ASSET = ("기축자산이 그 체결의 결제자산이 아니다",)
case("가상자산수수료 행의 기축자산이 결제자산이 아님", edit_row("tax_statement.csv", "명세ID", "TR:fill-0003:3", 기축자산="EXA"), errors={"T1"}, contains=BASE_ASSET)
case("원화 마켓 행에 기축자산", edit_row("tax_statement.csv", "명세ID", "TR:fill-0002:1", 기축자산="BTC"), errors={"T1"}, contains=BASE_ASSET)
case("기타로 적은 행의 기축자산이 결제자산이 아님", edit_row("tax_statement.csv", "명세ID", "TR:fill-0003:1", 가액산정방법="기타", 비고="제출한 방법(가상)", 기축자산="EXA"), errors={"T1"}, contains=BASE_ASSET)

# ---- TXID
BASE58_TXID = "5Kd3NBUAdUnhyzenEwVLy9pBKxSwXvE9FMPyR4UKZvpe6E3AgLr"
case("06 행 TXID 빠짐(D.5-18 적어도 오류)", chain(declare("D.5-18"), edit_row("tax_statement.csv", "명세ID", "AT:va-0001:1", TXID="")), errors={"T4"}, absent={"T8"}, contains=("TXID가 없다",))
case("16진수가 아닌 TXID의 대소문자 다름", chain(edit_row("asset_transfers.csv", "입출금ID", "va-0002", TXID=BASE58_TXID), edit_row("tax_statement.csv", "명세ID", "AT:va-0002:1", TXID=BASE58_TXID.lower())), errors={"T4"}, contains=("TXID가 원천 기록의 TXID와 다르다",))

case("잔고 변동 06 행의 TXID", builder=scenario(transfer_like_change("ab" * 32, "ab" * 32)), errors=set(), exit_code=0, absent={"T4", "T5"})
case("잔고 변동 06 행의 TXID가 다름", builder=scenario(transfer_like_change("ab" * 32, "cd" * 32)), errors={"T4"}, contains=("TXID가 원천 기록의 TXID와 다르다",))
case("잔고 변동 06 행의 TXID가 다름(D.5-18 적음)", builder=scenario(transfer_like_change("ab" * 32, "cd" * 32)), mutate=declare("D.5-18"), errors=set(), warnings={"T8"}, exit_code=0)
case("잔고 변동 06 행의 TXID 빠짐(D.5-18 적어도 오류)", builder=scenario(transfer_like_change("ab" * 32, "")), mutate=declare("D.5-18"), errors={"T4"}, absent={"T8"}, contains=("TXID가 없다",))
case("원천 기록에 TXID가 없는 잔고 변동 06 행에 TXID", builder=scenario(transfer_like_change("", "ab" * 32)), errors=set(), warnings={"T5"}, exit_code=0)

# ---- 표 1이 행을 정하지 않은 변동유형
case("제공자 분류 변동의 99 행", builder=scenario(event_reward()), errors=set(), exit_code=0, absent={"T4", "T5"})
case("제공자 분류 변동 행의 거래수량이 다름", builder=scenario(event_reward(row_qty="0.02000000")), errors={"T4"}, contains=("거래수량이 원천 기록의 수량과 다르다",))
case("제공자 분류 변동 행의 거래수량이 다름(D.5-18 적음)", builder=scenario(event_reward(row_qty="0.02000000")), mutate=declare("D.5-18"), errors=set(), warnings={"T8"}, exit_code=0)
case("제공자 분류 변동 행의 자산이 다름", builder=scenario(event_reward(row_asset="BTC", row_qty="0.00030000")), errors={"T4"}, contains=("행의 자산이 원천 기록의 자산이 아니다",))
case("제공자 분류 변동 행의 자산이 연결ID로 묶은 기록의 자산", builder=scenario(event_reward(row_asset="BTC", row_qty="0.00030000", link="ev-1", partner=True)), errors=set(), exit_code=0, absent={"T4"})
case("제공자 분류 변동의 수수료 칸이 0", builder=scenario(event_reward(fee="0.00100000")), errors=set(), warnings={"T5"}, exit_code=0, contains=("수수료 칸이 수수료의 원화 가액과 다르다",))
case("제공자 분류 변동의 수수료 칸", builder=scenario(event_reward(fee="0.00100000", fee_cell="4800")), errors=set(), exit_code=0, absent={"T5"})

# ---- 그 밖의 세무 명세 규칙
case("제공자 분류 변동의 가상자산수수료 행 수량이 다름", builder=scenario(classified_fee_kind_row), errors={"T4"}, contains=("거래수량이 원천 기록의 수량과 다르다",))
UNKNOWN_KIND = chain(edit_manifest(lambda m: m.update(specificationVersion="1.1.0")), edit_row("other_changes.csv", "변동ID", "chg-0001", 변동유형="신규유형"))
case("상위 판의 모르는 변동유형 행의 거래수량이 다름", chain(UNKNOWN_KIND, edit_row("tax_statement.csv", "명세ID", "OC:chg-0001:1", 거래수량="0.02000000", 거래후잔고="2.02000000")), errors={"T4"}, warnings={"P3"}, contains=("거래수량이 원천 기록의 수량과 다르다",))
case("상위 판의 모르는 변동유형의 원화 기록에 행", chain(edit_manifest(lambda m: m.update(specificationVersion="1.1.0")), edit_row("other_changes.csv", "변동ID", "chg-0002", 변동유형="신규유형"), edit_rows("tax_statement.csv", lambda rows: [dict(r, 원천기록ID="chg-0002") if r["명세ID"] == "OC:chg-0001:1" else r for r in rows])), errors={"T4"}, warnings={"P3"}, contains=("원화 증감으로는 세무 명세 행을 만들지 않는다",))
case("대여대가 05 행과 99 행의 가액이 다름", builder=scenario(patch_rows("chg-0003", lambda r: dict(r, 취득등거래가액="150001") if r["거래유형"] == "99" else r)), errors={"T4"}, contains=("05 행과 99 행의 가액이 다르다",))
case("스테이킹보상 99 행만 있는데 행구분이 대여대가", builder=scenario(patch_rows("chg-0001", lambda r: dict(r, 행구분="대여대가", 취득등수수료=""))), errors=set(), warnings={"T5"}, exit_code=0, contains=("05 행 없이",))
case("금전 대가의 가상자산 수수료 칸이 다름", builder=scenario(lending_crypto_fee, patch_rows("chg-0004", lambda r: dict(r, 양도등수수료="999") if r["거래유형"] == "05" else r)), errors=set(), warnings={"T5"}, exit_code=0, contains=("수수료 칸이 수수료의 원화 가액과 다르다",))
case("제공자기록 가상자산수수료 행의 양도등수수료", builder=scenario(provider_fee_row), mutate=edit_row("tax_statement.csv", "원천기록ID", "pv-0001", 행구분="가상자산수수료", 양도등수수료="100"), warnings={"T5"}, contains=("가상자산수수료 행의 양도등수수료는 0이다",))
case("가상자산수수료 행의 양도등수수료가 0이 아님", builder=scenario(patch_rows("fill-0003", lambda r: dict(r, 양도등수수료="500") if r["행구분"] == "가상자산수수료" else r, "trade")), errors=set(), warnings={"T5"}, exit_code=0, contains=("가상자산수수료 행의 양도등수수료는 0이다",))
case("같은 기록 뒤 행의 거래전잔고가 앞 행과 다름", edit_row("tax_statement.csv", "명세ID", "TR:fill-0003:3", 거래전잔고="5.00000000", 거래후잔고="4.99991000"), errors=set(), warnings={"T6"}, exit_code=0, contains=("앞 행 거래후잔고",))
case("금전 대가를 가상자산별로 나눔", builder=scenario(split_money_lending), errors=set(), exit_code=0, absent={"T4", "T5", "A2"})
OPENING_LOW = chain(edit_row("opening_holdings.csv", "자산ID", "BTC", **{"적용단가(거래소집계)": "120000000"}), edit_row("annual_summary.csv", "자산ID", "BTC", **{"기초재고단가(거래소집계)": "120000000"}))
case("적용단가가 시가와 거래소취득단가 가운데 큰 값이 아님", OPENING_LOW, errors={"O3"})
case("적용단가가 큰 값이 아님(D.5-16 적음)", chain(declare("D.5-16"), OPENING_LOW), errors=set(), warnings={"T8"}, exit_code=0, absent={"O3"})
case("취득가액 확인 없음인데 적용단가가 시가와 다름", chain(edit_row("opening_holdings.csv", "자산ID", "EXA", **{"적용단가(거래소집계)": "4600000"}), edit_row("annual_summary.csv", "자산ID", "EXA", **{"기초재고단가(거래소집계)": "4600000"})), errors=set(), warnings={"O3"}, exit_code=0)
case("시작 잔고가 음수인 자산이 더 줄어듦", builder=build_negative_start, errors=set(), exit_code=0, absent={"C5"})

# ---- 매니페스트와 파일 한도
case("다른 MINOR의 초안 판", edit_manifest(lambda m: m.update(specificationVersion="1.1.0-draft.3")), errors=set(), warnings={"P3"}, exit_code=0, rehash_after=False, contains=("초안 판이 검증기의 판과 다르다",))
case("초안 표시가 없는 판", edit_manifest(lambda m: m.update(specificationVersion="1.0.0")), errors=set(), warnings={"P3"}, exit_code=0, rehash_after=False, contains=("초안 판이 검증기의 판과 다르다",))
case("provider.name이 수식으로 시작", edit_manifest(lambda m: m["provider"].update(name='=HYPERLINK("http://example.invalid")')), errors={"F6"}, rehash_after=False)
case("정정 사유가 공백 문자로 시작", correction([{"recordType": "trades", "change": "modified", "ids": ["fill-0001"]}], reason="\u2003=1+1"), errors={"F6"}, rehash_after=False)
case("delivery.recipient가 @로 시작", edit_manifest(lambda m: m.update(delivery={"method": "transfer", "consentId": "c-1", "recipient": "@SUM(1)"})), errors={"F6"}, rehash_after=False)
case("시험 묶음에 supersedes만 있음", edit_manifest(lambda m: m.update(supersedes=OTHER_ID)), errors={"F6"}, rehash_after=False)
case("시험 묶음에 correction만 있음", edit_manifest(lambda m: m.update(correction={"reason": "시험"})), errors={"F6"}, rehash_after=False)
case("시험용 정정 묶음", edit_manifest(lambda m: m.update(supersedes=OTHER_ID, correction={"reason": "시험"})), errors=set(), warnings={"P1"}, exit_code=0, rehash_after=False)
case("매니페스트 2 MiB 넘음", edit_manifest(lambda m: m.update({"x-pad": "a" * (2 << 20)})), errors={"F6"}, rehash_after=False, contains=("2 MiB",))
case("매니페스트 1.5 MiB", edit_manifest(lambda m: m.update({"x-pad": "a" * (3 << 19)})), errors=set(), exit_code=0, rehash_after=False)
case("files[].rows 한도 넘음", edit_manifest(lambda m: m["files"][2].update(rows=100001)), errors={"F1"}, absent={"F6"}, rehash_after=False)
case("files[].bytes 한도 넘음", edit_manifest(lambda m: m["files"][2].update(bytes=268435457)), errors={"F1"}, absent={"F6"}, rehash_after=False)
case("files[].path 형식 틀림", edit_manifest(lambda m: m["files"][0].update(path="asset.csv")), errors={"F1"}, absent={"F6"}, rehash_after=False)
case("있을 수 없는 코드표 날짜", edit_manifest(lambda m: m["references"].update(ntsAssetCodeTableDate="2029-13-45")), errors={"F6"}, rehash_after=False, contains=("있을 수 없는 날짜",))
case("있을 수 없는 서식 개정일", edit_manifest(lambda m: m["references"]["ntsForms"][0].update(revision="2026-02-31")), errors={"F6"}, rehash_after=False, contains=("있을 수 없는 날짜",))
case("일시의 연도가 처리 한도를 넘음", edit_manifest(lambda m: m.update(generatedAt="9999-01-01T00:00:00.000+09:00")), exit_code=2, rehash_after=False, contains=("9998",))
case("ZIP __MACOSX/ 심볼릭 링크 항목", builder=lambda tmp: zip_of(tmp, extra=[("__MACOSX/", b"")], attrs={"__MACOSX/": (stat.S_IFLNK | 0o777) << 16}), errors={"F1"}, absent={"P2"})
case("ZIP __MACOSX/ bzip2 항목", builder=lambda tmp: zip_of(tmp, extra=[("__MACOSX/", b"")], methods={"__MACOSX/": zipfile.ZIP_BZIP2}), errors={"F1"}, absent={"P2"})
case("압축률이 200배를 넘는 ZIP 항목", builder=build_zip_bomb, exit_code=2, contains=("압축률",))
case("1 MiB를 넘는 한 행", long_tail, errors={"F3"}, contains=("1 MiB를 넘는다",))
case("조각 경계에 걸친 1 MiB 초과 행", tail_of((1 << 20) + 1000), errors={"F3"}, contains=("1 MiB를 넘는다",))
case("상위 판의 1 MiB를 넘는 행", builder=lambda tmp: build_minor_extra_column(tmp, "a" * (2 << 20)), exit_code=2, contains=("1 MiB를 넘는다",))
case("상위 판의 긴 뒤쪽 열(1 MiB 이하)", builder=lambda tmp: build_minor_extra_column(tmp, "a" * (1 << 19)), errors=set(), warnings={"P3"}, exit_code=0)


def unit_checks():
    """값 형식과 보조 함수 몇 가지를 직접 확인한다."""
    schema = json.loads((SCHEMAS / "tables" / "trades.json").read_text(encoding="utf-8"))
    qty = next(f for f in schema["fields"] if f["name"] == "체결수량")
    note = next(f for f in schema["fields"] if f["name"] == "비고")
    seq = next(f for f in schema["fields"] if f["name"] == "장부순번")
    js = validator.js_ok
    no_a = {"not": {"required": ["a"]}}
    a_or_b = {"anyOf": [{"required": ["a"]}, {"required": ["b"]}]}
    one_of = {"oneOf": [{"type": "integer"}, {"type": "number"}]}
    original = {"if": {"properties": {"t": {"const": "o"}}, "required": ["t"]}, "then": no_a}
    checks = [
        ("소수 24자리 수량", validator.domain_ok(qty, "0." + "0" * 23 + "1")[0], True),
        ("소수 31자리 수량", validator.domain_ok(qty, "0." + "0" * 30 + "1")[0], False),
        ("정수 31자리 수량", validator.domain_ok(qty, "1" + "0" * 30)[0], False),
        ("0인 수량", validator.domain_ok(qty, "0")[0], False),
        ("공백으로 시작하는 비고", validator.domain_ok(note, " 메모")[0], False),
        ("@로 시작하는 비고", validator.domain_ok(note, "@메모")[0], False),
        ("보통 비고", validator.domain_ok(note, "부분 체결")[0], True),
        ("U+3000으로 시작하는 비고", validator.domain_ok(note, "　메모")[0], False),
        ("U+2003으로 시작하는 비고(Zs)", validator.domain_ok(note, " =1+1")[0], False),
        ("25자리 장부순번", validator.domain_ok(seq, "1" + "0" * 24)[0], True),
        ("31자리 장부순번", validator.domain_ok(seq, "1" + "0" * 30)[0], False),
        ("스키마만으로 U+1680 첫 글자 거부", validator.field_regex(note["constraints"]["pattern"]).fullmatch("\u1680메모") is None, True),
        ("같은 16진수 TXID", validator.same_hex_txid("0xAB12", "ab12"), True),
        ("다른 인코딩의 대소문자", validator.same_hex_txid("Kd3xZ", "kd3xz"), False),
        ("표시용 이스케이프", "<U+202E>" in validator.q("가‮나"), True),
        ("C0 제어 문자 표시", validator.q("가\x07나"), '"가<U+0007>나"'),
        ("줄바꿈 표시", validator.q("a\nb"), '"a<U+000A>b"'),
        ("not(필수 키가 있음)", js({"a": 1}, no_a, no_a, "m"), False),
        ("not(필수 키가 없음)", js({}, no_a, no_a, "m"), True),
        ("anyOf(하나 맞음)", js({"b": 1}, a_or_b, a_or_b, "m"), True),
        ("anyOf(모두 안 맞음)", js({}, a_or_b, a_or_b, "m"), False),
        ("oneOf(둘 다 맞음)", js(1, one_of, one_of, "m"), False),
        ("oneOf(하나만 맞음)", js(1.5, one_of, one_of, "m"), True),
        ("if 안의 required(키 있음)", js({"t": "o", "a": 1}, original, original, "m"), False),
        ("if 안의 required(키 없음)", js({"a": 1}, original, original, "m"), True),
        ("$와 끝 줄바꿈", validator.js_regex("^a$").search("a\n") is None, True),
        ("true와 1", validator.json_equal(True, 1), False),
        ("1.0과 1", validator.json_equal(1.0, 1), True),
        ("큰따옴표로 감싼 빈 값", validator.split_line('a,"",b')[1], True),
        ("이전심볼 꼴", validator.prior_symbols_ok("OLD@2029-06-01;OLDER@2028-01-31"), True),
        ("이전심볼 틀린 꼴", validator.prior_symbols_ok("EXA(2029-12-01까지)"), False),
    ]
    failures = 0
    for name, got, want in checks:
        ok = got == want
        failures += 0 if ok else 1
        print(f"{'통과' if ok else '실패'} 값 {name}: {got}")
    return failures, len(checks)


def prepare(c, tmp):
    if c["builder"]:
        pkg = c["builder"](tmp)
    else:
        pkg = tmp / "pkg"
        shutil.copytree(SAMPLE, pkg)
    if c["mutate"]:
        c["mutate"](pkg)
        if c["rehash"] and pkg.is_dir():
            rehash(pkg)
    return pkg


def main():
    failures, unit_count = unit_checks()
    with tempfile.TemporaryDirectory() as root:
        for n, c in enumerate(CASES, start=1):
            tmp = pathlib.Path(root) / f"case{n:03d}"
            tmp.mkdir()
            pkg = prepare(c, tmp)
            code, errors, warnings, rep = run(pkg)
            ok = code != 2 or c["exit_code"] == 2
            ok = ok and c["errors"] <= errors
            ok = ok and c["warnings"] <= warnings
            ok = ok and not (c["absent"] & (errors | warnings))
            if c["exit_code"] is not None:
                ok = ok and code == c["exit_code"]
            if not c["errors"] and c["exit_code"] == 0:
                ok = ok and not errors
            ok = ok and all(any(text in i["message"] for i in rep.items) for text in c["contains"])
            if ok and c["check"] is not None:
                ok = c["check"](pkg)
            status = "통과" if ok else "실패"
            print(f"{status} {n:02d} {c['name']}: 종료 {code}, 오류 {sorted(errors)}, 경고 {sorted(warnings)}")
            if not ok:
                failures += 1
                for item in rep.items[:8]:
                    print("     ", item["level"], item["code"], item["file"], item["row"], item["message"])
    print(f"사례 {len(CASES)}개와 값 확인 {unit_count}개 가운데 실패 {failures}개")
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
