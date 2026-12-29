import { describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { applyOrderFeeAllocation, validateOrderFeeAllocationGroups } from '../order-fee-allocation';
import { normalize } from '../normalizer';
import { dedupeParsedTransactions } from '../dedupe';
import { parsedFromWire, parsedToWire, unifiedToWire } from '../wire';
import { StaticExchangeRateProvider, kstYearOf } from '../exchange-rate';
import { previousParsedSchema } from '@/lib/validation/calculate';
import { unifiedTransactionSchema } from '@/lib/validation/report';
import { ParseError } from '@/lib/parsers/parser.interface';
import type { ParsedTransaction } from '../types';

const rates = new StaticExchangeRateProvider([]);
function row(id:string, overrides:Partial<ParsedTransaction>={}):ParsedTransaction {
  return { id,date:new Date('2027-03-02T01:00:00Z'),type:'BUY',coin:'BTC',amount:1,pricePerUnit:100,total:100,fee:0,
    exchange:'Upbit',quoteCurrency:'KRW',feeCurrency:'KRW',source:{kind:'api',accountId:'credential:'+'a'.repeat(64),market:'BTC/KRW',tradeId:id,orderId:'order-1'},...overrides };
}
function group(fee='0.8', rows=[row('1'),row('2')],weights=rows.map(r=>String(r.total))) {
  return applyOrderFeeAllocation(rows,{totalFee:fee,currency:rows[0].quoteCurrency,evidenceDigest:'b'.repeat(64),weights});
}
const fees = (rows:Awaited<ReturnType<typeof normalize>>) => rows.map(r=>r.feeKRW);
const total = (values:number[])=>values.reduce((a,b)=>a+b,0);
describe('exact order fee allocation',()=>{
  it('preserves original input/raw fee while allocating two 0.4 shares to one KRW',async()=>{
    const input=[row('1'),row('2')], snapshot=structuredClone(input);const allocated=group('0.8',input);
    expect(input).toEqual(snapshot);expect(allocated.map(r=>r.fee)).toEqual([0.4,0.4]);
    expect(fees(await normalize(allocated,rates))).toEqual([1,0]);
    expect(allocated[0].source?.orderFeeAllocation).toMatchObject({totalFee:'0.8',weight:'100',weightTotal:'200',fillCount:2,version:'quote-gross-v1'});
  });
  it.each([['0',0],['0.5',1],['1.2',1],['1.5',2],['2.8',3]])('conserves rounded order %s as %i KRW',async(fee,expected)=>{
    expect(total(fees(await normalize(group(fee),rates)))).toBe(expected);
  });
  it('uses exact rational weights for a repeating one-third share',async()=>{
    const allocated=group('1',[row('1'),row('2'),row('3')]);
    expect(allocated.map(r=>r.fee)).toEqual([1/3,1/3,1/3]);expect(fees(await normalize(allocated,rates))).toEqual([1,0,0]);
  });
  it('selects largest remainder before timestamp and native ID tie breaks',async()=>{
    const allocated=group('1',[row('2',{total:30}),row('1',{total:70})]);
    const normalized=await normalize(allocated,rates);expect(normalized.find(r=>r.source?.tradeId==='1')?.feeKRW).toBe(1);
    const reversed=group('1',[row('2'),row('1')]);
    expect(reversed[0].source?.orderFeeAllocation?.groupDigest).toBe(group('1')[0].source?.orderFeeAllocation?.groupDigest);
    expect((await normalize(reversed,rates)).find(r=>r.source?.tradeId==='1')?.feeKRW).toBe(1);
  });
  it('uses each fill date FX and rounds the combined exact converted total',async()=>{
    const a=row('1',{coin:'ETH',pricePerUnit:0.001,total:0.001,quoteCurrency:'BTC',feeCurrency:'BTC',isSwap:true});
    a.source={...a.source!,market:'ETH/BTC'};const b={...a,id:'2',date:new Date('2027-03-03T01:00:00Z'),source:{...a.source!,tradeId:'2'}};
    const allocated=group('0.00000001',[a,b]);
    const fx=new StaticExchangeRateProvider([['2027-03-02','BTC','KRW',100_000_000],['2027-03-03','BTC','KRW',120_000_000]],0);
    const normalized=await normalize(allocated,fx);
    expect(total(fees(normalized))).toBe(1);expect(normalized.filter(r=>r.accountingRole==='source').map(r=>r.feeKRW)).toEqual([0,1]);
    expect(normalized.filter(r=>r.accountingRole==='generated').map(r=>r.feeKRW)).toEqual([0,0]);
    expect(normalized.every(r=>r.source?.orderFeeAllocation)).toBe(true);
  });
  it.each(['BUY', 'SELL'] as const)('normalizes a legacy stablecoin API %s order into both legs without duplicating its allocated fee',async(type)=>{
    const rows=['1','2'].map(id=>row(id,{type,quoteCurrency:'USDT',feeCurrency:'USDT',isSwap:false,
      source:{...row(id).source!,market:'BTC/USDT'}}));
    const allocated=group('0.0008',rows);
    const reloaded=previousParsedSchema.parse(allocated.map(parsedToWire)).map(parsedFromWire);
    const fx=new StaticExchangeRateProvider([['2027-03-02','USDT','KRW',1500]],0);
    const normalized=await normalize(reloaded,fx);
    expect(normalized).toHaveLength(4);
    expect(normalized.filter(tx=>tx.coin==='USDT').map(tx=>tx.type)).toEqual(type==='BUY'?['SELL','SELL']:['BUY','BUY']);
    expect(total(fees(normalized))).toBe(1);
    expect(normalized.filter(tx=>tx.accountingRole==='generated').map(tx=>tx.feeKRW)).toEqual([0,0]);
    expect(normalized.every(tx=>tx.source?.orderFeeAllocation?.groupDigest===allocated[0].source?.orderFeeAllocation?.groupDigest)).toBe(true);
    expect(reloaded.every(tx=>tx.isSwap===false)).toBe(true);
  });
  it('does not regroup a complete order separately at a KST year boundary',async()=>{
    const allocated=group('0.8',[row('1',{date:new Date('2026-12-31T14:59:59Z')}),row('2',{date:new Date('2026-12-31T15:00:00Z')})]);
    const normalized=await normalize(allocated,rates);
    expect(normalized.map(r=>[kstYearOf(r.date),r.feeKRW])).toEqual([[2026,1],[2027,0]]);
    await expect(normalize(allocated.slice(1),rates)).rejects.toBeInstanceOf(ParseError);
  });
  it('preserves proof through parsed/unified wire schemas and re-normalization',async()=>{
    const allocated=group();const wire=previousParsedSchema.parse(allocated.map(parsedToWire));
    expect(wire[0].source?.orderFeeAllocation).toEqual(allocated[0].source?.orderFeeAllocation);
    const reloaded=wire.map(parsedFromWire), normalized=await normalize(reloaded,rates);
    expect(normalized.map(unifiedToWire).map(r=>unifiedTransactionSchema.parse(r).source)).toEqual(wire.map(r=>r.source));
    expect(fees(normalized)).toEqual([1,0]);
  });
  it('accepts identical whole-group reimport after dedupe without counting twice',async()=>{
    const allocated=group();const result=dedupeParsedTransactions([...allocated,...structuredClone(allocated)]);
    expect(result.duplicates).toBe(2);expect(result.identityConflicts).toBe(0);expect(fees(await normalize(result.unique,rates))).toEqual([1,0]);
  });
  it.each(['totalFee','groupDigest','evidenceDigest','weight','weightTotal','currency','fillCount','version'])('rejects changed %s proof before dedupe',field=>{
    const allocated=group(), changed=structuredClone(allocated[0]);
    Object.assign(changed.source!.orderFeeAllocation!,{[field]:field==='fillCount'?1:field.includes('Digest')?'c'.repeat(64):'2'});
    expect(()=>dedupeParsedTransactions([...allocated,changed])).toThrow(ParseError);
  });
  it('rejects same-order incomplete/bare rows and changed native ID members',()=>{
    const allocated=group();const bare=structuredClone(allocated[1]);delete bare.source!.orderFeeAllocation;
    expect(()=>dedupeParsedTransactions([allocated[0],bare])).toThrow(ParseError);
    expect(()=>validateOrderFeeAllocationGroups([allocated[0]])).toThrow(ParseError);
    expect(()=>validateOrderFeeAllocationGroups([allocated[0],allocated[0]])).toThrow(ParseError);
    const changed=structuredClone(allocated);changed[1].source!.tradeId='new';
    expect(()=>validateOrderFeeAllocationGroups(changed)).toThrow(ParseError);
  });
  it.each(['fee','amount','pricePerUnit','total','date','coin','quoteCurrency','feeCurrency','type','exchange'])('rejects modified economic %s',field=>{
    const changed=structuredClone(group());
    Object.assign(changed[0],{[field]:field==='date'?new Date('2027-03-01T01:00:00Z'):['fee','amount','pricePerUnit','total'].includes(field)?7:'tampered'});
    expect(()=>validateOrderFeeAllocationGroups(changed)).toThrow(ParseError);
  });
  it.each(['kind','accountId','orderId','market','tradeId'])('rejects modified source %s',field=>{
    const changed=structuredClone(group());Object.assign(changed[0].source!,{[field]:'tampered'});
    expect(()=>validateOrderFeeAllocationGroups(changed)).toThrow(ParseError);
  });
  it.each(['1e999','1e-999','1e101','1e-101','NaN','Infinity','-1','0x10','1junk','1'.repeat(257)])('bounds invalid decimal %s before exponent work',value=>{
    expect(()=>group(value)).toThrow(ParseError);
  });
  it('rejects weight mismatch/zero, unsupported scope and group >100',()=>{
    expect(()=>group('1',undefined,['99','100'])).toThrow(ParseError);
    expect(()=>group('1',undefined,['0','100'])).toThrow(ParseError);
    expect(()=>group('1',[row('1',{source:{kind:'file'}})])).toThrow(ParseError);
    expect(()=>group('1',Array.from({length:101},(_,i)=>row(String(i))))).toThrow(ParseError);
  });
  it('validates malformed complete groups before any rate call and preserves missing-rate failures',async()=>{
    const spy=vi.spyOn(rates,'getRateWithMeta');const incomplete=group().slice(0,1);
    await expect(normalize(incomplete,rates)).rejects.toThrow(ParseError);expect(spy).not.toHaveBeenCalled();spy.mockRestore();
    const usd=group('1',[row('1',{quoteCurrency:'USDT',feeCurrency:'USDT',source:{...row('1').source!,market:'BTC/USDT'}})]);
    await expect(normalize(usd,rates)).rejects.toThrow('환율 데이터 누락');
  });
  it('matches an independent SHA256 of a canonical scope and economic member tuple',()=>{
    const allocated=group();
    const scope=JSON.stringify(['upbit','credential:'+'a'.repeat(64),'BTC/KRW','order-1']);
    const payload=['kontaxt:order-fee-allocation:quote-gross-v1',scope,
      ['quote-gross-v1','b'.repeat(64),'0.8','KRW',2,'200'],
      ['1','2'].map(id=>[id,'2027-03-02T01:00:00.000Z','BUY','BTC',1,100,100,'100'])];
    expect(allocated[0].source?.orderFeeAllocation?.groupDigest).toBe(createHash('sha256').update(JSON.stringify(payload)).digest('hex'));
  });
  it('rejects proof accounting-mode changes even when every group member is changed',()=>{
    for(const patch of [{isSwap:true},{incomeKind:'lending' as const}]){
      expect(()=>validateOrderFeeAllocationGroups(group().map(r=>({...r,...patch})))).toThrow(ParseError);
    }
  });
  it('keeps native decimal spelling in proof and supports tiny finite derived shares',async()=>{
    const allocated=group('+1e-100');expect(allocated[0].source?.orderFeeAllocation?.totalFee).toBe('+1e-100');
    expect(allocated.map(r=>r.fee)).toEqual([5e-101,5e-101]);expect(fees(await normalize(allocated,rates))).toEqual([0,0]);
  });
  it('rejects invalid FX values instead of emitting negative/unsafe group fees',async()=>{
    for(const rate of [0,-1,Infinity,NaN,1e16]){
      const provider={getRate:async()=>rate,getRateWithMeta:async()=>({rate,sourceDate:'2027-03-02',source:'static' as const,sourceName:'synthetic'})};
      await expect(normalize(group(),provider)).rejects.toThrow(ParseError);
    }
  });
  it('legacy rows retain previous rounding and identity conflicts',async()=>{
    expect(fees(await normalize([row('1',{fee:0.4})],rates))).toEqual([0]);
    expect(dedupeParsedTransactions([row('1'),row('1',{fee:1})]).identityConflicts).toBe(1);
  });
});
