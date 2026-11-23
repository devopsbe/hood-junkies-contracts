const { expect } = require("chai");
const { ethers, upgrades } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");

const Q96 = 2n ** 96n;
const E18 = 10n ** 18n;
const E = (n) => ethers.parseEther(String(n));
// Keeper floors 1% inside the 1000 JROK per WETH spot.
const FLOORS = [990n * E18, (E18 * 99n) / 100_000n];

function bigSqrt(n) {
  let x = BigInt(Math.floor(Math.sqrt(Number(n))));
  for (;;) {
    const y = (x + n / x) >> 1n;
    if (y >= x) return x;
    x = y;
  }
}

// Each test asserts the safe behaviour for one audit finding (F-number from the hardening plan).
describe("Hardening: Furnace", function () {
  let jrok, weth, router, npm, furnace, payee, em;
  let owner, keeper, stranger;
  let jrokAddr, wethAddr, jrokIsToken0, f;

  const sqrtAt = (jrokPerWeth) => bigSqrt(jrokIsToken0 ? (Q96 * Q96) / jrokPerWeth : Q96 * Q96 * jrokPerWeth);
  // Oracle tick for a JROK price at 25% of seed: log(0.25) / log(1.0001)
  const tickAt25Pct = () => (jrokIsToken0 ? -13864 : 13864);

  beforeEach(async function () {
    [owner, keeper, stranger] = await ethers.getSigners();
    const deploy = async (name) => (await ethers.getContractFactory(name)).deploy();
    jrok = await deploy("MockERC20");
    weth = await deploy("MockWETH");
    router = await deploy("MockSwapRouter");
    npm = await deploy("MockNonfungiblePositionManager");
    payee = await deploy("MockPayee");
    jrokAddr = await jrok.getAddress();
    wethAddr = await weth.getAddress();
    jrokIsToken0 = jrokAddr.toLowerCase() < wethAddr.toLowerCase();

    furnace = await upgrades.deployProxy(await ethers.getContractFactory("Furnace"), [jrokAddr, wethAddr, owner.address], { kind: "uups" });
    f = await furnace.getAddress();
    await furnace.grantRole(await furnace.STOKER_ROLE(), keeper.address);
    em = await upgrades.deployProxy(await ethers.getContractFactory("EmissionsManager"), [owner.address], { kind: "uups" });
    await em.grantRole(await em.GOVERNOR_ROLE(), f);
    await furnace.setEmissions(await em.getAddress());

    await jrok.mint(await router.getAddress(), E(1_000_000_000));
    await weth.connect(stranger).deposit({ value: E(100) });
    await weth.connect(stranger).transfer(await router.getAddress(), E(100));
    await router.setRate(wethAddr, jrokAddr, 1000n * E18);
    await router.setRate(jrokAddr, wethAddr, E18 / 1000n);

    await payee.setAccept(true);
    await furnace.setTreasury(await payee.getAddress());
    await furnace.setDex(await router.getAddress(), await npm.getAddress(), 3000, -887220, 887220);
    await jrok.mint(f, E(10_000));
    await owner.sendTransaction({ to: f, value: E(10) });
  });

  const seed = () => furnace.seed(sqrtAt(1000n), E(10_000), E(10), 1n, 1n);
  const pool = async () => ethers.getContractAt("MockUniV3Pool", await furnace.pool());

  it("F2: a balancing swap that lands off the pool ratio does not brick stoke", async function () {
    await seed();
    await router.setRate(jrokAddr, wethAddr, (E18 * 95n) / 100_000n); // JROK sells 5% under spot
    await jrok.mint(f, E(1000));

    await furnace.connect(keeper).stoke(900n * E18, (E18 * 9n) / 10_000n);
    // 200 burned. 800 deepen: 400 sold for 0.38 WETH, so 380 JROK pair with it and 20 wait for next time.
    expect(await furnace.totalBurned()).to.be.closeTo(E(200), 10n ** 9n); // plus the seed's rounding dust
    expect(await jrok.balanceOf(f)).to.be.closeTo(E(20), E(0.01));
    expect(await weth.balanceOf(f)).to.be.lt(E(0.001));
  });

  it("F3: seed refuses a pool someone else opened at another price", async function () {
    const [t0, t1] = jrokIsToken0 ? [jrokAddr, wethAddr] : [wethAddr, jrokAddr];
    await npm.connect(stranger).createAndInitializePoolIfNecessary(t0, t1, 3000, sqrtAt(1n));
    await expect(seed()).to.be.revertedWithCustomError(furnace, "PoolPriceMismatch");
    expect(await furnace.lpTokenId()).to.equal(0n);
  });

  it("F4: stoke and defend need floors, and refuse to run when spot is outside them", async function () {
    await seed();
    await jrok.mint(f, E(100));
    await expect(furnace.connect(keeper).stoke(0, 0)).to.be.revertedWithCustomError(furnace, "FloorRequired");
    await expect(furnace.connect(keeper).stoke(FLOORS[0], 0)).to.be.revertedWithCustomError(furnace, "FloorRequired");
    await expect(furnace.connect(keeper).defend(0)).to.be.revertedWithCustomError(furnace, "FloorRequired");

    await (await pool()).setSqrtPriceX96(sqrtAt(2000n)); // JROK dumped to half price before the keeper runs
    await expect(furnace.connect(keeper).stoke(...FLOORS)).to.be.revertedWithCustomError(furnace, "PriceOutOfBand");
    await (await pool()).setSqrtPriceX96(sqrtAt(500n)); // JROK pumped to double
    await expect(furnace.connect(keeper).stoke(...FLOORS)).to.be.revertedWithCustomError(furnace, "PriceOutOfBand");
    await expect(furnace.connect(keeper).defend(FLOORS[0])).to.be.revertedWithCustomError(furnace, "PriceOutOfBand");
  });

  it("F4: a pool with under 5 minutes of history does not move the governor", async function () {
    await seed();
    await (await pool()).setTick(tickAt25Pct());
    await jrok.mint(f, E(10));
    await furnace.connect(keeper).stoke(...FLOORS);
    expect(await em.govPointCount()).to.equal(0n);
  });

  it("F4: the governor is stamped with the 30-minute average, not spot", async function () {
    await seed();
    await time.increase(3600);
    await (await pool()).setTick(tickAt25Pct()); // average sits at 25% of seed while spot still reads 100%
    expect(await furnace.priceBps()).to.equal(10_000n);
    expect(await furnace.twapPriceBps()).to.be.closeTo(2_500n, 1n);

    await jrok.mint(f, E(10));
    await furnace.connect(keeper).stoke(...FLOORS);
    expect(await em.currentGovernorBps()).to.equal(2_500n);

    await (await pool()).setTick(0);
    await jrok.mint(f, E(10));
    await furnace.connect(keeper).stoke(...FLOORS);
    expect(await em.currentGovernorBps()).to.equal(10_000n);
  });

  it("F10: a treasury that rejects ETH does not brick stoke, and is paid once it accepts", async function () {
    await seed();
    await time.increase(30 * 24 * 3600 + 1); // mature: 25% of WETH goes to the treasury
    await payee.setAccept(false);
    await owner.sendTransaction({ to: f, value: E(4) });
    await furnace.connect(keeper).stoke(...FLOORS);
    expect(await furnace.reservedPayoutWeth()).to.be.closeTo(E(1), 10n ** 9n);
    expect(await ethers.provider.getBalance(await payee.getAddress())).to.equal(0n);

    await payee.setAccept(true);
    await owner.sendTransaction({ to: f, value: E(4) });
    await furnace.connect(keeper).stoke(...FLOORS);
    expect(await furnace.reservedPayoutWeth()).to.equal(0n);
    expect(await ethers.provider.getBalance(await payee.getAddress())).to.be.closeTo(E(2), E(0.01));
  });

  it("F10: earmark runs once, and only after seed", async function () {
    await expect(furnace.earmark(E(1), 0)).to.be.revertedWithCustomError(furnace, "NotSeeded");
    await seed();
    await owner.sendTransaction({ to: f, value: E(5) });
    await furnace.earmark(E(3), E(2));
    await owner.sendTransaction({ to: f, value: E(5) });
    await expect(furnace.earmark(0, E(5))).to.be.revertedWithCustomError(furnace, "AlreadySet");
  });
});
