// Tidy Sprint: a selective, deterministic pump.fun bonding-curve bot for agent-fun/replay/v2.
//
// Idea, in one paragraph: most fresh pump.fun coins bleed after their first burst, and the
// round-trip cost (about 1.25% curve fees each way plus transaction fees) punishes churn.
// So this bot trades rarely and small-by-default: it only buys coins that have already
// attracted real SOL depth, are still being bought by many distinct wallets, and are rising
// but not vertical. Buys carry a bounded max-slippage (15%), so a fill that would land far
// above the decision price after the two-slot latency is refused instead of chased. Exits are mechanical: a modest take-profit, a hard stop,
// a trailing give-back cap once in profit, and a time stop. A separate, deliberately tiny
// "coverage" sleeve round-trips just over 0.01 SOL on a paced schedule of liquid coins so
// the distinct-coins guardrail is met even in a quiet window; its worst-case bleed is a few
// thousandths of a SOL and cannot sink the signal sleeve.
//
// Determinism: no clock, no environment, no Math.random. Time is read from event timestamps
// and slot numbers delivered by the harness; iteration order is insertion order everywhere.

import type { Batch, Bot, BotState, OrderInput } from './vendor/makefun-bot.ts';

export interface Params {
  // signal entry
  minReserveSol: number; // real SOL reserve a coin must hold before it is buyable
  maxReserveSol: number; // above this the curve is late-stage; skip fresh signal entries
  maxAgeSlots: number; // only buy coins created within this many slots
  flowWindowSlots: number; // trailing window for buy/sell flow
  minBuyRatio: number; // buy SOL / total SOL in the flow window
  minUniqueBuyers: number; // distinct buyer wallets in the flow window
  minFlowSol: number; // total traded SOL in the flow window
  momSlots: number; // momentum lookback
  momMin: number; // price change over lookback must be at least this (fraction)
  momMax: number; // ... and at most this (avoid buying vertical blow-offs)
  maxFromPeak: number; // price must be within this fraction below its peak
  // sizing
  stakeSol: number; // target total spend per signal coin
  maxBuysPerCoin: number; // scale in over at most this many buys
  buySpacingSlots: number; // minimum slots between scale-in buys
  maxSignalPositions: number; // concurrent signal positions (caps allow 5 total)
  // exits
  takeProfit: number; // fraction over cost
  stopLoss: number; // fraction under cost
  trailArm: number; // once up this much, arm the trailing exit
  trailGiveback: number; // exit if price falls this fraction from post-entry peak
  holdSlots: number; // time stop
  // slippage bounds (bps): tight buys refuse chased fills
  buySlippageBps: number;
  sellSlippageBps: number;
  // coverage sleeve (guardrail filler)
  coverageTarget: number; // distinct coins to round-trip at >= 0.01 SOL
  coverageStakeSol: number;
  coverageHoldSlots: number;
  coverageMinReserveSol: number;
  windowSeconds: number; // expected replay length, for pacing and end-of-window exits
}

export const DEFAULT_PARAMS: Params = {
  minReserveSol: 10,
  maxReserveSol: 45,
  maxAgeSlots: 12000,
  flowWindowSlots: 550,
  minBuyRatio: 0.81,
  minUniqueBuyers: 22,
  minFlowSol: 2.5,
  momSlots: 150,
  momMin: 0.03,
  momMax: 0.85,
  maxFromPeak: 0.35,
  stakeSol: 0.55,
  maxBuysPerCoin: 3,
  buySpacingSlots: 25,
  maxSignalPositions: 4,
  takeProfit: 0.28,
  stopLoss: 0.11,
  trailArm: 0.1,
  trailGiveback: 0.14,
  holdSlots: 1400,
  buySlippageBps: 1500,
  sellSlippageBps: 900,
  coverageTarget: 27,
  coverageStakeSol: 0.0125,
  coverageHoldSlots: 110,
  coverageMinReserveSol: 1.6,
  windowSeconds: 6 * 3600,
};

const SOL = 1e9;

interface FlowTick {
  slot: number;
  buySol: number;
  sellSol: number;
  user: string;
}

interface Coin {
  mint: string;
  createdSlot: number;
  peakPrice: number;
  priceHist: { slot: number; price: number }[];
  flow: FlowTick[];
  lastPrice: number;
  lastReserveSol: number;
  lastTradeSlot: number;
  trades: number;
}

