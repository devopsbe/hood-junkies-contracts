const { expect } = require("chai");
const { ethers } = require("hardhat");
const helpers = require("@nomicfoundation/hardhat-network-helpers");
const { deployStack, attach, PAYEES, SEADROP, LP_PREMINT, FEE_TIER } = require("../../scripts/lib/stack");
const { checkDeployment } = require("../../scripts/lib/checks");
const { sqrtPriceFor, floors, POOL_ABI } = require("../../scripts/lib/price");
const chain = require("../../chain-addresses.json").robinhood.uniswapV3;

// Real contracts on Robinhood mainnet (chain 4663).
const NFT = "0x25A44b169cd2956c003B743C804a2811b393C4Bf";
const PIPES = "0x57cb60aac5cbd9ce307f589f2e681e42064b7378";
const NFT_OWNER = "0xA0545E30eaD4362078466A1AFfA41049aE123109"; // owns the collection, holds the OG Pipes
const FEE_RECIPIENT = "0x0000a26b00c1F0DF003000390027140000fAa719";

const E = (n) => ethers.parseEther(String(n));
const DAY = 24 * 3600;
const SEED_WETH = E(5);

/**
 * Launch rehearsal on a copy of mainnet: the same deploy code, the real SeaDrop, Hood Junkies,
 * OG Pipes and Uniswap V3 contracts. The tests run in order and share state, like the runbook.
 * Runs only with FORK=1 (`npm run test:fork`). Plain `npx hardhat test` skips it.
 */
