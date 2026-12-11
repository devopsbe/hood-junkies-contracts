/**
 * Gate 2. Open the JROK/WETH pool from SEED_JROK and SEED_ETH, then grow the oracle.
 *   CONFIRM_GATE2=launch SEED_JROK=2724000 SEED_ETH=0.077 npx hardhat run scripts/seed-furnace.js --network robinhood
 * Neither amount has a default. This script does not earmark and does not stoke.
 * Safe to rerun: a seeded Furnace skips straight to the oracle, which resumes where it stopped.
 */
const { ethers } = require("hardhat");
const { loadDeployment, attach, cli, LP_PREMINT, FEE_TIER } = require("./lib/stack");
const { POOL_ABI, sqrtPriceFor, isJrokToken0 } = require("./lib/price");

// 30 minutes at about 9 blocks a second is 16,200 observations if every block trades. Margin on top.
const ORACLE_SLOTS = 18_000;
const SLOT_GAS = 30_000n; // one new oracle slot is a cold storage write, plus margin so the run cannot stop halfway

const balanceWithWeth = async (weth, a) =>
  (await ethers.provider.getBalance(a)) +
  (await (await ethers.getContractAt(["function balanceOf(address) view returns (uint256)"], weth)).balanceOf(a));

/** Base fee on this chain moves. Bid above the latest block so a spike does not stall the run. */
async function feeOverrides() {
  const block = await ethers.provider.getBlock("latest");
  const base = block.baseFeePerGas ?? 0n;
  const tip = 2_000_000n;
  return { maxFeePerGas: base * 2n + tip, maxPriorityFeePerGas: tip };
}

/** Grow the pool's observation buffer to `slots` in batches. Anyone can call this; it resumes. */
async function growOracle(poolAddress, signer, { slots = ORACLE_SLOTS, batch = 500, log = console.log } = {}) {
  const pool = await ethers.getContractAt(POOL_ABI, poolAddress, signer);
  let next = Number((await pool.slot0()).observationCardinalityNext);
  while (next < slots) {
    next = Math.min(next + batch, slots);
    await (await pool.increaseObservationCardinalityNext(next, await feeOverrides())).wait();
    log(`Oracle slots: ${next} of ${slots}`);
  }
}

/**
 * Seed at exactly LP_PREMINT JROK against `seedWeth`, then grow the oracle.
 * If someone opened the pool first at another price and it is empty, move it back for free.
 * @returns {Promise<string>} the pool address
 */
