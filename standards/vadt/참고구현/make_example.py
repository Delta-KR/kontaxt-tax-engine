#!/usr/bin/env python3
# Copyright 2026 Kontaxt(콘택스트)
# SPDX-License-Identifier: Apache-2.0
"""예시 자료 묶음 생성기. 지어낸 원천 기록에서 규격 9절의 규칙대로 세무 명세 기록을 만든다.

사용법:
    python3 -I make_example.py

예시/2029 폴더와 같은 내용의 ZIP을 다시 만든다. 같은 입력이면 결과가 항상 같다.
제공자, 이용자, 거래, 가격은 모두 지어낸 것이다. 계정 대체 식별자도 비밀 키로 계산한 값이 아니라 형식만 맞춘 시험 값이다.
"""
import csv
import hashlib
import io
import json
import pathlib
import shutil
import zipfile
from decimal import ROUND_DOWN, Decimal, localcontext

HERE = pathlib.Path(__file__).resolve().parent
SCHEMAS = HERE.parent / "스키마"
OUT_DIR = HERE.parent / "예시" / "2029"
ZIP_PATH = HERE.parent / "예시" / "vadt_example_20290101_20300101.zip"

BASE = "2029-01-01T00:00:00.000+09:00"  # 과세 기준일. 이 일시 전의 거래는 세무 명세 행을 만들지 않는다(9.1).
START = "2029-01-01T00:00:00.000+09:00"
END = "2030-01-01T00:00:00.000+09:00"
GENERATED_AT = "2030-03-02T10:00:00.000+09:00"
ZERO = Decimal(0)
EIGHT = Decimal("0.00000001")

PACKAGE_ID = "3f6c1e2a-8b4d-4c7e-9a10-5d2e7f9b1c04"
PSEUDONYMOUS_ID = "Xv2_c6g5fBZSGYSXodqx_k8ihjzFkSFJm8C2g1eSlXU"
PRICE_SOURCE_BRNO = "0000000001"
PRICE_SOURCE_NAME = "예시가격사업자(가상)"
MARKET_PRICE_SOURCE = "예시공시사업자(가상)"

# 제출 방법을 바꾸어 보는 시험용 값(selftest.py가 고친다).
ORDER_LEVEL = set()          # 주문 단위로 옮겨 적을 주문ID(부속서 D.5-2)
STAKING_AS_LENDING = False   # 스테이킹보상을 05·99 두 행으로 적는지(부속서 D.5-15)
FILING_DIFFERENCES = []      # references.ntsFilingDifferences
PROVIDER_RECORDS = []        # 원천 기록에 없는 제공자 장부 기록(9.1)

# ---------------------------------------------------------------- 지어낸 원천 기록

ASSETS = [
    dict(자산ID="BTC", 자산심볼="BTC", 자산명="비트코인", 국세청자산코드="000145", 네트워크="Bitcoin", 컨트랙트="", DTI="", 소수자릿수="8", 이전심볼=""),
    dict(자산ID="EXA", 자산심볼="EXA", 자산명="예시코인(가상)", 국세청자산코드="999999", 네트워크="EXA Mainnet", 컨트랙트="native", DTI="", 소수자릿수="8", 이전심볼=""),
]

# 시작 일시의 잔고
OPENING = {"KRW": Decimal(1000000), "BTC": Decimal("0.10000000"), "EXA": Decimal("1.50000000")}

# 기준일 보유분: (시가, 시가구분, 거래소취득단가, 취득단가산정방법, 취득가액확인범위)
OPENING_VALUES = {
    "BTC": (Decimal(135000000), "1호평균", Decimal(120000000), "총평균", "전부"),
    "EXA": (Decimal(4500000), "2호공시", None, "", "없음"),
}