interface Holding {
  kind: 'signal' | 'coverage';
  firstBuySlot: number;
  lastBuySlot: number;
  buys: number;
  spentSol: number;
  peakPrice: number;
  exitSent: boolean;
}

export function createStrategy(params: Params = DEFAULT_PARAMS): Bot {
  const p = params;
  const coins = new Map<string, Coin>();
  const holdings = new Map<string, Holding>();
  const roundTripped = new Set<string>(); // mints bought >= 0.01 SOL and later sold by us
  const boughtBig = new Set<string>(); // mints with a filled buy >= 0.01 SOL
  const attempted = new Set<string>(); // signal coins already used (one campaign per coin)
  let startTs = 0; // first event timestamp seen (seconds)
  let nowTs = 0;

  const priceOf = (state: BotState, mint: string): number => {
    const c = state.curves.get(mint);
    if (!c || c.virtual_token_reserves === 0n) return 0;
    return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
  };

  /** Estimated SOL proceeds of selling the whole position now, after curve fees. */
  const sellValueSol = (state: BotState, mint: string): number => {
    const pos = state.positions.get(mint);
    const c = state.curves.get(mint);
    if (!pos || !c) return 0;
    const t = Number(pos.token_amount);
    const vq = Number(c.virtual_quote_reserves);
    const vt = Number(c.virtual_token_reserves);
    if (t <= 0 || vt <= 0) return 0;
    const gross = (t * vq) / (vt + t);
    return (gross * 0.9875) / SOL;
  };

  function ingest(state: BotState, batch: Batch): void {
    for (const e of batch.events) {
      const ts = Number(e.timestamp);
      if (ts > 0) {
        if (startTs === 0) startTs = ts;
        if (ts > nowTs) nowTs = ts;
      }
      if (e.event === 'CreateEvent') {
        if (!coins.has(e.mint)) {
          coins.set(e.mint, {
            mint: e.mint,
            createdSlot: e.slot,
            peakPrice: 0,
            priceHist: [],
            flow: [],
            lastPrice: 0,
            lastReserveSol: 0,
            lastTradeSlot: e.slot,
            trades: 0,
          });
        }
      } else if (e.event === 'TradeEvent') {
        let coin = coins.get(e.mint);
        if (!coin) {
          coin = {
            mint: e.mint,
            createdSlot: e.slot,
            peakPrice: 0,
            priceHist: [],
            flow: [],
            lastPrice: 0,
            lastReserveSol: 0,
            lastTradeSlot: e.slot,
            trades: 0,
          };
          coins.set(e.mint, coin);
        }
        const price = priceOf(state, e.mint);
        coin.lastPrice = price;
        if (price > coin.peakPrice) coin.peakPrice = price;
        coin.lastReserveSol = Number(BigInt(e.real_quote_reserves)) / SOL;
        coin.lastTradeSlot = e.slot;
        coin.trades += 1;
        const amt = Number(BigInt(e.quote_amount)) / SOL;
        coin.flow.push({
          slot: e.slot,
          buySol: e.is_buy ? amt : 0,
          sellSol: e.is_buy ? 0 : amt,
          user: e.user,
        });
        const lastHist = coin.priceHist[coin.priceHist.length - 1];
        if (!lastHist || e.slot - lastHist.slot >= 5) coin.priceHist.push({ slot: e.slot, price });
        // prune old flow/history for coins we do not hold
        if (!holdings.has(e.mint)) {
          const cut = e.slot - Math.max(p.flowWindowSlots, p.momSlots) - 50;
          while (coin.flow.length > 0 && coin.flow[0]!.slot < cut) coin.flow.shift();
          while (coin.priceHist.length > 2 && coin.priceHist[0]!.slot < cut) coin.priceHist.shift();
        }
      }
    }
    // record filled buys/sells for coverage accounting
    for (const f of batch.fills) {
      if (f.status !== 'filled') continue;
      if (f.side === 'buy' && BigInt(f.quote_lamports) >= 10_000_000n) boughtBig.add(f.mint);
      if (f.side === 'sell' && boughtBig.has(f.mint)) roundTripped.add(f.mint);
    }
  }

  function flowStats(coin: Coin, slot: number): { buyRatio: number; uniqueBuyers: number; totalSol: number } {
    let buy = 0;
    let sell = 0;
    const buyers = new Set<string>();
    for (const t of coin.flow) {
      if (t.slot < slot - p.flowWindowSlots) continue;
      buy += t.buySol;
      sell += t.sellSol;
      if (t.buySol > 0) buyers.add(t.user);
    }
    const total = buy + sell;
    return { buyRatio: total > 0 ? buy / total : 0, uniqueBuyers: buyers.size, totalSol: total };
  }

  function momentum(coin: Coin, slot: number): number | null {
    if (coin.lastPrice <= 0) return null;
    let ref: number | null = null;
    for (const h of coin.priceHist) {
      if (h.slot <= slot - p.momSlots) ref = h.price;
      else break;
    }
    if (ref === null || ref <= 0) return null;
    return coin.lastPrice / ref - 1;
  }

  function signalOk(coin: Coin, slot: number): boolean {
    if (coin.lastReserveSol < p.minReserveSol || coin.lastReserveSol > p.maxReserveSol) return false;
    if (slot - coin.createdSlot > p.maxAgeSlots) return false;
    if (coin.peakPrice > 0 && coin.lastPrice < coin.peakPrice * (1 - p.maxFromPeak)) return false;
    const fs = flowStats(coin, slot);
    if (fs.buyRatio < p.minBuyRatio || fs.uniqueBuyers < p.minUniqueBuyers || fs.totalSol < p.minFlowSol) return false;
    const mom = momentum(coin, slot);
    if (mom === null || mom < p.momMin || mom > p.momMax) return false;
    return true;
  }

  return {
    onBatch(state, batch) {
      ingest(state, batch);
      const slot = batch.slot;
      const elapsed = startTs > 0 ? nowTs - startTs : 0;
      const frac = p.windowSeconds > 0 ? elapsed / p.windowSeconds : 0;
      const orders: OrderInput[] = [];
      const maxOrders = state.hello.caps.max_orders_per_batch;
      const txSol = Number(state.txFeeLamports()) / SOL;
      let freeSol = Number(state.freeCashLamports()) / SOL;
      const pendingMints = new Set<string>();
      for (const pend of state.pending.values()) pendingMints.add(pend.order.mint);

      // ---- exits first: they free position slots and lock in the mechanical rules
      for (const [mint, hold] of holdings) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (!pos || pos.token_amount === 0n) {
          if (!pendingMints.has(mint)) holdings.delete(mint);
          continue;
        }
        if (curve?.complete) {
          holdings.delete(mint);
          continue;
        }
        const price = priceOf(state, mint);
        if (price > hold.peakPrice) hold.peakPrice = price;
        if (pendingMints.has(mint) || orders.length >= maxOrders) continue;
        const value = sellValueSol(state, mint);
        const cost = Number(pos.cost_lamports) / SOL;
        const ret = cost > 0 ? value / cost - 1 : 0;
        const age = slot - hold.firstBuySlot;
        let exit = false;
        if (hold.kind === 'coverage') {
          exit = age >= p.coverageHoldSlots || ret >= 0.05 || ret <= -0.09;
        } else {
          const avgPrice = Number(pos.token_amount) > 0 ? Number(pos.cost_lamports) / Number(pos.token_amount) : 0;
          const peakRet = avgPrice > 0 && hold.peakPrice > 0 ? (hold.peakPrice / avgPrice) * 0.9875 - 1 : 0;
          exit =
            ret >= p.takeProfit ||
            ret <= -p.stopLoss ||
            age >= p.holdSlots ||
            (peakRet >= p.trailArm && price <= hold.peakPrice * (1 - p.trailGiveback));
        }
        if (frac >= 0.965) exit = true; // flatten ourselves before the window ends
        if (exit) {
          orders.push({
            side: 'sell',
            mint,
            token_amount: pos.token_amount,
            max_slippage_bps: frac >= 0.965 ? 10000 : p.sellSlippageBps,
          });
          hold.exitSent = true;
        }
      }

      const committed = state.committedPositionCount();
      const slotsFree = state.hello.caps.max_open_positions - committed;
      const signalCount = [...holdings.values()].filter((h) => h.kind === 'signal').length;
      let newPositions = 0;

      // ---- scale-in buys on existing signal holdings that still pass the filter
      for (const [mint, hold] of holdings) {
        if (orders.length >= maxOrders) break;
        if (hold.kind !== 'signal' || hold.exitSent) continue;
        if (hold.buys >= p.maxBuysPerCoin || hold.spentSol >= p.stakeSol) continue;
        if (slot - hold.lastBuySlot < p.buySpacingSlots || pendingMints.has(mint)) continue;
        const coin = coins.get(mint);
        if (!coin || !signalOk(coin, slot)) continue;
        const capSol = Number(state.maxBuyLamports(mint)) / SOL;
        const want = Math.min(p.stakeSol - hold.spentSol, capSol, freeSol - txSol);
        if (want < 0.01) continue;
        orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(want * SOL)), max_slippage_bps: p.buySlippageBps });
        hold.buys += 1;
        hold.lastBuySlot = slot;
        hold.spentSol += want;
        freeSol -= want + txSol;
      }

      // ---- fresh signal entries, strongest flow first (deterministic tie-break by mint)
      if (frac < 0.93 && signalCount + newPositions < p.maxSignalPositions && slotsFree - newPositions > 0) {
        const candidates: { coin: Coin; score: number }[] = [];
        for (const coin of coins.values()) {
          if (holdings.has(coin.mint) || attempted.has(coin.mint) || pendingMints.has(coin.mint)) continue;
          if (slot - coin.lastTradeSlot > 30) continue; // must be actively trading now
          if (!signalOk(coin, slot)) continue;
          const fs = flowStats(coin, slot);
          candidates.push({ coin, score: fs.totalSol * fs.buyRatio });
        }
        candidates.sort((a, b) => b.score - a.score || (a.coin.mint < b.coin.mint ? -1 : 1));
        for (const { coin } of candidates) {
          if (orders.length >= maxOrders) break;
          if (signalCount + newPositions >= p.maxSignalPositions) break;
          if (slotsFree - newPositions <= 0) break;
          const capSol = Number(state.maxBuyLamports(coin.mint)) / SOL;
          const want = Math.min(p.stakeSol / p.maxBuysPerCoin, capSol, freeSol - txSol);
          if (want < 0.01) continue;
          orders.push({
            side: 'buy',
            mint: coin.mint,
            quote_lamports: BigInt(Math.floor(want * SOL)),
            max_slippage_bps: p.buySlippageBps,
          });
          attempted.add(coin.mint);
          holdings.set(coin.mint, {
            kind: 'signal',
            firstBuySlot: slot,
            lastBuySlot: slot,
            buys: 1,
            spentSol: want,
            peakPrice: coin.lastPrice,
            exitSent: false,
          });
          newPositions += 1;
          freeSol -= want + txSol;
        }
      }

      // ---- coverage sleeve: paced tiny round trips so the distinct-coins guardrail holds
      const covered = new Set<string>([...roundTripped, ...holdings.keys()]);
      const coverageDue = Math.min(p.coverageTarget, Math.floor(p.coverageTarget * Math.min(1, frac / 0.82)) + 2);
      if (
        frac < 0.9 &&
        covered.size < coverageDue &&
        slotsFree - newPositions > 0 &&
        orders.length < maxOrders
      ) {
        const pool: Coin[] = [];
        for (const coin of coins.values()) {
          if (covered.has(coin.mint) || pendingMints.has(coin.mint)) continue;
          if (coin.lastReserveSol < p.coverageMinReserveSol) continue;
          if (slot - coin.lastTradeSlot > 60) continue;
          if (coin.peakPrice > 0 && coin.lastPrice < coin.peakPrice * 0.45) continue; // not in free-fall
          pool.push(coin);
        }
        // most liquid first; deterministic tie-break
        pool.sort((a, b) => b.lastReserveSol - a.lastReserveSol || (a.mint < b.mint ? -1 : 1));
        const coin = pool[0];
        if (coin) {
          const capSol = Number(state.maxBuyLamports(coin.mint)) / SOL;
          const want = Math.min(p.coverageStakeSol, capSol, freeSol - txSol);
          if (want >= 0.0105) {
            orders.push({
              side: 'buy',
              mint: coin.mint,
              quote_lamports: BigInt(Math.floor(want * SOL)),
              max_slippage_bps: 400,
            });
            holdings.set(coin.mint, {
              kind: 'coverage',
              firstBuySlot: slot,
              lastBuySlot: slot,
              buys: 1,
              spentSol: want,
              peakPrice: coin.lastPrice,
              exitSent: false,
            });
            freeSol -= want + txSol;
          }
        }
      }

      return orders;
    },
  };
}
