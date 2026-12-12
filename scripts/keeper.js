/**
 * Furnace keeper. Runs on a key that holds STOKER_ROLE and nothing else (scripts/set-keeper.js).
 *   KEEPER_PRIVATE_KEY=0x... npx hardhat run scripts/keeper.js --network robinhood
 * Every pass (POLL_SECONDS, default 60):
 *   - settles overdrive rolls. A roll nobody settles within about 51 minutes is an automatic loss.
 *   - defends, if both spot and the 30-minute average are under half of the seed price.
 *   - stokes, once per STOKE_EVERY_HOURS (default 24), unless the 30-minute average sits more than
 *     FLOOR_PCT under the median of the averages it has seen over the last 6 hours. A stoke stamps
 *     the emissions governor until the next one, so a price held down for half an hour must not set it.
 * FLOOR_PCT (default 5) is how far under spot the price floors sit. Widen it when the Furnace
 * holds a large inventory, because its own swaps move the price. A pass that would fail is
 * skipped without spending gas and tried again on the next one.
 */
const { ethers } = require("hardhat");
const { loadDeployment, attach, cli } = require("./lib/stack");
const { adminRolesHeld } = require("./lib/checks");
const { floors } = require("./lib/price");

const LOOKBACK_BLOCKS = 28_000; // 51 minutes at about 9 blocks a second
const LOG_CHUNK = 10_000; // the RPC refuses very wide log ranges
const BPS = 10_000n;
const STEADY_WINDOW_MS = 6 * 3600 * 1000;
const why = (e) => e.revert?.name || e.shortMessage || e.message;

/** True unless `average` is more than `pct`% under the median of `history` (bps samples). */
function priceIsSteady(history, average, pct) {
  if (history.length === 0) return true;
  const sorted = [...history].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return average * 100n >= sorted[sorted.length >> 1] * BigInt(100 - pct);
}

/** True when spot is within `pct`% of the 30-minute average, so nobody is pushing the price right now. */
async function priceIsCalm(furnace, pct) {
  const [spot, average] = await Promise.all([furnace.priceBps(), furnace.twapPriceBps()]);
  const gap = spot > average ? spot - average : average - spot;
  return gap * 100n <= average * BigInt(pct);
}

/** @returns {Promise<boolean>} whether a stoke was sent */
async function stokeOnce(info, signer, pct, log = console.log) {
  const furnace = (await attach(info)).furnace.connect(signer);
  if (!(await priceIsCalm(furnace, pct))) {
    log(`Stoke skipped: spot is more than ${pct}% away from the 30-minute average.`);
    return false;
  }
  const bounds = await floors(furnace, pct);
  try {
    await furnace.stoke.staticCall(...bounds);
  } catch (e) {
    log(`Stoke skipped: ${why(e)}`);
    return false;
  }
  await (await furnace.stoke(...bounds)).wait();
  log(`Stoked. Total burned: ${ethers.formatEther(await furnace.totalBurned())} JROK.`);
  return true;
}

/** @returns {Promise<boolean>} whether a defend was sent */
async function defendOnce(info, signer, pct, log = console.log) {
  const furnace = (await attach(info)).furnace.connect(signer);
  const trigger = await furnace.DEFEND_TRIGGER_BPS();
  // The contract checks spot only. Requiring the average too stops a one-block dip from spending the reserve.
  if ((await furnace.priceBps()) >= trigger || (await furnace.twapPriceBps()) >= trigger) return false;
  const [minJrokPerWeth] = await floors(furnace, pct);
  try {
    await furnace.defend.staticCall(minJrokPerWeth);
  } catch (e) {
    if (why(e) !== "DefendCooldown") log(`Defend skipped: ${why(e)}`);
    return false;
  }
  await (await furnace.defend(minJrokPerWeth)).wait();
  log(`Defended. Reserve left: ${ethers.formatEther(await furnace.reserveWeth())} WETH.`);
  return true;
}

/**
 * Settle every overdrive roll requested in [fromBlock, toBlock] plus any still in `pending`.
 * @param {Set<bigint>} pending token ids carried between passes (a roll is not ready for ~24 seconds)
 * @returns {Promise<number>} how many were settled
 */