TRADES = [
    dict(체결ID="fill-0001", 주문ID="order-0001", 체결일시="2029-01-10T14:03:27.481+09:00", 장부순번="1002", 자산="BTC", 결제자산="KRW", 매매구분="매수",
         체결수량="0.05000000", 체결가격="140000000", 체결금액="7000000", 정산금액="7003500", 수수료="3500", 수수료자산="KRW", 비고=""),
    dict(체결ID="fill-0002", 주문ID="order-0002", 체결일시="2029-02-03T10:45:02.007+09:00", 장부순번="1003", 자산="EXA", 결제자산="KRW", 매매구분="매도",
         체결수량="0.50000000", 체결가격="5000000", 체결금액="2500000", 정산금액="2498750", 수수료="1250", 수수료자산="KRW", 비고=""),
    dict(체결ID="fill-0003", 주문ID="order-0003", 체결일시="2029-03-01T21:30:15.550+09:00", 장부순번="1004", 자산="EXA", 결제자산="BTC", 매매구분="매수",
         체결수량="1.00000000", 체결가격="0.03600000", 체결금액="0.03600000", 정산금액="0.03609000", 수수료="0.00009000", 수수료자산="BTC", 비고=""),
    dict(체결ID="fill-0004", 주문ID="order-0004", 체결일시="2029-11-11T09:00:01.100+09:00", 장부순번="1012", 자산="BTC", 결제자산="KRW", 매매구분="매도",
         체결수량="0.02000000", 체결가격="160000000", 체결금액="3200000", 정산금액="3198400", 수수료="1600", 수수료자산="KRW", 비고=""),
    dict(체결ID="fill-0005", 주문ID="order-0004", 체결일시="2029-11-11T09:00:01.350+09:00", 장부순번="1013", 자산="BTC", 결제자산="KRW", 매매구분="매도",
         체결수량="0.01000000", 체결가격="160000000", 체결금액="1600000", 정산금액="1599200", 수수료="800", 수수료자산="KRW", 비고=""),
]

KRW_TRANSFERS = [
    dict(원화입출금ID="krw-0001", 완료일시="2029-01-05T09:12:33.120+09:00", 장부순번="1001", 구분="입금", 금액="10000000", 수수료="0", 요청일시="", 비고=""),
    dict(원화입출금ID="krw-0002", 완료일시="2029-06-30T11:11:11.111+09:00", 장부순번="1007", 구분="출금", 금액="1000000", 수수료="1000",
         요청일시="2029-06-30T11:05:00.000+09:00", 비고=""),
]

ASSET_TRANSFERS = [
    dict(입출금ID="va-0001", 완료일시="2029-04-15T16:20:44.900+09:00", 장부순번="1005", 구분="출금", 자산="BTC", 네트워크="Bitcoin", 수량="0.02000000",
         수수료="0.00020000", 수수료자산="BTC", 전송경로="블록체인", TXID="5f1d3c0b9a8e7d6c5b4a39281706f5e4d3c2b1a09f8e7d6c5b4a392817060000",
         상대방구분="개인지갑", 상대사업자="", 요청일시="2029-04-15T16:05:10.000+09:00", 비고=""),
    dict(입출금ID="va-0002", 완료일시="2029-09-10T13:45:30.250+09:00", 장부순번="1011", 구분="입금", 자산="EXA", 네트워크="EXA Mainnet", 수량="0.20000000",
         수수료="0", 수수료자산="", 전송경로="블록체인", TXID="0x9a7b6c5d4e3f20112233445566778899aabbccddeeff00112233445566770000",
         상대방구분="다른사업자", 상대사업자="예시사업자B", 요청일시="", 비고=""),
]

