const { expect } = require("chai");
const { ethers, upgrades } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");

const DEAD = "0x000000000000000000000000000000000000dEaD";
const TREASURY = "0x3FAc87ba5B77e26b9B638d91cd96c0D1BbBb6402";
const Q96 = 2n ** 96n;
const E18 = 10n ** 18n;
// Keeper floors 1% inside spot, at the 1000 JROK per WETH seed and at the 4000 per WETH drawdown.
const FLOORS = [990n * E18, (E18 * 99n) / 100_000n];
const LOW_FLOORS = [3960n * E18, (E18 * 99n) / 400_000n];
const FLOORS_1024 = [1000n * E18, (E18 * 9n) / 10_000n];
const DUST = 10n ** 9n; // wei of rounding the seed and each add may leave behind

function bigSqrt(n) {
  if (n < 2n) return n;
  let x = BigInt(Math.floor(Math.sqrt(Number(n))));
  for (;;) {
    const y = (x + n / x) >> 1n;
    if (y >= x) return x;
    x = y;
  }
}

describe("Furnace", function () {
  let jrok, weth, router, npm, furnace;
  let owner, keeper, stranger;
  let jrokAddr, wethAddr, jrokIsToken0;

  // Spot: 1 WETH = 1000 JROK unless told otherwise. sqrtPriceX96 = sqrt(token1/token0) * 2^96.
  function sqrtPrice(jrokPerWeth = 1000n) {
    const ratioX192 = jrokIsToken0 ? (Q96 * Q96) / jrokPerWeth : Q96 * Q96 * jrokPerWeth;
    return bigSqrt(ratioX192);
  }

  beforeEach(async function () {
    [owner, keeper, stranger] = await ethers.getSigners();

    const MockERC20 = await ethers.getContractFactory("MockERC20");
    jrok = await MockERC20.deploy();
    const MockWETH = await ethers.getContractFactory("MockWETH");
    weth = await MockWETH.deploy();
    const MockSwapRouter = await ethers.getContractFactory("MockSwapRouter");
    router = await MockSwapRouter.deploy();
    const MockNPM = await ethers.getContractFactory("MockNonfungiblePositionManager");
    npm = await MockNPM.deploy();

    jrokAddr = await jrok.getAddress();
    wethAddr = await weth.getAddress();
    jrokIsToken0 = jrokAddr.toLowerCase() < wethAddr.toLowerCase();

    const Furnace = await ethers.getContractFactory("Furnace");
    furnace = await upgrades.deployProxy(Furnace, [jrokAddr, wethAddr, owner.address], { kind: "uups" });
    await furnace.grantRole(await furnace.STOKER_ROLE(), keeper.address);

    // Router liquidity + 1000 JROK per WETH both ways
    await jrok.mint(await router.getAddress(), ethers.parseEther("1000000000"));
    await weth.connect(stranger).deposit({ value: ethers.parseEther("100") });
    await weth.connect(stranger).transfer(await router.getAddress(), ethers.parseEther("100"));
    await router.setRate(wethAddr, jrokAddr, 1000n * E18);
    await router.setRate(jrokAddr, wethAddr, E18 / 1000n);
  });

  // Seeds 10 WETH against 10 × jrokPerWeth JROK. At 1000 the square-root price rounds and the seed
  // leaves a few hundred wei of WETH behind, as a real pool does. 1024 is an exact square: no dust.
  async function wireAndSeed(jrokPerWeth = 1000n) {
    const jrokIn = jrokPerWeth * 10n * E18;
    await furnace.setTreasury(TREASURY);
    await furnace.setDex(await router.getAddress(), await npm.getAddress(), 3000, -887220, 887220);
    await jrok.mint(await furnace.getAddress(), jrokIn);
    await owner.sendTransaction({ to: await furnace.getAddress(), value: ethers.parseEther("10") });
    await furnace.seed(sqrtPrice(jrokPerWeth), jrokIn, ethers.parseEther("10"), 1n, 1n);
  }

  it("reverts stoke until DEX is set and the pool is seeded", async function () {
    await expect(furnace.stoke(0, 0)).to.be.revertedWithCustomError(furnace, "DexNotSet");
    await furnace.setDex(await router.getAddress(), await npm.getAddress(), 3000, -887220, 887220);
    await expect(furnace.stoke(0, 0)).to.be.revertedWithCustomError(furnace, "NotSeeded");
  });

  it("seeds the pool from inventory (JROK premint + Studio ETH) and stores the LP", async function () {
    await wireAndSeed();
    const pool = await furnace.pool();
    expect(await furnace.lpTokenId()).to.equal(1n);
    expect(await jrok.balanceOf(pool)).to.be.closeTo(ethers.parseEther("10000"), ethers.parseEther("0.001"));
    expect(await weth.balanceOf(pool)).to.be.closeTo(ethers.parseEther("10"), DUST);
    expect(await ethers.provider.getBalance(await furnace.getAddress())).to.equal(0n);
    expect(await furnace.isPilotLight()).to.equal(true); // first 30 days after seed
    expect(await furnace.priceBps()).to.equal(10_000n);
    await expect(furnace.seed(sqrtPrice(), 1n, 1n, 1n, 1n)).to.be.revertedWithCustomError(furnace, "AlreadySeeded");
    await expect(furnace.setDex(await router.getAddress(), await npm.getAddress(), 3000, -887220, 887220))
      .to.be.revertedWithCustomError(furnace, "AlreadySeeded");
    await expect(furnace.setPilotLightUntil(0)).to.be.revertedWithCustomError(furnace, "AlreadySeeded");
    await expect(furnace.setSeedPriceX96(1)).to.be.revertedWithCustomError(furnace, "AlreadySeeded");
  });

  it("collects JROK from callers and ETH/WETH royalties", async function () {
    await jrok.mint(stranger.address, ethers.parseEther("50"));
    await jrok.connect(stranger).approve(await furnace.getAddress(), ethers.parseEther("50"));
    await expect(furnace.connect(stranger).collectJROKFee(ethers.parseEther("50")))
      .to.emit(furnace, "JROKCollected")
      .withArgs(stranger.address, ethers.parseEther("50"));
    await expect(owner.sendTransaction({ to: await furnace.getAddress(), value: 1n })).to.emit(
      furnace,
      "ETHReceived"
    );
  });

  it("pilot light: 20% burn / 80% deepen, zapping ETH + WETH + JROK inventory", async function () {
    await wireAndSeed();
    const pool = await furnace.pool();
    const f = await furnace.getAddress();

    await jrok.mint(f, ethers.parseEther("100")); // exit fees
    await owner.sendTransaction({ to: f, value: ethers.parseEther("1") }); // ETH royalty
    await weth.connect(stranger).deposit({ value: ethers.parseEther("1") });
    await weth.connect(stranger).transfer(f, ethers.parseEther("1")); // WETH royalty (offer)

    expect(await furnace.deepenBps()).to.equal(8000n);
    await furnace.connect(keeper).stoke(...FLOORS);

    // Burn: 20 JROK + 0.4 WETH→400 JROK = 420
    expect(await jrok.balanceOf(DEAD)).to.be.closeTo(ethers.parseEther("420"), DUST);
    // Deepen: 80 JROK + 1.6 WETH (=1600 JROK) → balance to 840 JROK / 0.84 WETH
    const jAdded = (await jrok.balanceOf(pool)) - ethers.parseEther("10000");
    const wAdded = (await weth.balanceOf(pool)) - ethers.parseEther("10");
    expect(jAdded).to.be.closeTo(ethers.parseEther("840"), ethers.parseEther("0.01"));
    expect(wAdded).to.be.closeTo(ethers.parseEther("0.84"), ethers.parseEther("0.00001"));
    expect(await ethers.provider.getBalance(f)).to.equal(0n);
    expect(await furnace.totalBurned()).to.be.closeTo(ethers.parseEther("420"), DUST);
  });

  it("mature: JROK splits with the 50% deepen rate after the pilot; collects LP fees first", async function () {
    await wireAndSeed();
    const pool = await furnace.pool();
    const f = await furnace.getAddress();

    await time.increase(30 * 24 * 3600);
    expect(await furnace.isPilotLight()).to.equal(false);
    expect(await furnace.deepenBps()).to.equal(5000n);

    // 100 JROK fee inventory + 100 JROK of LP swap fees waiting in the position
    await jrok.mint(f, ethers.parseEther("100"));
    await jrok.mint(await npm.getAddress(), ethers.parseEther("100"));
    await npm.setCollectable(jrokIsToken0 ? ethers.parseEther("100") : 0n, jrokIsToken0 ? 0n : ethers.parseEther("100"));

    await furnace.connect(keeper).stoke(...FLOORS);

    // 200 JROK: burn 100; deepen 100 → sell 50 for 0.05 WETH → LP 50 JROK + 0.05 WETH
    expect(await jrok.balanceOf(DEAD)).to.be.closeTo(ethers.parseEther("100"), DUST);
    const jAdded = (await jrok.balanceOf(pool)) - ethers.parseEther("10000");
    const wAdded = (await weth.balanceOf(pool)) - ethers.parseEther("10");
    expect(jAdded).to.be.closeTo(ethers.parseEther("50"), ethers.parseEther("0.01"));
    expect(wAdded).to.be.closeTo(ethers.parseEther("0.05"), ethers.parseEther("0.00001"));
  });

  it("enforces keeper floor prices and STOKER_ROLE", async function () {
    await wireAndSeed();
    await jrok.mint(await furnace.getAddress(), ethers.parseEther("100"));
    await expect(furnace.connect(stranger).stoke(...FLOORS)).to.be.reverted;
    // The router pays 5% under the pool price, which is under the keeper's floor → revert
    await router.setRate(jrokAddr, wethAddr, (E18 * 95n) / 100_000n);
    await expect(furnace.connect(keeper).stoke(...FLOORS)).to.be.revertedWith("Too little received");
    await router.setRate(jrokAddr, wethAddr, E18 / 1000n);
    await expect(furnace.connect(keeper).stoke(...FLOORS)).to.not.be.reverted;
  });

  it("sets the treasury once", async function () {
    await furnace.setTreasury(TREASURY);
    await expect(furnace.setTreasury(owner.address)).to.be.revertedWithCustomError(furnace, "AlreadySet");
  });

  it("rejects a seed with a zero minimum", async function () {
    await furnace.setTreasury(TREASURY);
    await furnace.setDex(await router.getAddress(), await npm.getAddress(), 3000, -887220, 887220);
    await jrok.mint(await furnace.getAddress(), ethers.parseEther("10000000"));
    await owner.sendTransaction({ to: await furnace.getAddress(), value: ethers.parseEther("10") });
    await expect(
      furnace.seed(sqrtPrice(), ethers.parseEther("10000000"), ethers.parseEther("10"), 0, 1n)
    ).to.be.revertedWithCustomError(furnace, "SlippageRequired");
  });

  it("mature: sends 25% of WETH to the treasury as ETH", async function () {
    await wireAndSeed();
    await time.increase(30 * 24 * 3600 + 1);
    const f = await furnace.getAddress();
    const before = await ethers.provider.getBalance(TREASURY);
    await owner.sendTransaction({ to: f, value: ethers.parseEther("4") });
    await furnace.connect(keeper).stoke(...FLOORS);
    expect((await ethers.provider.getBalance(TREASURY)) - before).to.be.closeTo(ethers.parseEther("1"), DUST);
    expect(await furnace.reservedPayoutWeth()).to.equal(0n);
  });

  it("reverts when there is nothing to stoke", async function () {
    await wireAndSeed(1024n);
    await expect(furnace.connect(keeper).stoke(...FLOORS_1024)).to.be.revertedWithCustomError(furnace, "NothingToStoke");
  });

  // 1 WETH = 4000 JROK: JROK is worth 25% of the 1000-per-WETH seed. Moves spot, the oracle
  // average (log(0.25) / log(1.0001) = 13864 ticks) and the router together.
  async function dropPriceTo25Pct() {
    const r = jrokIsToken0 ? (Q96 * Q96) / 4000n : Q96 * Q96 * 4000n;
    const pool = await ethers.getContractAt("MockUniV3Pool", await furnace.pool());
    await pool.setSqrtPriceX96(bigSqrt(r));
    await pool.setTick(jrokIsToken0 ? -13864 : 13864);
    await router.setRate(wethAddr, jrokAddr, 4000n * E18);
    await router.setRate(jrokAddr, wethAddr, E18 / 4000n);
  }

  it("earmark holds WETH out of stoke for the reserve and the launch pot", async function () {
    await wireAndSeed(1024n);
    const f = await furnace.getAddress();
    await owner.sendTransaction({ to: f, value: ethers.parseEther("5") });
    await expect(furnace.connect(keeper).earmark(1n, 1n)).to.be.reverted; // ADMIN only
    await expect(furnace.earmark(ethers.parseEther("4"), ethers.parseEther("2")))
      .to.be.revertedWithCustomError(furnace, "NotEnoughFreeWeth");

    const before = await ethers.provider.getBalance(TREASURY);
    await furnace.earmark(ethers.parseEther("3"), ethers.parseEther("2"));
    expect(await furnace.reserveWeth()).to.equal(ethers.parseEther("3"));
    expect(await furnace.reservedPayoutWeth()).to.equal(0n);
    expect((await ethers.provider.getBalance(TREASURY)) - before).to.equal(ethers.parseEther("2"));
    await expect(furnace.connect(keeper).stoke(...FLOORS_1024)).to.be.revertedWithCustomError(furnace, "NothingToStoke");
    await expect(furnace.earmark(0, 0)).to.be.revertedWithCustomError(furnace, "AlreadySet"); // one shot
  });

  it("defend: buys and burns 0.1 WETH a day, only under 50% of seed", async function () {
    await wireAndSeed();
    const f = await furnace.getAddress();
    await owner.sendTransaction({ to: f, value: ethers.parseEther("0.15") });
    await furnace.earmark(ethers.parseEther("0.15"), 0);

    await expect(furnace.connect(keeper).defend(FLOORS[0])).to.be.revertedWithCustomError(furnace, "PriceAboveTrigger");
    await dropPriceTo25Pct();
    expect(await furnace.priceBps()).to.be.closeTo(2_500n, 1n);

    await furnace.connect(keeper).defend(LOW_FLOORS[0]);
    expect(await jrok.balanceOf(DEAD)).to.equal(ethers.parseEther("400")); // 0.1 WETH at 4000 per WETH
    expect(await furnace.reserveWeth()).to.equal(ethers.parseEther("0.05"));
    await expect(furnace.connect(keeper).defend(LOW_FLOORS[0])).to.be.revertedWithCustomError(furnace, "DefendCooldown");

    await time.increase(24 * 3600);
    await furnace.connect(keeper).defend(LOW_FLOORS[0]);
    expect(await furnace.reserveWeth()).to.equal(0n);
    await time.increase(24 * 3600);
    await expect(furnace.connect(keeper).defend(LOW_FLOORS[0])).to.be.revertedWithCustomError(furnace, "NothingToDefend");
  });

  it("holds the depth reserve out of stoke and releases a matched pair", async function () {
    await furnace.setTreasury(TREASURY);
    await furnace.setDex(await router.getAddress(), await npm.getAddress(), 3000, -887220, 887220);
    const f = await furnace.getAddress();
    await jrok.mint(f, ethers.parseEther("15000"));
    await owner.sendTransaction({ to: f, value: ethers.parseEther("15") });
    await furnace.seed(sqrtPrice(1000n), ethers.parseEther("10000"), ethers.parseEther("10"), 1n, 1n);

    const jLeft = await jrok.balanceOf(f);
    const wLeft = await weth.balanceOf(f);
    expect(jLeft).to.be.gt(ethers.parseEther("4999"));
    expect(wLeft).to.be.gt(ethers.parseEther("4"));
    await expect(furnace.setDepthReserve(jLeft, wLeft)).to.not.be.reverted;
    expect(await furnace.reservedJrok()).to.equal(jLeft);
    expect(await furnace.reservedDepthWeth()).to.equal(wLeft);
    expect(await furnace.reserveWeth()).to.equal(0n);
    await expect(furnace.connect(keeper).stoke(...FLOORS)).to.be.revertedWithCustomError(furnace, "NothingToStoke");

    await owner.sendTransaction({ to: f, value: ethers.parseEther("1") });
    await furnace.connect(keeper).stoke(...FLOORS);
    expect(await furnace.reservedJrok()).to.equal(jLeft);
    expect(await jrok.balanceOf(f)).to.be.gte(jLeft);

    const poolBefore = await jrok.balanceOf(await furnace.pool());
    const release = ethers.parseEther("1000");
    await furnace.releaseDepth(release);
    expect(await furnace.reservedJrok()).to.be.lt(jLeft);
    expect(await furnace.reservedJrok()).to.be.gte(jLeft - release);
    expect(await jrok.balanceOf(await furnace.pool())).to.be.gt(poolBefore);
    const reservedAfter = await furnace.reservedJrok();
    const depthWeth = await furnace.reservedDepthWeth();
    const freeJ = (await jrok.balanceOf(f)) - reservedAfter;
    const freeW = (await weth.balanceOf(f)) - depthWeth;
    if (freeJ > 0n || freeW > 0n) await furnace.connect(keeper).stoke(...FLOORS);
    expect(await furnace.reservedJrok()).to.equal(reservedAfter);
    expect(await furnace.reservedDepthWeth()).to.equal(depthWeth);
    await expect(furnace.releaseDepth(jLeft)).to.be.revertedWithCustomError(furnace, "NothingToRelease");
    await expect(furnace.setDepthReserve(1, 1)).to.be.revertedWithCustomError(furnace, "AlreadySet");
  });

  it("stamps price vs seed into the EmissionsManager governor", async function () {
    await wireAndSeed();
    const EM = await ethers.getContractFactory("EmissionsManager");
    const em = await upgrades.deployProxy(EM, [owner.address], { kind: "uups" });
    await em.grantRole(await em.GOVERNOR_ROLE(), await furnace.getAddress());
    await furnace.setEmissions(await em.getAddress());

    await time.increase(3600); // the stamp needs at least 5 minutes of pool history
    await dropPriceTo25Pct();
    await jrok.mint(await furnace.getAddress(), ethers.parseEther("10"));
    await furnace.connect(keeper).stoke(...LOW_FLOORS);
    expect(await em.currentGovernorBps()).to.equal(2_500n);
  });
});