async function settleOverdrives(info, signer, pending, fromBlock, toBlock, log = console.log) {
  const staking = (await attach(info)).staking.connect(signer);
  for (let from = fromBlock; from <= toBlock; from += LOG_CHUNK) {
    const logs = await staking.queryFilter(staking.filters.OverdriveRequested(), from, Math.min(from + LOG_CHUNK - 1, toBlock));
    logs.forEach((l) => pending.add(l.args.tokenId));
  }
  let settled = 0;
  for (const tokenId of [...pending]) {
    if ((await staking.overdriveRequestBlock(tokenId)) === 0n) {
      pending.delete(tokenId); // already settled by a claim or by someone else
      continue;
    }
    try {
      await staking.settleOverdriveUpgrade.staticCall(tokenId);
    } catch (e) {
      if (why(e) !== "OverdriveNotReady") log(`Overdrive ${tokenId} not settled: ${why(e)}`);
      continue; // stays pending for the next pass
    }
    await (await staking.settleOverdriveUpgrade(tokenId)).wait();
    pending.delete(tokenId);
    settled++;
    log(`Settled overdrive roll for Junkie ${tokenId}.`);
  }
  return settled;
}

/** The keeper key must be able to stoke and nothing more. */
async function assertKeeperKey(info, address) {
  const furnace = (await attach(info)).furnace;
  if (!(await furnace.hasRole(await furnace.STOKER_ROLE(), address))) {
    throw new Error(`${address} does not hold STOKER_ROLE. Run scripts/set-keeper.js with the admin key first.`);
  }
  const held = await adminRolesHeld(info, address);
  if (held.length) throw new Error(`${address} holds ${held.join(", ")}. The keeper must run on a STOKER-only key.`);
}

async function main() {
  if (!process.env.KEEPER_PRIVATE_KEY) throw new Error("KEEPER_PRIVATE_KEY is required (the STOKER-only key, not the deployer key).");
  const signer = new ethers.Wallet(process.env.KEEPER_PRIVATE_KEY, ethers.provider);
  const info = await loadDeployment();
  await assertKeeperKey(info, signer.address);

  const pct = Number(process.env.FLOOR_PCT || 5);
  const pollMs = Number(process.env.POLL_SECONDS || 60) * 1000;
  const stokeEveryMs = Number(process.env.STOKE_EVERY_HOURS || 24) * 3600 * 1000;
  const furnace = (await attach(info)).furnace;
  const pending = new Set();
  const samples = [];
  let nextBlock = Math.max((await ethers.provider.getBlockNumber()) - LOOKBACK_BLOCKS, info.endBlock);
  let nextStokeAt = 0;
  console.log(`Keeper ${signer.address} running. Floors ${pct}% under spot, stoke every ${stokeEveryMs / 3600000}h.`);

  for (;;) {
    try {
      const head = await ethers.provider.getBlockNumber();
      await settleOverdrives(info, signer, pending, nextBlock, head);
      nextBlock = head + 1;
      if ((await furnace.lpTokenId()) !== 0n) {
        const now = Date.now();
        const average = await furnace.twapPriceBps();
        samples.push({ at: now, bps: average });
        while (samples[0].at < now - STEADY_WINDOW_MS) samples.shift();

        await defendOnce(info, signer, pct);
        if (now >= nextStokeAt) {
          // A skipped stoke (nothing to do, or the price is being pushed) is tried again in 10 minutes.
          let stoked = false;
          if (priceIsSteady(samples.map((s) => s.bps), average, pct)) stoked = await stokeOnce(info, signer, pct);
          else console.log(`Stoke skipped: the 30-minute average is more than ${pct}% under the 6-hour median.`);
          nextStokeAt = now + (stoked ? stokeEveryMs : 600_000);
        }
      }
    } catch (e) {
      console.error(`Pass failed, retrying next pass: ${why(e)}`);
    }
    await new Promise((r) => setTimeout(r, pollMs));
  }
}

if (require.main === module) cli(main);

module.exports = { stokeOnce, defendOnce, settleOverdrives, assertKeeperKey, priceIsCalm, priceIsSteady };
