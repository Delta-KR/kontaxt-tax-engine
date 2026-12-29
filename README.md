# Kontaxt Engine

한국 거주자의 가상자산 양도소득세를 모의계산하는 엔진입니다. 거래소 파일과 API에서 거래를 읽고, 원화로 정리하고, 총평균법으로 세액을 계산해 PDF와 CSV로 내보냅니다.

[Kontaxt](https://kontaxt.kr)가 쓰던 계산 코드입니다. 서비스는 가상자산 과세가 시작되는 2029년에 돌아올 예정이라 지금은 쉬고 있고, 그동안 엔진을 공개합니다. 웹·모바일 화면과 로그인, 결제, 데이터베이스 같은 서비스 코드는 이 저장소에 없습니다.

> **세무 자문이 아닙니다.** 계산 결과는 모의계산이며 신고의 정확성을 보증하지 않습니다. 과세는 2029년 1월 1일, 첫 신고는 2030년 5월 예정이고, 그 전에 법령이 다시 바뀔 수 있습니다. 신고 전에는 현행 법령과 세무 전문가의 확인을 거치세요.

*Kontaxt Engine is a TypeScript library that simulates Korean crypto capital-gains tax: exchange file parsers, read-only exchange and wallet connectors, a total-average cost engine, and PDF/CSV reports. Results are estimates, not tax advice.*

## 들어 있는 것

| 위치 | 내용 |
|---|---|
| `lib/engine/` | 총평균법, 의제취득가액, 필요경비 의제, 결손금 이월, 세액 계산. 선입선출법과 이동평균법은 비교용 |
| `lib/engine/` 안의 `normalizer`, `dedupe`, `exchange-rate` | 원화 환산, 코인 간 교환 분리, 중복 확인 |
| `lib/parsers/` | 전용 파서 5종(업비트 PDF, 바이낸스·비트겟·바이비트·크라켄 CSV)과, 다른 거래소 CSV의 열을 직접 연결하는 파서 |
| `lib/connectors/` | 거래소 API에서 거래를 읽는 코드. 주문·출금 기능은 없음 |
| `lib/wallet/`, `lib/dex/` | 비트코인·이더리움 계열·솔라나 지갑과 일부 탈중앙화 거래소의 공개 기록 조회 |
| `lib/report/` | 신고 참고용 PDF, 전체 거래 원장 CSV, 계산 명세 CSV |
| `docs/design.md` | 계산 순서와 근거 조문 |
| `docs/examples.md` | 손으로 따라가 볼 수 있는 계산 예제 10건 |
| `standards/vadt/` | 거래소가 이용자에게 줄 거래내역 세무 자료의 공통 규격(안) VADT. 규격 문서, 스키마, 예시, 검증기 |

## 빠르게 써 보기

Node.js 22가 필요합니다.

```bash
npm install
npm run example
```

`examples/calculate.ts`가 바이낸스 CSV 한 개를 읽어 2029년 세액까지 계산합니다. 핵심은 세 줄입니다.

```ts
const parsed = parseText(csv);                            // 거래소 파일 → 거래
const transactions = await normalize(parsed, rates);      // 외화 거래 → 원화 거래
const result = calculateTax({ transactions, year: 2029 }); // 원화 거래 → 세액
```

환율은 직접 넣어야 합니다. `ExchangeRateProvider`를 구현해 거래일의 환율을 돌려주면 됩니다. `lib/engine/rates-data.ts`의 값은 예제와 시험에 쓰는 어림값입니다.

이름이 `.server.ts`로 끝나는 파일과 업비트 PDF 파서는 `server-only` 표시를 씁니다. Next.js 밖의 Node.js에서 쓸 때는 `node --conditions=react-server`로 실행하세요.

```bash
npm run typecheck
npm test
```

## 거래내역 공통 규격(안) VADT

거래소마다 다른 거래내역 파일을 세금 계산에 바로 쓸 수 있게 맞추자고 제안하는 초안입니다. 의견을 받는 단계이며, 국가표준이나 국세청 서식이 아니고 어떤 기관의 승인도 받지 않았습니다. [읽어보기](standards/vadt/읽어보기.md)부터 보세요. 엔진의 파서는 아직 이 규격의 파일을 읽지 않습니다.

## 알고 써야 할 한계

- 거주자 개인만 지원합니다. 비거주자 신고는 계산하지 않습니다.
- 현물 매매가 대상입니다. 파생상품은 지원하지 않고, 스테이킹·에어드롭·대여·채굴은 유형만 표시할 뿐 따로 계산하지 않습니다.
- 파서와 API 연결은 대부분 공식 문서와 지어낸 자료로 시험했습니다. 실제 계정으로 확인하지 못한 거래소가 많고, 거래소가 양식을 바꾸면 읽지 못하거나 잘못 읽을 수 있습니다. 읽은 건수와 금액을 원본과 대조하세요.
- 코드와 PDF의 문구는 국회 의결안(의안 제2223414호)을 기준으로 썼습니다. 이 개정은 2026년 12월 22일 법률 제22151호로 공포됐습니다. 뒤따르는 시행령 개정은 아직 반영하지 않았습니다.
- 거래소 API는 각 거래소의 약관을 직접 확인하고 본인 키로 쓰세요. 조회 전용 키만 쓰고, 키를 저장소에 올리지 마세요.

## 라이선스

Copyright © 2026 Kontaxt.

[GNU Affero General Public License v3.0 또는 그 이후 버전](LICENSE)으로 공개합니다. 누구나 쓰고 고칠 수 있지만, 고친 버전을 배포하거나 온라인 서비스로 제공하면 그 이용자에게 고친 코드도 같은 조건으로 공개해야 합니다.

`standards/vadt/`는 AGPL이 아니라 따로 정한 [이용조건](standards/vadt/이용조건-v1-초안2.md)을 따릅니다. 규격 문서와 스키마는 CC BY-ND 4.0과 구현을 위한 추가 허락, 참고 구현은 Apache License 2.0입니다.

Kontaxt 이름과 로고는 이 라이선스로 허락하지 않습니다. 고친 버전은 다른 이름으로 운영해 주세요. 다른 사람의 권리가 있는 것은 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)에 적었습니다.

보안 문제는 [SECURITY.md](SECURITY.md)의 방법으로, 오류와 제안은 [CONTRIBUTING.md](CONTRIBUTING.md)를 보고 알려 주세요.