OTHER_CHANGES = [
    dict(변동ID="chg-0001", 반영일시="2029-05-20T09:00:00.000+09:00", 장부순번="1006", 변동유형="스테이킹보상", 방향="증가", 자산="EXA", 수량="0.01000000",
         수수료="0", 수수료자산="", 연결ID="", 원거래="", 관련자산="", TXID="", 네트워크="", 원화환산가액="48000", 비고=""),
    dict(변동ID="chg-0002", 반영일시="2029-07-10T03:00:00.000+09:00", 장부순번="1008", 변동유형="예치금이용료", 방향="증가", 자산="KRW", 수량="1234",
         수수료="0", 수수료자산="", 연결ID="", 원거래="", 관련자산="", TXID="", 네트워크="", 원화환산가액="", 비고=""),
    dict(변동ID="chg-0003", 반영일시="2029-08-01T00:10:00.000+09:00", 장부순번="1009", 변동유형="대여대가", 방향="증가", 자산="BTC", 수량="0.00100000",
         수수료="0.00001000", 수수료자산="BTC", 연결ID="lend-btc-01", 원거래="", 관련자산="BTC", TXID="", 네트워크="", 원화환산가액="150000", 비고=""),
    dict(변동ID="chg-0004", 반영일시="2029-08-02T00:10:00.000+09:00", 장부순번="1010", 변동유형="대여대가", 방향="증가", 자산="KRW", 수량="5000",
         수수료="0", 수수료자산="", 연결ID="", 원거래="", 관련자산="BTC", TXID="", 네트워크="", 원화환산가액="", 비고=""),
]

# (자산, 일시)의 원화 가격. 없으면 공시 가격이 없는 것으로 보고 시가없음으로 적는다(9.3 g)).
PRICES = {
    ("BTC", "2029-03-01T21:30:15.550+09:00"): Decimal(142000000),
    ("BTC", "2029-04-15T16:20:44.900+09:00"): Decimal(150000000),
    ("EXA", "2029-05-20T09:00:00.000+09:00"): Decimal(4800000),
    ("BTC", "2029-08-01T00:10:00.000+09:00"): Decimal(150000000),
}

# ---------------------------------------------------------------- 값 표기와 계산

ID_PREFIX = {"체결": "TR", "주문": "OR", "원화입출금": "KT", "가상자산입출금": "AT", "잔고변동": "OC", "제공자기록": "PV"}
DECREASE = {"01", "03", "06", "08"}
INCREASE = {"02", "04", "07", "09", "99"}
DISPOSAL = {"01", "03", "05"}
ACQUISITION = {"02", "04", "99"}


def cut(value):
    """소수 여덟째 자리 아래를 버린다(7.5 d))."""
    return value.quantize(EIGHT, rounding=ROUND_DOWN)


def divide(a, b):
    with localcontext() as ctx:
        ctx.prec = 60
        return cut(a / b)


def won(value):
    """원화 가액과 단가의 표기. 뒤쪽의 0은 적지 않는다."""
    if value is None:
        return ""
    text = f"{cut(value):f}"
    return text.rstrip("0").rstrip(".") if "." in text else text


def whole_won(value):
    return str(int(value))


def quantity(value):
    """가상자산 수량의 표기. 최소 단위인 소수 여덟째 자리까지 적는다(7.5 c))."""
    return f"{value.quantize(EIGHT):f}"


def number(text):
    return Decimal(text) if text else ZERO


def value_at(asset, qty, when):
    """그 시점의 시가로 계산한 원화 가액. 가격이 없으면 None."""
    price = PRICES.get((asset, when))
    return None if price is None else cut(price * qty)


def fee_of(r):
    return number(r["수수료"])


# ---------------------------------------------------------------- 원천 기록의 잔고 증감(8.1)

def deltas(kind, r):
    out = {}

    def add(asset, qty):
        if asset and qty:
            out[asset] = out.get(asset, ZERO) + qty

    if kind == "체결":
        sign = 1 if r["매매구분"] == "매수" else -1
        add(r["자산"], sign * number(r["체결수량"]))
        add(r["결제자산"], -sign * number(r["정산금액"]))
        if r["수수료자산"] != r["결제자산"]:
            add(r["수수료자산"], -fee_of(r))
    elif kind == "원화입출금":
        add("KRW", (1 if r["구분"] == "입금" else -1) * number(r["금액"]) - fee_of(r))
    elif kind == "가상자산입출금":
        add(r["자산"], (1 if r["구분"] in ("입금", "상속입금") else -1) * number(r["수량"]))
        add(r["수수료자산"], -fee_of(r))
    elif kind == "잔고변동":
        add(r["자산"], (1 if r["방향"] == "증가" else -1) * number(r["수량"]))
        add(r["수수료자산"], -fee_of(r))
    return out


