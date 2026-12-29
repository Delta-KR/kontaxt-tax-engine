import { describe,it,expect,vi } from 'vitest';
import { syntheticKoreanSpotLedgerHistory } from '@/lib/testing/korean-spot-ledger-fixtures';
import { reviewKoreanSpotHistory } from '@/lib/connectors/korean-spot-ledger';
import { reviewSpotLedgerHistory } from '@/lib/connectors/reviewed-spot-ledger';
import { applyOrderFeeAllocation, validateOrderFeeAllocationGroups } from '@/lib/engine/order-fee-allocation';
import { normalize } from '@/lib/engine/normalizer';
import { StaticExchangeRateProvider } from '@/lib/engine/exchange-rate';
const owner='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const build=(provider:'upbit'|'bithumb'='bithumb')=>syntheticKoreanSpotLedgerHistory(owner,provider);
const rawOrder=(data:ReturnType<typeof build>,patch:Record<string,unknown>)=>{data.orders[0].rawJson=JSON.stringify({...JSON.parse(data.orders[0].rawJson),...patch});};
describe('Independent Korean converter source review',()=>{
  it.each(['upbit','bithumb'] as const)('accepts terminal cancellation as complete %s executions',async provider=>{
    const data=build(provider);data.orders[0].observedState='cancel';rawOrder(data,{state:'cancel',volume:'0.01',remaining_volume:'0.008',time_in_force:'ioc'});
    const result=reviewSpotLedgerHistory(data);expect(result.transactions).toHaveLength(2);validateOrderFeeAllocationGroups(result.transactions);
    expect((await normalize(result.transactions,new StaticExchangeRateProvider([]))).reduce((s,r)=>s+r.feeKRW,0)).toBe(1);
  });
  it.each(['0.001999999999999999','0.002000000000000001','1e9999'])('rejects execution volume mismatch/unsafe %s',value=>{
    const data=build();rawOrder(data,{executed_volume:value});expect(()=>reviewKoreanSpotHistory(data)).toThrow();
  });
  it('rejects order-level sum mismatch even if each fill is individually valid',()=>{
    const data=build();data.records[1].amount='0.002';data.records[1].cost='200';data.records[1].rawJson=JSON.stringify({...JSON.parse(data.records[1].rawJson),volume:'0.002',funds:'200'});
    rawOrder(data,{executed_funds:'300'});expect(()=>reviewKoreanSpotHistory(data)).toThrow();
  });
  it('rejects duplicate fill IDs even when split between independent native order groups',()=>{
    const data=build();const second=structuredClone(data.orders[0]);second.orderId='second';second.recordRows=[1];second.returnedTradesCount=1;second.reportedTradesCount='1';
    second.rawJson=JSON.stringify({...JSON.parse(second.rawJson),uuid:'second',trades_count:'1',executed_volume:'0.001',executed_funds:'100'});
    data.orders[0].recordRows=[0];data.orders[0].returnedTradesCount=1;data.orders[0].reportedTradesCount='1';rawOrder(data,{trades_count:'1',executed_volume:'0.001',executed_funds:'100'});data.orders.push(second);
    data.records[1].orderId='second';data.records[1].id=data.records[0].id;data.records[1].rawJson=JSON.stringify({...JSON.parse(data.records[1].rawJson),uuid:data.records[0].id});
    expect(()=>reviewKoreanSpotHistory(data)).toThrow();
  });
  it('keeps skipped groups explicit when no sibling remains inside selected dates',()=>{
    const data=build();data.records=[];data.recordsOutsideRange=2;data.orders[0].recordRows=[];
    expect(reviewKoreanSpotHistory(data)).toMatchObject({transactions:[],excludedOrders:[{reason:'partial-order',fills:0}]});
  });
  it('rejects missing Bithumb native aggregate funds while Upbit does not require that field',()=>{
    for(const provider of ['upbit','bithumb'] as const){const data=build(provider);const raw=JSON.parse(data.orders[0].rawJson);delete raw.executed_funds;data.orders[0].rawJson=JSON.stringify(raw);
      if(provider==='bithumb')expect(()=>reviewKoreanSpotHistory(data)).toThrow();else expect(reviewKoreanSpotHistory(data).transactions).toHaveLength(2);}
  });
  it('remains non-mutating through grouped fee review',()=>{
    const data=build();const frozen=JSON.stringify(data);reviewKoreanSpotHistory(data);expect(JSON.stringify(data)).toBe(frozen);
  });
  it('requires provider quote scope rather than guessing a fee currency from a token name',()=>{
    const data=build('upbit');data.scope.symbol='BTC/USD';data.records.forEach(r=>{r.symbol='BTC/USD';r.rawJson=JSON.stringify({...JSON.parse(r.rawJson),market:'USD-BTC'});});data.orders[0].market='USD-BTC';rawOrder(data,{market:'USD-BTC'});
    expect(()=>reviewKoreanSpotHistory(data)).toThrow();
  });
  it('retains a precise source order fee whose per-fill values are expressly derived',()=>{
    const data=build();const exact='0.123456789012345678';data.orders[0].paidFee=exact;rawOrder(data,{paid_fee:exact});
    const sourceRows=reviewKoreanSpotHistory(build()).transactions.map(tx=>{const source={...tx.source!};delete source.orderFeeAllocation;return {...tx,source};});
    const supported=applyOrderFeeAllocation(sourceRows,{totalFee:exact,currency:'KRW',evidenceDigest:'b'.repeat(64),weights:['100','100']});
    expect(supported[0].source!.orderFeeAllocation!.totalFee).toBe(exact);
    expect(reviewKoreanSpotHistory(data).transactions[0].source!.orderFeeAllocation!.totalFee).toBe(exact);
  });
  it('characterizes evidence sort independence from user/server locale',()=>{
    const data=build('upbit');data.records[1].timestamp=data.records[0].timestamp;
    ['fill-I','fill-i'].forEach((id,i)=>{data.records[i].id=id;data.records[i].rawJson=JSON.stringify({...JSON.parse(data.records[i].rawJson),uuid:id,created_at:new Date(data.records[i].timestamp).toISOString()});});
    const original=String.prototype.localeCompare;
    let en:string, tr:string;
    try { vi.spyOn(String.prototype,'localeCompare').mockImplementation(function(this:string,other:string){return original.call(this,other,'en');});en=reviewKoreanSpotHistory(data).transactions[0].source!.orderFeeAllocation!.evidenceDigest; }
    finally { vi.restoreAllMocks(); }
    try { vi.spyOn(String.prototype,'localeCompare').mockImplementation(function(this:string,other:string){return original.call(this,other,'tr');});tr=reviewKoreanSpotHistory(data).transactions[0].source!.orderFeeAllocation!.evidenceDigest; }
    finally { vi.restoreAllMocks(); }
    expect(en!).toBe(tr!);
  });
});
