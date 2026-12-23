import test from 'node:test';
import assert from 'node:assert/strict';
import HyperliquidConnector from '../../hyperliquid.js';
import { validateFundingWindow, getFundingRatesWithHistory } from '../../utils/funding.js';
import { getCurrentPositionFundingSignal } from '../../utils/position-decision.js';

const HOUR = 3600000;
function hours(end = Date.now() - 60000) {  // the bot's window ends a minute past an hour
  return Array.from({length:168},(_,i)=>({time:(Math.floor(end/HOUR)-167+i)*HOUR,fundingRate:'0.0000125'}));
}

test('seven-day funding validation rejects missing, duplicated, gapped, non-finite and out-of-window records', () => {
  const end=Date.now(), rows=hours(end), start=end-168*HOUR;
  validateFundingWindow(rows,start,end);
  for(const bad of [[], rows.slice(1), [...rows.slice(1),rows[1]],
    rows.map((r,i)=>i===80?{...r,time:r.time+2*HOUR}:r),
    rows.map((r,i)=>i===80?{...r,fundingRate:'NaN'}:r),
    rows.map((r,i)=>i===0?{...r,time:start-1}:r)]) {
    assert.throws(()=>validateFundingWindow(bad,start,end));
  }
});

test('funding history errors and empty history never fall back to a negative current hour', async () => {
  for(const outcome of ['timeout','empty','partial','valid']) {
    const rates=await getFundingRatesWithHistory({infoRequest:async ()=>{
      if(outcome==='timeout')throw Error('history timeout');
      return outcome==='empty'?[]:outcome==='partial'?hours().slice(1):hours();
    }},['BTC'],[{universe:[{name:'BTC'}]},[{funding:'-0.001'}]]);
    const signal=getCurrentPositionFundingSignal({symbol:'BTC'},{rankedOpportunities:[],marketData:{fundingRates:rates}});
    assert.equal(signal.available,outcome==='valid');
    if(signal.available) assert.ok(signal.fundingRate>0);
  }
});

test('a scan just after the hour, before its funding row is published, still sees 168 complete hours', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 500000 * HOUR + 5000 });
  const published = Array.from({ length: 400 }, (_, i) => ({ time: (500000 - 1 - i) * HOUR + 30, fundingRate: '0.00001' }));
  const connector = { infoRequest: async ({ startTime, endTime }) => published.filter(r => r.time >= startTime && r.time <= endTime) };
  const [btc] = await getFundingRatesWithHistory(connector, ['BTC'], [{ universe: [{ name: 'BTC' }] }, [{ funding: '0.00001' }]]);
  assert.equal(btc.history?.count, 168, btc.historyError);
});

test('spot buy: old override cannot bypass freshness; stale or crossed REST books reject orders',async()=>{
  const c=new HyperliquidConnector({wallet:'audit-fake',privateKey:null,fetch:async()=>{throw Error('Network disabled');}});
  c.signer={};
  c.metaCache={universe:[{name:'BTC',szDecimals:4}]};
  c.spotMetaCache={tokens:[{index:1,name:'UBTC',szDecimals:4}],universe:[{index:0,name:'@0',tokens:[1,0]}]};
  c.sent=[];c.createOrderRest=async action=>{c.sent.push(action);return {status:'ok'};};
  await assert.rejects(c.createMarketOrder('UBTC','buy',1,{isSpot:true,overrideMidPrice:100}),/unsupported/);
  for(const [bid,ask,time] of [[99,101,Date.now()-20000],[101,99,Date.now()],[0,1,Date.now()]]){
    c.orderbooks.clear();
    c.requestL2BookRest=async()=>({levels:[[{px:String(bid),sz:'10'}],[{px:String(ask),sz:'10'}]],time});
    await assert.rejects(c.createMarketOrder('UBTC','buy',1,{isSpot:true}),/fresh valid/);
  }
  assert.equal(c.sent.length,0);
  c.requestL2BookRest=async()=>({levels:[[{px:'99.99',sz:'10'}],[{px:'100.01',sz:'10'}]],time:Date.now()});
  await c.createMarketOrder('UBTC','buy',1,{isSpot:true});
  assert.equal(c.sent.length,1);
});