(process.env.FORK ? describe : describe.skip)("Fork rehearsal: launch on real contracts", function () {
  this.timeout(900_000);
  let admin, minter, stranger, keeper, nftOwner;
  let info, k, weth, router, npm, nft, pipes, wallet;

  const as = async (address) => {
    await helpers.impersonateAccount(address);
    await helpers.setBalance(address, E(10));
    return ethers.getSigner(address);
  };
  // JROK only enters circulation through the EmissionsManager, so test funding mints as it.
  const giveJrok = async (to, amount) => k.jrok.connect(await as(info.contracts.EmissionsManager)).mint(to, amount);
  const balance = (a) => ethers.provider.getBalance(a);
  const seed = () =>
    k.furnace.seed(
      sqrtPriceFor(info.contracts.JROKToken, weth, LP_PREMINT, SEED_WETH),
      LP_PREMINT, SEED_WETH, 1n, 1n
    );
  const swap = (signer, tokenIn, tokenOut, amountIn, value = 0n) =>
    router.connect(signer).exactInputSingle(
      { tokenIn, tokenOut, fee: FEE_TIER, recipient: signer.address, amountIn, amountOutMinimum: 0, sqrtPriceLimitX96: 0 },
      { value }
    );

  before(async function () {
    // Hardhat 2.28.3 does not pass `chains.hardforkHistory` to EDR, so a read at the fork
    // block itself fails with "No known hardfork". One local block first avoids it.
    await ethers.provider.send("hardhat_mine", []);
    [admin, minter, stranger, keeper] = await ethers.getSigners();
    nftOwner = await as(NFT_OWNER);
    npm = await ethers.getContractAt("INonfungiblePositionManager", chain.nonfungiblePositionManager);
    weth = await (await ethers.getContractAt(["function WETH9() view returns (address)"], chain.nonfungiblePositionManager)).WETH9();
    router = await ethers.getContractAt(
      ["function exactInputSingle((address tokenIn,address tokenOut,uint24 fee,address recipient,uint256 amountIn,uint256 amountOutMinimum,uint160 sqrtPriceLimitX96)) payable returns (uint256)"],
      chain.swapRouter02
    );
    nft = await ethers.getContractAt(
      [
        "function ownerOf(uint256) view returns (address)",
        "function approve(address,uint256)",
        "function updateCreatorPayoutAddress(address,address)",
        "function setRoyaltyInfo((address royaltyAddress,uint96 royaltyBps))",
      ],
      NFT
    );
    pipes = await ethers.getContractAt("IERC1155", PIPES);

    info = await deployStack({
      nft: NFT, weth, swapRouter: chain.swapRouter02, positionManager: chain.nonfungiblePositionManager,
      ogPipes: PIPES, log: () => {},
    });
    k = await attach(info);
  });

  it("deploys, wires and passes every post-deploy check", async function () {
    const failed = (await checkDeployment(info, { seaDrop: false })).filter((r) => !r.pass);
    expect(failed, JSON.stringify(failed)).to.have.length(0);
  });

  it("the drop pays the SaleSplitter: a real SeaDrop mint reaches all five payees", async function () {
    await nft.connect(nftOwner).updateCreatorPayoutAddress(SEADROP, info.contracts.SaleSplitter);
    await nft.connect(nftOwner).setRoyaltyInfo({ royaltyAddress: info.contracts.Furnace, royaltyBps: 500 });
    const failed = (await checkDeployment(info)).filter((r) => !r.pass);
    expect(failed, JSON.stringify(failed)).to.have.length(0);

    const drop = await ethers.getContractAt(
      [
        "function getPublicDrop(address) view returns (tuple(uint80 mintPrice,uint48 startTime,uint48 endTime,uint16 maxTotalMintableByWallet,uint16 feeBps,bool restrictFeeRecipients))",
        "function mintPublic(address,address,address,uint256) payable",
      ],
      SEADROP
    );
    const { mintPrice, startTime } = await drop.getPublicDrop(NFT);
    if ((await helpers.time.latest()) < startTime) await helpers.time.increaseTo(startTime + 1n);

    const payees = { ...PAYEES, furnace: info.contracts.Furnace };
    const before = {};
    for (const [name, a] of Object.entries(payees)) before[name] = await balance(a);
    await drop.connect(minter).mintPublic(NFT, FEE_RECIPIENT, ethers.ZeroAddress, 3, { value: mintPrice * 3n });

    const creator = (mintPrice * 3n * 9000n) / 10000n; // OpenSea keeps 10%
    const share = { glyph: 1750n, uncleB: 1750n, ogbe: 500n, treasury: 3000n, furnace: 3000n };
    for (const [name, a] of Object.entries(payees)) {
      expect(await k.splitter.owed(a), `${name} was deferred`).to.equal(0n);
      expect((await balance(a)) - before[name], name).to.be.closeTo((creator * share[name]) / 10000n, 10n);
    }
    expect(await balance(info.contracts.SaleSplitter)).to.equal(0n);
    expect(await nft.ownerOf(1)).to.equal(minter.address);
  });

  it("F7: a minted Junkie cannot be staked until its rarity is set; then it stakes", async function () {
    await k.staking.startStaking();
    await nft.connect(minter).approve(info.contracts.Staking, 1);
    await expect(k.staking.connect(minter).stake(1)).to.be.revertedWithCustomError(k.staking, "RarityNotAssigned");

    await k.registry.setTokenRarityBatch([1, 2, 3], [0, 0, 0]);
    await k.staking.connect(minter).stake(1);
    expect(await nft.ownerOf(1)).to.equal(info.contracts.Staking);
    wallet = await ethers.getContractAt("JunkieWallet", await k.staking.tokenBoundAccounts(1));
  });

  it("F1: real OG Pipes cannot be approved out, rotated in before a claim, or withdrawn", async function () {
    // Junkie 2 is not staked, so its wallet is unlocked. It still cannot hand out an approval.
    await k.staking.getOrCreateTBA(2);
    const free = await ethers.getContractAt("JunkieWallet", await k.staking.tokenBoundAccounts(2));
    const approveAll = pipes.interface.encodeFunctionData("setApprovalForAll", [minter.address, true]);
    await expect(free.connect(minter).execute(PIPES, 0, approveAll)).to.be.revertedWithCustomError(free, "ApprovalBlocked");

    await helpers.time.increase(10 * DAY);
    await pipes.connect(nftOwner).safeTransferFrom(NFT_OWNER, await wallet.getAddress(), 1, 1, "0x"); // Diamond
    expect(await k.staking.liveOgBoonBps(1)).to.equal(25_000n);
    expect(await k.staking.getOgBoonBps(1)).to.equal(10_000n);

    await k.staking.connect(minter).claimRewards(1);
    const paid = await k.jrok.balanceOf(await wallet.getAddress());
    expect(paid).to.be.gte(E(600)); // 10 days × 60, not × 2.5
    expect(paid).to.be.lt(E(601));
    expect(await k.staking.getOgBoonBps(1)).to.equal(25_000n); // counts from here on

    await expect(
      k.staking.connect(minter).withdrawTBA1155ForStaker(1, PIPES, minter.address, 1, 1, "0x")
    ).to.be.revertedWithCustomError(wallet, "BoosterLocked");
  });

  it("F3: a pool opened at a junk price is refused, re-centred for free, then seeded", async function () {
    const jrok = info.contracts.JROKToken;
    const [t0, t1] = jrok.toLowerCase() < weth.toLowerCase() ? [jrok, weth] : [weth, jrok];
    const junk = sqrtPriceFor(jrok, weth, LP_PREMINT, SEED_WETH * 1000n); // JROK priced 1,000× too high
    await npm.connect(stranger).createAndInitializePoolIfNecessary(t0, t1, FEE_TIER, junk);

    await admin.sendTransaction({ to: info.contracts.Furnace, value: SEED_WETH });
    await expect(seed()).to.be.revertedWithCustomError(k.furnace, "PoolPriceMismatch");

    const factory = await ethers.getContractAt(["function getPool(address,address,uint24) view returns (address)"], chain.factory);
    const pool = await factory.getPool(t0, t1, FEE_TIER);
    const recentre = await (await ethers.getContractFactory("PoolRecentre")).deploy();
    await recentre.recentre(pool, sqrtPriceFor(jrok, weth, LP_PREMINT, SEED_WETH));
    await seed();

    expect(await k.furnace.lpTokenId()).to.not.equal(0n);
    expect(await k.furnace.priceBps()).to.equal(10_000n);
    expect(await k.jrok.balanceOf(pool)).to.be.closeTo(LP_PREMINT, E(1));
    const { observationCardinalityNext } = await (await ethers.getContractAt(POOL_ABI, pool)).slot0();
    expect(observationCardinalityNext).to.equal(300n);
  });

  it("earmark runs once: 3 ETH to the reserve, 2 ETH to the treasury", async function () {
    await admin.sendTransaction({ to: info.contracts.Furnace, value: E(5) });
    const before = await balance(PAYEES.treasury);
    await k.furnace.earmark(E(3), E(2));
    expect((await balance(PAYEES.treasury)) - before).to.equal(E(2));
    expect(await k.furnace.reserveWeth()).to.equal(E(3));
    await expect(k.furnace.earmark(0, 0)).to.be.revertedWithCustomError(k.furnace, "AlreadySet");
  });

  it("F2: a STOKER-only keeper stokes a JROK inventory worth 10% of the pool", async function () {
    await k.furnace.grantRole(await k.furnace.STOKER_ROLE(), keeper.address);
    await giveJrok(stranger.address, E(1_000_000));
    await k.jrok.connect(stranger).approve(info.contracts.Furnace, E(1_000_000));
    await k.furnace.connect(stranger).collectJROKFee(E(1_000_000)); // the donation that used to brick stoke

    await expect(k.furnace.connect(keeper).stoke(0, 0)).to.be.revertedWithCustomError(k.furnace, "FloorRequired");
    await expect(k.furnace.connect(keeper).stoke(...(await floors(k.furnace, 15)))).to.not.emit(k.furnace, "DeepenSkipped");
    expect(await k.furnace.totalBurned()).to.be.gte(E(200_000));
    expect(await k.jrok.balanceOf(info.contracts.Furnace)).to.be.lt(E(50_000));
  });

  it("F4: defend runs in a real drawdown and stamps the average; a spot push cannot reset emissions", async function () {
    const jrok = info.contracts.JROKToken;
    // A real drawdown: 7M JROK sold into the pool, then an hour passes.
    await giveJrok(stranger.address, E(7_000_000));
    await k.jrok.connect(stranger).approve(chain.swapRouter02, E(7_000_000));
    await swap(stranger, jrok, weth, E(7_000_000));
    await helpers.time.increase(3600);
    expect(await k.furnace.priceBps()).to.be.lt(5_000n);

    const reserve = await k.furnace.reserveWeth();
    const [minJrokPerWeth] = await floors(k.furnace, 10);
    await k.furnace.connect(keeper).defend(minJrokPerWeth);
    expect(reserve - (await k.furnace.reserveWeth())).to.equal(E(0.1));
    const low = await k.emissions.currentGovernorBps();
    expect(low).to.be.lt(5_000n);

    // The attack: pump spot back above the seed price just before the keeper runs.
    const stale = await floors(k.furnace, 5);
    await swap(stranger, weth, jrok, E(30), E(30));
    expect(await k.furnace.priceBps()).to.be.gt(10_000n);

    // A keeper holding floors from before the pump refuses to trade into it.
    await expect(k.furnace.connect(keeper).stoke(...stale)).to.be.revertedWithCustomError(k.furnace, "PriceOutOfBand");
    // Even a keeper fooled into fresh floors stamps the 30-minute average, not the pumped spot.
    await k.furnace.connect(keeper).stoke(...(await floors(k.furnace, 15)));
    expect(await k.emissions.currentGovernorBps()).to.be.lt((low * 110n) / 100n);
  });
});