async function seedFurnace(info, seedWeth, signer, { slots = ORACLE_SLOTS, holdBack = 0n, jrokAmount = LP_PREMINT, skipOracle = false, log = console.log } = {}) {
  const k = await attach(info);
  const furnace = k.furnace.connect(signer);
  const { JROKToken: jrok, Furnace: furnaceAddr } = info.contracts;
  const weth = info.external.weth;

  // Pay for the whole run or do not start: a seeded pool with a short oracle is the weak state.
  const seeded = (await furnace.lpTokenId()) !== 0n;
  const grown = seeded
    ? Number((await (await ethers.getContractAt(POOL_ABI, await furnace.pool())).slot0()).observationCardinalityNext)
    : 0;
  const price = (await ethers.provider.getFeeData()).gasPrice ?? 0n;
  const need = BigInt(Math.max(slots - grown, 0)) * SLOT_GAS * price;
  const have = await ethers.provider.getBalance(signer.address);
  if (!skipOracle && have < need) {
    throw new Error(`Growing the oracle to ${slots} slots costs about ${ethers.formatEther(need)} ETH; ${signer.address} holds ${ethers.formatEther(have)}. Nothing was sent.`);
  }

  if (!seeded) {
    if (!(await k.registry.rarityFrozen())) throw new Error("Rarity is not frozen (Gate 2). The pool was not seeded.");
    if ((await k.jrok.balanceOf(furnaceAddr)) < jrokAmount) {
      throw new Error(`The Furnace does not hold ${ethers.formatEther(jrokAmount)} JROK.`);
    }
    if ((await balanceWithWeth(weth, furnaceAddr)) < seedWeth + holdBack) {
      throw new Error(
        `The Furnace needs ${ethers.formatEther(seedWeth)} ETH to seed` +
          (holdBack > 0n ? ` plus ${ethers.formatEther(holdBack)} ETH held back for earmark` : "") +
          ". The pool was not seeded."
      );
    }
    if ((await k.staking.stakingStartTime()) === 0n) log("Note: staking is not started yet. Start it the same day.");

    const target = sqrtPriceFor(jrok, weth, jrokAmount, seedWeth);
    const npm = await ethers.getContractAt(["function factory() view returns (address)"], info.external.positionManager);
    const factory = await ethers.getContractAt(["function getPool(address,address,uint24) view returns (address)"], await npm.factory());
    const existing = await factory.getPool(jrok, weth, FEE_TIER);
    if (existing !== ethers.ZeroAddress) {
      const pool = await ethers.getContractAt(POOL_ABI, existing);
      const { sqrtPriceX96 } = await pool.slot0();
      if (sqrtPriceX96 !== 0n && sqrtPriceX96 !== target) {
        if ((await pool.liquidity()) !== 0n) {
          throw new Error(`Pool ${existing} already holds liquidity at another price. Stop and decide by hand; the pool was not seeded.`);
        }
        log(`Pool ${existing} was opened by someone else at another price. Moving it to the launch price...`);
        const recentre = await (await ethers.getContractFactory("PoolRecentre", signer)).deploy();
        await recentre.waitForDeployment();
        await (await recentre.recentre(existing, target)).wait();
      }
    }
    const [a0, a1] = isJrokToken0(jrok, weth) ? [jrokAmount, seedWeth] : [seedWeth, jrokAmount];
    await (await furnace.seed(target, jrokAmount, seedWeth, (a0 * 99n) / 100n, (a1 * 99n) / 100n, await feeOverrides())).wait();
    log(`Seeded: ${ethers.formatEther(jrokAmount)} JROK against ${ethers.formatEther(seedWeth)} ETH. LP position ${await furnace.lpTokenId()}.`);
  } else {
    log("The Furnace is already seeded. Continuing with the oracle.");
  }

  const pool = await furnace.pool();
  if (!skipOracle) await growOracle(pool, signer, { slots, log });
  return pool;
}

/** One-shot: `reserve` WETH to the recovery reserve, `toTreasury` out to the treasury as ETH. */
async function earmark(info, reserve, toTreasury, signer) {
  const furnace = (await attach(info)).furnace.connect(signer);
  if ((await furnace.lpTokenId()) === 0n) throw new Error("Seed the pool before earmark.");
  if (await furnace.earmarked()) throw new Error("earmark has already run. It runs once.");
  const held = await balanceWithWeth(info.external.weth, info.contracts.Furnace);
  if (held < reserve + toTreasury) {
    throw new Error(`The Furnace holds ${ethers.formatEther(held)} ETH, less than ${ethers.formatEther(reserve + toTreasury)}. Nothing was earmarked.`);
  }
  await (await furnace.earmark(reserve, toTreasury)).wait();
}

async function main() {
  if (process.env.CONFIRM_GATE2 !== "launch") {
    throw new Error("Refusing to seed. Gate 2 runs on trap launch day. Set CONFIRM_GATE2=launch.");
  }
  if (!process.env.SEED_ETH) throw new Error("SEED_ETH is required. There is no default.");
  if (!process.env.SEED_JROK) throw new Error("SEED_JROK is required. There is no default.");
  const [signer] = await ethers.getSigners();
  const info = await loadDeployment();
  const pool = await seedFurnace(info, ethers.parseEther(process.env.SEED_ETH), signer, {
    jrokAmount: ethers.parseEther(process.env.SEED_JROK),
  });
  console.log(`Pool ${pool} is seeded and its oracle is grown.`);
}

if (require.main === module) cli(main);

module.exports = { seedFurnace, growOracle, feeOverrides, earmark, ORACLE_SLOTS, SLOT_GAS };