SOURCES = {"체결": ("체결ID", "체결일시"), "원화입출금": ("원화입출금ID", "완료일시"), "가상자산입출금": ("입출금ID", "완료일시"),
           "잔고변동": ("변동ID", "반영일시"), "제공자기록": ("ID", "일시")}


def when_of(kind, r):
    return r[SOURCES[kind][1]]


def ledger_key(kind, r):
    return when_of(kind, r), int(r.get("장부순번") or 0)


def events():
    """모든 원천 기록을 장부에 반영한 순서대로 (기록 종류, 기록)으로 돌려준다."""
    out = [(kind, r) for kind, rows in (("체결", TRADES), ("원화입출금", KRW_TRANSFERS), ("가상자산입출금", ASSET_TRANSFERS),
                                        ("잔고변동", OTHER_CHANGES), ("제공자기록", PROVIDER_RECORDS)) for r in rows]
    out.sort(key=lambda e: ledger_key(*e))
    return out


# ---------------------------------------------------------------- 거래명세 행(9.2)

class Statement:
    def __init__(self, balances):
        self.balances = dict(balances)
        self.rows = []
        self.counts = {}
        self.columns = columns("tax_statement")
        self.assets = {a["자산ID"]: a for a in ASSETS}

    def balance(self, asset):
        return self.balances.get(asset, ZERO)

    def apply(self, asset, qty):
        self.balances[asset] = self.balance(asset) + qty

    def emit(self, when, nts_type, asset, qty, source, source_id, row_kind="일반", value=None, fee=ZERO, method="", price_source="",
             txid="", base=None, base_price=None, related="", party=""):
        """행 하나를 적고 그 행의 수량만큼 잔고를 바꾼다. 가액이 있어야 하는 행의 value가 None이면 시가없음이다."""
        n = self.counts[(source, source_id)] = self.counts.get((source, source_id), 0) + 1
        row = dict.fromkeys(self.columns, "")
        row.update(명세ID=f"{ID_PREFIX[source]}:{source_id}:{n}", 거래일시=when, 거래유형=nts_type, TXID=txid, 행구분=row_kind,
                   원천기록종류=source, 원천기록ID=source_id, 상대방구분=party, 관련자산=related)
        before = self.balance(asset or related)
        if asset:
            row.update(자산ID=asset, 자산코드=self.assets[asset]["국세청자산코드"], 자산심볼=self.assets[asset]["자산심볼"], 거래수량=quantity(qty))
            self.apply(asset, qty * ((nts_type in INCREASE) - (nts_type in DECREASE)))
        row.update(거래전잔고=quantity(before), 거래후잔고=quantity(self.balance(asset or related)))
        if nts_type in DISPOSAL | ACQUISITION:
            if value is None:
                method, price_source = "시가없음", ""
            amount, fee_column = ("양도등거래가액", "양도등수수료") if nts_type in DISPOSAL else ("취득등거래가액", "취득등수수료")
            row[amount] = won(value)
            row[fee_column] = "" if nts_type == "99" and row_kind == "대여대가" else won(fee)
            if asset and value is not None:
                row["단가"] = won(divide(value, qty))
            row.update(가액산정방법=method, 가격출처사업자번호=price_source)
            if method == "시가" and price_source:
                row["가격출처"] = PRICE_SOURCE_NAME
            if base:
                row.update(기축자산=base, 기축자산원화가격=won(base_price))
        self.rows.append(row)


def crypto_fee(r):
    """가상자산으로 낸 수수료가 있으면 (자산, 수량), 없으면 None."""
    return (r["수수료자산"], fee_of(r)) if fee_of(r) and r["수수료자산"] != "KRW" else None


def fee_row(s, when, r, source, source_id, value, method="시가"):
    """가상자산으로 낸 수수료를 원화로 매도한 것으로 보는 01 행(9.2)."""
    asset, qty = crypto_fee(r)
    s.emit(when, "01", asset, qty, source, source_id, row_kind="가상자산수수료", value=value, method=method,
           price_source=PRICE_SOURCE_BRNO if method == "시가" else "")


