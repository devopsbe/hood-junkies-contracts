const { expect } = require("chai");
const { ethers, upgrades } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");

const DAY = 24 * 3600;
const DEAD = "0x000000000000000000000000000000000000dEaD";

describe("Closed loop: wallet locks, snapshot, fee → Furnace, rush → dead", function () {
  let staking, emissions, junkieRegistry, jrok, nft, walletImpl, furnace;
  let owner, user1;

  beforeEach(async function () {
    [owner, user1] = await ethers.getSigners();

    const MockERC721 = await ethers.getContractFactory("MockERC721");
    nft = await MockERC721.deploy();

    const JROKToken = await ethers.getContractFactory("JROKToken");
    jrok = await upgrades.deployProxy(JROKToken, [owner.address], { kind: "uups" });

    const JunkieRegistry = await ethers.getContractFactory("JunkieRegistry");
    junkieRegistry = await upgrades.deployProxy(
      JunkieRegistry,
      [owner.address, await nft.getAddress()],
      { kind: "uups" }
    );

    const EmissionsManager = await ethers.getContractFactory("EmissionsManager");
    emissions = await upgrades.deployProxy(EmissionsManager, [owner.address], { kind: "uups" });

    const ERC6551Registry = await ethers.getContractFactory("ERC6551Registry");
    const registry = await ERC6551Registry.deploy();

    const JunkieWallet = await ethers.getContractFactory("JunkieWallet");
    walletImpl = await JunkieWallet.deploy();

    const Staking = await ethers.getContractFactory("Staking");
    staking = await upgrades.deployProxy(
      Staking,
      [
        await nft.getAddress(),
        await jrok.getAddress(),
        await emissions.getAddress(),
        await registry.getAddress(),
        await walletImpl.getAddress(),
        owner.address,
      ],
      { kind: "uups" }
    );

    const MockWETH = await ethers.getContractFactory("MockWETH");
    const weth = await MockWETH.deploy();
    const Furnace = await ethers.getContractFactory("Furnace");
    furnace = await upgrades.deployProxy(
      Furnace,
      [await jrok.getAddress(), await weth.getAddress(), owner.address],
      { kind: "uups" }
    );

    await registry.setStakingManager(await staking.getAddress());
    await emissions.setStaking(await staking.getAddress());
    await emissions.setRegistry(await junkieRegistry.getAddress());
    await emissions.setJrokToken(await jrok.getAddress());
    await jrok.grantRole(await jrok.MINTER_ROLE(), await emissions.getAddress());
    await jrok.grantRole(await jrok.MINTER_ROLE(), owner.address);
    await staking.setFurnace(await furnace.getAddress());
    await jrok.setMover(await staking.getAddress());

    await junkieRegistry.setTokenRarityBatch([1, 2], [0, 0]);
    await nft.mintId(user1.address, 1);
    await nft.mintId(user1.address, 2);
    await staking.startStaking();
  });

  async function stake(tokenId) {
    await nft.connect(user1).approve(await staking.getAddress(), tokenId);
    await staking.connect(user1).stake(tokenId);
    return staking.tokenBoundAccounts(tokenId);
  }

  it("withdraws ETH from the wallet with no fee", async function () {
    const wallet = await stake(1);
    await owner.sendTransaction({ to: wallet, value: ethers.parseEther("1") });

    const before = await ethers.provider.getBalance(owner.address);
    await staking.connect(user1).withdrawTBAETHForStaker(1, owner.address, ethers.parseEther("1"));
    expect((await ethers.provider.getBalance(owner.address)) - before).to.equal(ethers.parseEther("1"));
    expect(await ethers.provider.getBalance(wallet)).to.equal(0n);
  });

  it("ignores JROK dumped into the wallet until the next claim (snapshot)", async function () {
    const wallet = await stake(1);
    await jrok.mint(wallet, ethers.parseEther("25000")); // would be 2× if read live

    await time.increase(DAY);
    const preview = await staking.calculateRewards(user1.address, 1);
    expect(preview).to.be.gte(ethers.parseEther("60"));
    expect(preview).to.be.lt(ethers.parseEther("61"));

    await staking.connect(user1).claimRewards(1); // refreshes snapshot
    expect(await staking.jrokBalanceSnapshot(1)).to.be.gte(ethers.parseEther("25060"));

    await time.increase(DAY);
    const boosted = await staking.calculateRewards(user1.address, 1);
    expect(boosted).to.be.gte(ethers.parseEther("120"));
    expect(boosted).to.be.lt(ethers.parseEther("121"));
  });

  it("blocks direct JROK withdraw from a trapped wallet — must go through Staking", async function () {
    const wallet = await stake(1);
    const tba = await ethers.getContractAt("JunkieWallet", wallet);
    await time.increase(31 * DAY);
    await expect(
      tba.connect(user1).withdrawERC20(await jrok.getAddress(), user1.address, 1n)
    ).to.be.revertedWithCustomError(walletImpl, "UseStaking");
  });

  it("enforces per-Junkie 30-day lock on top of the global lock", async function () {
    await stake(1);
    await time.increase(31 * DAY); // global lock over
    const wallet2 = await stake(2); // fresh stake → own 30-day lock

    expect(await staking.isJrokUnlocked(1)).to.equal(true);
    expect(await staking.isJrokUnlocked(2)).to.equal(false);

    await jrok.mint(wallet2, ethers.parseEther("100"));
    await expect(
      staking.connect(user1).withdrawTBAForStaker(2, await jrok.getAddress(), user1.address, 1n)
    ).to.be.revertedWithCustomError(walletImpl, "StillLocked");

    await time.increase(30 * DAY);
    expect(await staking.isJrokUnlocked(2)).to.equal(true);
  });

  it("routes 100% of the 2% exit fee to the Furnace and refreshes the snapshot", async function () {
    const wallet = await stake(1);
    await time.increase(31 * DAY);
    await staking.connect(user1).claimRewards(1);
    const stash = await jrok.balanceOf(wallet);

    const amount = ethers.parseEther("100");
    await staking.connect(user1).withdrawTBAForStaker(1, await jrok.getAddress(), user1.address, amount);

    expect(await jrok.balanceOf(user1.address)).to.equal(ethers.parseEther("98"));
    expect(await jrok.balanceOf(await furnace.getAddress())).to.equal(ethers.parseEther("2"));
    expect(await jrok.balanceOf(DEAD)).to.equal(0n);
    // snapshot = stash + rewards accrued during the withdraw tx − 100
    expect(await staking.jrokBalanceSnapshot(1)).to.be.lt(stash);
    expect(await staking.jrokBalanceSnapshot(1)).to.equal(await jrok.balanceOf(wallet));
  });

  it("rush unstake burns the quoted JROK from the Junkie Wallet to 0xdead", async function () {
    const wallet = await stake(1);
    await jrok.mint(wallet, ethers.parseEther("5000"));
    const cost = await staking.rushUnstakeCost(1);
    expect(cost).to.equal(((await emissions.RUSH_UNSTAKE_COST()) * 15_000n) / 10_000n);
    await jrok.mint(user1.address, ethers.parseEther("10000"));

    await staking.connect(user1).rushUnstake(1);
    expect(await jrok.balanceOf(DEAD)).to.equal(cost);
    expect(await jrok.balanceOf(user1.address)).to.equal(ethers.parseEther("10000"));
    expect(await jrok.balanceOf(wallet)).to.be.gte(ethers.parseEther("5000") - cost);
    expect(await nft.ownerOf(1)).to.equal(user1.address);
  });

  it("rush unstake reverts when the Junkie Wallet cannot cover the burn", async function () {
    const wallet = await stake(1);
    await jrok.mint(wallet, ethers.parseEther("100"));
    await jrok.mint(user1.address, ethers.parseEther("10000"));
    await jrok.connect(user1).approve(await staking.getAddress(), ethers.parseEther("10000"));

    await expect(staking.connect(user1).rushUnstake(1)).to.be.revertedWithCustomError(staking, "StashTooLow");
    expect(await nft.ownerOf(1)).to.equal(await staking.getAddress());
  });

  it("locks partner NFT / ERC-20 boosters while trapped, even via execute", async function () {
    const wallet = await stake(1);
    const tba = await ethers.getContractAt("JunkieWallet", wallet);

    const MockERC721 = await ethers.getContractFactory("MockERC721");
    const partner = await MockERC721.deploy();
    await staking.setNftBooster(0, await partner.getAddress(), true);
    await partner.mintId(wallet, 7);

    const MockERC20 = await ethers.getContractFactory("MockERC20");
    const token = await MockERC20.deploy();
    await staking.setErc20Booster(0, await token.getAddress(), ethers.parseEther("1"), true);
    await token.mint(wallet, ethers.parseEther("5"));

    const transferCall = partner.interface.encodeFunctionData("transferFrom", [wallet, user1.address, 7]);
    await expect(
      tba.connect(user1).execute(await partner.getAddress(), 0, transferCall)
    ).to.be.revertedWithCustomError(walletImpl, "BoosterLocked");
    await expect(
      staking.connect(user1).withdrawTBANoFeeForStaker(1, await token.getAddress(), user1.address, 1n)
    ).to.be.revertedWithCustomError(walletImpl, "BoosterLocked");
    await expect(
      staking.connect(user1).withdrawTBAForStaker(1, await token.getAddress(), user1.address, 1n)
    ).to.be.revertedWithCustomError(walletImpl, "BoosterLocked");
  });
});
