/** Uniswap V3 price helpers shared by the seed script, the keeper and the fork rehearsal. */
const { ethers } = require("hardhat");

const E18 = 10n ** 18n;
const POOL_ABI = [
  "function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16 observationIndex, uint16 observationCardinality, uint16 observationCardinalityNext, uint8 feeProtocol, bool unlocked)",
  "function liquidity() view returns (uint128)",
  "function increaseObservationCardinalityNext(uint16 next)",
];

function bigSqrt(n) {
  if (n < 2n) return n;
  let x = BigInt(Math.floor(Math.sqrt(Number(n))));
  for (;;) {
    const y = (x + n / x) >> 1n;
    if (y >= x) return x;
    x = y;
  }
}

const isJrokToken0 = (jrok, weth) => jrok.toLowerCase() < weth.toLowerCase();

/** sqrtPriceX96 for a pool that holds `jrokAmt` against `wethAmt`. */
function sqrtPriceFor(jrok, weth, jrokAmt, wethAmt) {
  const [a0, a1] = isJrokToken0(jrok, weth) ? [jrokAmt, wethAmt] : [wethAmt, jrokAmt];
  return bigSqrt((a1 << 192n) / a0);
}

/** Spot price both ways, 1e18-scaled: { jrokPerWeth, wethPerJrok }. */
async function spot(furnace) {
  const pool = await ethers.getContractAt(POOL_ABI, await furnace.pool());
  const { sqrtPriceX96: s } = await pool.slot0();
  const p = (s * s * E18) >> 192n; // token1 per token0
  const wethPerJrok = isJrokToken0(await furnace.jrok(), await furnace.weth()) ? p : (E18 * E18) / p;
  return { jrokPerWeth: (E18 * E18) / wethPerJrok, wethPerJrok };
}

/**
 * Keeper floors `pct`% under spot in both directions: [minJrokPerWeth, minWethPerJrok].
 * The Furnace refuses to run if spot has moved past either before the transaction lands.
 */
async function floors(furnace, pct) {
  const { jrokPerWeth, wethPerJrok } = await spot(furnace);
  const cut = (v) => (v * BigInt(100 - pct)) / 100n;
  return [cut(jrokPerWeth), cut(wethPerJrok)];
}

module.exports = { E18, POOL_ABI, bigSqrt, isJrokToken0, sqrtPriceFor, spot, floors };