def merged_order(r):
    """주문 단위로 제출하는 주문의 체결을 하나로 합친다. 마지막 체결이 아니면 None."""
    fills = sorted((t for t in TRADES if t["주문ID"] == r["주문ID"] and t["체결일시"] >= BASE), key=lambda t: ledger_key("체결", t))
    if fills[-1] is not r:
        return None
    out = dict(r)
    for column in ("체결수량", "체결금액", "정산금액", "수수료"):
        out[column] = str(sum((number(t[column]) for t in fills), ZERO))
    out["수수료자산"] = next((t["수수료자산"] for t in fills if fee_of(t)), r["수수료자산"])
    return out


def trade(s, r):
    source, source_id = "체결", r["체결ID"]
    if r["주문ID"] in ORDER_LEVEL:
        # 주문 행은 마지막 체결의 자리에 놓인 기록 한 건으로 본다(10.4 T6).
        r = merged_order(r)
        if r is None:
            return
        source, source_id = "주문", r["주문ID"]
    when, asset, quote = r["체결일시"], r["자산"], r["결제자산"]
    qty, buy = number(r["체결수량"]), r["매매구분"] == "매수"
    base = {}
    if quote == "KRW":
        value, price = number(r["체결금액"]), None
        how = dict(method="원화금액")
    else:
        # 결제자산 쪽 행의 수량은 수수료를 뺀 결제자산의 증감이다.
        settled, fee = number(r["정산금액"]), fee_of(r) if r["수수료자산"] == quote else ZERO
        quote_qty = settled - fee if buy else settled + fee
        value, price = value_at(quote, quote_qty, when), PRICES.get((quote, when))
        how = dict(method="기축환산", price_source=PRICE_SOURCE_BRNO)
        base = dict(base=quote, base_price=price)
    paid, fee_method = crypto_fee(r), "시가"
    if paid is None:
        fee_value = fee_of(r)
    elif paid[0] == asset and quote == "KRW":
        fee_value, fee_method = cut(paid[1] * value / qty), "체결가격"
    else:
        fee_value = value_at(*paid, when)
    fee_cell = fee_value if fee_value is not None else ZERO
    if quote == "KRW":
        s.emit(when, "02" if buy else "01", asset, qty, source, source_id, value=value, fee=fee_cell, **how)
    elif buy:
        s.emit(when, "03", quote, quote_qty, source, source_id, value=value, **how, **base)
        s.emit(when, "04", asset, qty, source, source_id, value=value, fee=fee_cell, **how, **base)
    else:
        s.emit(when, "03", asset, qty, source, source_id, value=value, fee=fee_cell, **how, **base)
        s.emit(when, "04", quote, quote_qty, source, source_id, value=value, **how, **base)
    if paid:
        fee_row(s, when, r, source, source_id, fee_value, fee_method)


TRANSFER_TYPES = {"출금": "06", "입금": "07", "상속출금": "08", "상속입금": "09"}


def transfer(s, r):
    when, source_id = r["완료일시"], r["입출금ID"]
    s.emit(when, TRANSFER_TYPES[r["구분"]], r["자산"], number(r["수량"]), "가상자산입출금", source_id,
           txid=r["TXID"] if r["전송경로"] == "블록체인" else "", party=r["상대방구분"])
    if crypto_fee(r):
        fee_row(s, when, r, "가상자산입출금", source_id, value_at(*crypto_fee(r), when))


def other_change(s, r):
    when, source_id, asset, kind = r["반영일시"], r["변동ID"], r["자산"], r["변동유형"]
    qty, paid = number(r["수량"]), crypto_fee(r)
    lending = kind == "대여대가" or (kind == "스테이킹보상" and STAKING_AS_LENDING)
    if asset == "KRW" and kind != "대여대가":
        return
    if kind not in ("대여대가", "스테이킹보상", "에어드랍", "하드포크", "수수료"):
        # 표 1이 행을 정하지 않은 변동유형. 행 없이 잔고만 바꾸며 연간 집계의 기타증감에 들어간다.
        for a, d in deltas("잔고변동", r).items():
            s.apply(a, d)
        return
    price = dict(method="시가", price_source=PRICE_SOURCE_BRNO)
    if kind == "수수료":
        s.emit(when, "01", asset, qty, "잔고변동", source_id, row_kind="가상자산수수료", value=value_at(asset, qty, when), **price)
        return
    fee_value = value_at(*paid, when) if paid else fee_of(r)
    fee_cell = fee_value if fee_value is not None else ZERO
    if asset == "KRW":
        s.emit(when, "05", "", None, "잔고변동", source_id, value=qty, fee=fee_cell, method="원화금액", related=r["관련자산"])
    else:
        value = value_at(asset, qty, when)
        if lending:
            s.emit(when, "05", asset, qty, "잔고변동", source_id, value=value, fee=fee_cell, txid=r["TXID"], **price)
        s.emit(when, "99", asset, qty, "잔고변동", source_id, row_kind="대여대가" if lending else "일반", value=value,
               fee=ZERO if lending else fee_cell, txid=r["TXID"], **price)
    if paid:
        fee_row(s, when, r, "잔고변동", source_id, fee_value)


def provider_record(s, r):
    """잔고를 바꾸지 않는 제공자 장부 기록의 행. 행의 수량은 다음 행의 잔고에 남기지 않는다."""
    qty, before = number(r["수량"]), s.balance(r["자산"])
    s.emit(r["일시"], r["거래유형"], r["자산"], qty, "제공자기록", r["ID"], value=value_at(r["자산"], qty, r["일시"]),
           method="시가", price_source=PRICE_SOURCE_BRNO, party=r["상대방구분"])
    s.balances[r["자산"]] = before


# ---------------------------------------------------------------- 연간 집계(9.5)와 기준일 보유분(9.6)

def year_start(year):
    return f"{year}-01-01T00:00:00.000+09:00"


def row_effect(row):
    qty = number(row["거래수량"])
    return qty * ((row["거래유형"] in INCREASE) - (row["거래유형"] in DECREASE))


def other_totals(year, asset, rows, records):
    """원천 기록마다 (원천 기록의 증감 - 거래명세 행의 수량 효과)를 구해 양수와 음수를 따로 더한다."""
    gap = {}
    for kind, r in records:
        if kind == "제공자기록" or when_of(kind, r)[:4] != str(year):
            continue
        key = ("주문", r["주문ID"]) if kind == "체결" and r["주문ID"] in ORDER_LEVEL else (kind, r[SOURCES[kind][0]])
        gap[key] = gap.get(key, ZERO) + deltas(kind, r).get(asset, ZERO)
    for row in rows:
        key = ("제공자기록", "") if row["원천기록종류"] == "제공자기록" else (row["원천기록종류"], row["원천기록ID"])
        gap[key] = gap.get(key, ZERO) - row_effect(row)
    return sum((v for v in gap.values() if v > 0), ZERO), -sum((v for v in gap.values() if v < 0), ZERO)


def annual_summary(rows, records, balance_at, holdings):
    out, closing = [], {}
    applied = {h["자산ID"]: h["적용단가(거래소집계)"] for h in holdings}
    for year in range(int(START[:4]), int(END[:4]) + 1):
        if year < int(BASE[:4]) or year_start(year) < START or year_start(year + 1) > END:
            continue
        for a in sorted(ASSETS, key=lambda x: x["자산ID"]):
            asset = a["자산ID"]
            own = [r for r in rows if r["거래일시"][:4] == str(year) and r["자산ID"] == asset]
            money = [r for r in rows if r["거래일시"][:4] == str(year) and not r["자산ID"] and r["관련자산"] == asset]
            opening, ending = balance_at[year_start(year)].get(asset, ZERO), balance_at[year_start(year + 1)].get(asset, ZERO)
            more, less = other_totals(year, asset, own, records)
            if not (own or money or more or less or opening or ending):
                continue

            def total(types, column, source=own):
                return sum((number(r[column]) for r in source if r["거래유형"] in types), ZERO)

            acquired = int(total(ACQUISITION, "취득등거래가액"))
            out_qty, in_qty = total({"06", "08"}, "거래수량"), total({"07", "09"}, "거래수량")
            increase = total(ACQUISITION, "거래수량") + in_qty
            decrease = total({"01", "03"}, "거래수량") + out_qty
            cost = "" if opening <= 0 else applied.get(asset, "") if year == int(BASE[:4]) else closing.get(asset, "")
            held = max(opening, ZERO)
            if held + increase == 0 or (held and not cost):
                closing[asset] = ""
            else:
                closing[asset] = won(divide(held * number(cost) + acquired, held + increase))
            out.append({
                "대상연도": str(year), "자산ID": asset, "자산코드": a["국세청자산코드"], "자산심볼": a["자산심볼"],
                "양도등수량": quantity(total({"01", "03"}, "거래수량")),
                "양도등가액": whole_won(total({"01", "03"}, "양도등거래가액")), "양도등수수료": whole_won(total({"01", "03"}, "양도등수수료")),
                "취득등수량": quantity(total(ACQUISITION, "거래수량")), "취득등가액": str(acquired), "취득등수수료": whole_won(total(ACQUISITION, "취득등수수료")),
                "이전상속수량": quantity(total({"08"}, "거래수량")), "이전상속외수량": quantity(total({"06"}, "거래수량")), "이전합계수량": quantity(out_qty),
                "인입상속수량": quantity(total({"09"}, "거래수량")), "인입상속외수량": quantity(total({"07"}, "거래수량")), "인입합계수량": quantity(in_qty),
                "대여수량": quantity(total({"05"}, "거래수량")), "대여가액": whole_won(total({"05"}, "양도등거래가액", own + money)),
                "대여수수료": whole_won(total({"05"}, "양도등수수료", own + money)),
                "기초재고수량": quantity(opening), "기초재고단가(거래소집계)": cost, "기초재고수정여부": "N",
                "증가수량": quantity(increase), "증가단가(거래소집계)": won(divide(Decimal(acquired), increase)) if increase else "",
                "감소수량": quantity(decrease), "기타증가수량": quantity(more), "기타감소수량": quantity(less),
                "기말재고수량": quantity(ending), "기말재고단가(거래소집계)": closing[asset],
            })
    return out


def opening_holdings(balance_at):
    if not START <= BASE < END:
        return []
    out = []
    for a in sorted(ASSETS, key=lambda x: x["자산ID"]):
        qty = balance_at[BASE].get(a["자산ID"], ZERO)
        if qty <= 0:
            continue
        price, basis, cost, cost_method, coverage = OPENING_VALUES[a["자산ID"]]
        known = [x for x in (price, cost) if x is not None]
        out.append({
            "기준시점": BASE, "자산ID": a["자산ID"], "자산코드": a["국세청자산코드"], "자산심볼": a["자산심볼"], "보유수량": quantity(qty),
            "시가": won(price), "시가구분": basis, "시가출처": MARKET_PRICE_SOURCE if basis == "2호공시" else "",
            "거래소취득단가": won(cost), "취득단가산정방법": cost_method, "취득가액확인범위": coverage,
            "적용단가(거래소집계)": won(max(known)) if known else "", "수정여부": "N", "비고": "",
        })
    return out


# ---------------------------------------------------------------- 파일 쓰기

def columns(record_type):
    schema = json.loads((SCHEMAS / "tables" / f"{record_type}.json").read_text(encoding="utf-8"))
    return [f["name"] for f in schema["fields"]]


def csv_bytes(record_type, rows):
    buf = io.StringIO(newline="")
    writer = csv.writer(buf, lineterminator="\r\n")
    header = columns(record_type)
    writer.writerow(header)
    writer.writerows([r[h] for h in header] for r in rows)
    return b"\xef\xbb\xbf" + buf.getvalue().encode("utf-8")


def snapshots():
    years = [year_start(y) for y in range(int(START[:4]), int(END[:4]) + 1)]
    return sorted({START, END} | {y for y in years if START <= y <= END})


def balances_at(times, records):
    """기준시점마다 그 일시 전의 기록만 반영한 잔고."""
    out = {}
    for t in times:
        held = dict(OPENING)
        for kind, r in records:
            if when_of(kind, r) < t:
                for asset, qty in deltas(kind, r).items():
                    held[asset] = held.get(asset, ZERO) + qty
        out[t] = held
    return out


def build_tables():
    records = events()
    times = snapshots()
    balance_at = balances_at(times, records)
    s = Statement(OPENING)
    steps = {"체결": trade, "가상자산입출금": transfer, "잔고변동": other_change, "제공자기록": provider_record}
    for kind, r in records:
        if when_of(kind, r) < BASE:
            for asset, qty in deltas(kind, r).items():
                s.apply(asset, qty)
        elif kind in steps:
            steps[kind](s, r)
    holdings = opening_holdings(balance_at)

    def ordered(kind, rows):
        return sorted(rows, key=lambda r: ledger_key(kind, r))

    return {
        "assets": sorted(ASSETS, key=lambda a: a["자산ID"]),
        "trades": ordered("체결", TRADES),
        "krw_transfers": ordered("원화입출금", KRW_TRANSFERS),
        "asset_transfers": ordered("가상자산입출금", ASSET_TRANSFERS),
        "other_changes": ordered("잔고변동", OTHER_CHANGES),
        "balances": [{"기준시점": t, "자산": a, "수량": won(q) if a == "KRW" else quantity(q)}
                     for t in times for a, q in sorted(balance_at[t].items()) if q],
        "tax_statement": s.rows,
        "annual_summary": annual_summary(s.rows, records, balance_at, holdings),
        "opening_holdings": holdings,
    }


def build_manifest(files):
    references = {
        "ntsAssetCodeTableDate": "2029-01-04",
        "ntsForms": [{"form": "30-3", "revision": "2026-03-20"}, {"form": "30-4", "revision": "2026-03-20"}],
    }
    if FILING_DIFFERENCES:
        references["ntsFilingDifferences"] = list(FILING_DIFFERENCES)
    return {
        "specification": "VADT",
        "specificationVersion": "1.0.0-draft.2",
        "packageId": PACKAGE_ID,
        "packageType": "test",
        "generatedAt": GENERATED_AT,
        "provider": {
            "name": "예시거래소(가상)",
            "businessRegistrationNumber": "0000000000",
            "realNameAccountBank": {"name": "예시은행(가상)", "businessRegistrationNumber": "0000000002"},
            "basePriceProviderBRNO": PRICE_SOURCE_BRNO,
        },
        "account": {"pseudonymousId": PSEUDONYMOUS_ID, "idScheme": "HMAC-SHA-256", "keyVersion": "1", "accountSeq": "001"},
        "period": {"start": START, "end": END},
        "conformance": 2,
        "references": references,
        "files": files,
        "balanceSnapshots": snapshots(),
        "delivery": {"method": "download"},
    }


def main():
    contents, files = {}, []
    for record_type, rows in build_tables().items():
        name, data = f"{record_type}.csv", csv_bytes(record_type, rows)
        contents[name] = data
        files.append({"path": name, "recordType": record_type, "rows": len(rows), "bytes": len(data),
                      "hash": "sha256:" + hashlib.sha256(data).hexdigest()})
    manifest = json.dumps(build_manifest(files), ensure_ascii=False, indent=2) + "\n"
    contents = {"manifest.json": manifest.encode("utf-8"), **contents}
    if OUT_DIR.exists():
        shutil.rmtree(OUT_DIR)
    OUT_DIR.mkdir(parents=True)
    with zipfile.ZipFile(ZIP_PATH, "w", zipfile.ZIP_DEFLATED) as z:
        for name, data in contents.items():
            (OUT_DIR / name).write_bytes(data)
            info = zipfile.ZipInfo(name, date_time=(2030, 1, 1, 0, 0, 0))
            info.compress_type = zipfile.ZIP_DEFLATED
            info.external_attr = 0o644 << 16
            z.writestr(info, data)
    print(f"{OUT_DIR}에 파일 {len(contents)}개, {ZIP_PATH.name}을 만들었다.")


if __name__ == "__main__":
    main()
