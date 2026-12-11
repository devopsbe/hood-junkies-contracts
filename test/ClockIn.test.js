const { expect } = require("chai");
const { ethers, upgrades } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");

const H = 3600;
const E = (n) => ethers.parseEther(String(n));

describe("Clock-in streak", function () {
  let staking, emissions, jrok, nft, junkieRegistry;
  let owner, user1, user2, furnace;

  async function punch(times, gapHours = 24) {
    for (let i = 0; i < times; i++) {
      await time.increase(gapHours * H);
      await staking.connect(user1).clockIn([1]);
    }
  }

  beforeEach(async function () {
    [owner, user1, user2, furnace] = await ethers.getSigners();

    const MockERC721 = await ethers.getContractFactory("MockERC721");
    nft = await MockERC721.deploy();

    const JROKToken = await ethers.getContractFactory("JROKToken");
    jrok = await upgrades.deployProxy(JROKToken, [owner.address], { initializer: "initialize", kind: "uups" });

    const JunkieRegistry = await ethers.getContractFactory("JunkieRegistry");
    junkieRegistry = await upgrades.deployProxy(
      JunkieRegistry,
      [owner.address, await nft.getAddress()],
      { initializer: "initialize", kind: "uups" }
    );

    const EmissionsManager = await ethers.getContractFactory("EmissionsManager");
    emissions = await upgrades.deployProxy(EmissionsManager, [owner.address], { initializer: "initialize", kind: "uups" });

    const ERC6551Registry = await ethers.getContractFactory("ERC6551Registry");
    const registry = await ERC6551Registry.deploy();
    const JunkieWallet = await ethers.getContractFactory("JunkieWallet");
    const walletImpl = await JunkieWallet.deploy();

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
      { initializer: "initialize", kind: "uups" }
    );

    await registry.setStakingManager(await staking.getAddress());
    await emissions.setStaking(await staking.getAddress());
    await emissions.setRegistry(await junkieRegistry.getAddress());
    await emissions.setJrokToken(await jrok.getAddress());
    await jrok.grantRole(await jrok.MINTER_ROLE(), await emissions.getAddress());
    await jrok.grantRole(await jrok.MINTER_ROLE(), owner.address);
    await staking.setFurnace(furnace.address);

    await junkieRegistry.setTokenRarity(1, 0); // COMMON
    await nft.mintId(user1.address, 1);
    await staking.startStaking();
    await nft.connect(user1).approve(await staking.getAddress(), 1);
    await staking.connect(user1).stake(1);
  });

  it("six punches bank nothing; the seventh banks +30 JROK on a Common", async function () {
    await punch(6);
    expect(await staking.clockStreak(1)).to.equal(6n);
    expect(await staking.bonusShifts(1)).to.equal(0n);

    await punch(1);
    expect(await staking.bonusShifts(1)).to.equal(1n);

    const info = await staking.stakes(user1.address, 1);
    const base = await emissions.previewRewards(user1.address, 1, info.lastClaimTime, info.stakedAt, 0);
    expect((await staking.calculateRewards(user1.address, 1)) - base).to.equal(E(30));

    await staking.connect(user1).claimRewards(1);
    expect(await staking.bonusShifts(1)).to.equal(0n);
    const bal = await jrok.balanceOf(await staking.tokenBoundAccounts(1));
    expect(bal).to.be.gte(E(7 * 60 + 30));
    expect(bal).to.be.lt(E(7 * 60 + 31));
  });

  it("reverts under 20h, resets past 48h", async function () {
    await punch(1);
    await time.increase(10 * H);
    await expect(staking.connect(user1).clockIn([1])).to.be.revertedWithCustomError(staking, "TooSoon");

    await punch(2);
    expect(await staking.clockStreak(1)).to.equal(3n);
    await punch(1, 49);
    expect(await staking.clockStreak(1)).to.equal(1n);
  });

  it("rejects non-stakers and pending unstakes", async function () {
    await expect(staking.connect(user2).clockIn([1])).to.be.revertedWithCustomError(staking, "NotStaked");
    await staking.connect(user1).requestUnstake(1);
    await expect(staking.connect(user1).clockIn([1])).to.be.revertedWithCustomError(staking, "UnstakePending");
  });

  it("streak resets after unstake and restake", async function () {
    await punch(3);
    await staking.connect(user1).requestUnstake(1);
    await time.increase(72 * H);
    await staking.connect(user1).unstake(1);
    expect(await staking.clockStreak(1)).to.equal(0n);

    await nft.connect(user1).approve(await staking.getAddress(), 1);
    await staking.connect(user1).stake(1);
    await punch(1);
    expect(await staking.clockStreak(1)).to.equal(1n);
  });

  it("saveStreak at 60h pays 2x boosted daily to the Furnace and keeps the streak", async function () {
    await jrok.mint(user1.address, E(1000));
    await jrok.connect(user1).approve(await staking.getAddress(), E(1000));

    await punch(2);
    await time.increase(60 * H);
    await staking.connect(user1).saveStreak([1]);

    expect(await jrok.balanceOf(furnace.address)).to.equal(E(120));
    expect(await staking.clockStreak(1)).to.equal(3n);

    await punch(4);
    expect(await staking.clockStreak(1)).to.equal(7n);
    expect(await staking.bonusShifts(1)).to.equal(1n);
  });

  it("saveStreak reverts at 30h, at 100h, and without JROK approval", async function () {
    await punch(1);
    await time.increase(30 * H);
    await expect(staking.connect(user1).saveStreak([1])).to.be.revertedWithCustomError(staking, "TooSoon");

    await time.increase(30 * H); // 60h gap, but no approval
    await expect(staking.connect(user1).saveStreak([1])).to.be.reverted;

    await time.increase(40 * H); // 100h gap
    await jrok.mint(user1.address, E(1000));
    await jrok.connect(user1).approve(await staking.getAddress(), E(1000));
    await expect(staking.connect(user1).saveStreak([1])).to.be.revertedWithCustomError(staking, "TooLate");
  });

  it("saveStreakFromWallet pays 120 from the Junkie Wallet and leaves the holder alone", async function () {
    await jrok.setMover(await staking.getAddress());
    const wallet = await staking.tokenBoundAccounts(1);
    await punch(2);
    await time.increase(60 * H);
    await staking.connect(user1).claimRewards(1);
    // Stay under the 500 stash tier, or the save stops being the bare 120.
    const cooked = await jrok.balanceOf(wallet);
    await junkieRegistry.setTokenRarity(2, 0);
    await nft.mintId(user1.address, 2);
    await nft.connect(user1).approve(await staking.getAddress(), 2);
    await staking.connect(user1).stake(2);
    await staking.connect(user1).transferJrokToJunkie(1, 2, cooked - E(200));

    const holderBefore = await jrok.balanceOf(user1.address);
    await staking.connect(user1).saveStreakFromWallet([1]);

    expect(await jrok.balanceOf(furnace.address)).to.equal(E(120));
    expect(await jrok.balanceOf(user1.address)).to.equal(holderBefore);
    expect(await staking.clockStreak(1)).to.equal(3n);
    expect(await staking.jrokBalanceSnapshot(1)).to.equal(await jrok.balanceOf(wallet));
  });

  it("claims the open cook into the Junkie Wallet before charging the save", async function () {
    await jrok.setMover(await staking.getAddress());
    const wallet = await staking.tokenBoundAccounts(1);
    await staking.connect(user1).clockIn([1]);
    await time.increase(60 * H);
    const pending = await staking.calculateRewards(user1.address, 1);
    expect(await jrok.balanceOf(wallet)).to.equal(0n);
    expect(pending).to.be.gt(E(120));

    await expect(staking.connect(user1).saveStreakFromWallet([1])).to.emit(staking, "RewardsClaimed");

    expect(await jrok.balanceOf(furnace.address)).to.equal(E(120));
    // The save transaction itself cooks a little more than the read above.
    expect((await jrok.balanceOf(wallet)) + E(120)).to.be.closeTo(pending, E(1));
    expect(await staking.jrokBalanceSnapshot(1)).to.equal(await jrok.balanceOf(wallet));
  });

  it("a short Junkie Wallet reverts and the streak stays", async function () {
    await jrok.setMover(await staking.getAddress());
    await junkieRegistry.setTokenRarity(2, 0);
    await nft.mintId(user1.address, 2);
    await nft.connect(user1).approve(await staking.getAddress(), 2);
    await staking.connect(user1).stake(2);

    await staking.connect(user1).clockIn([1]);
    await time.increase(60 * H);
    await staking.connect(user1).claimRewards(1);
    const wallet = await staking.tokenBoundAccounts(1);
    const bal = await jrok.balanceOf(wallet);
    await staking.connect(user1).transferJrokToJunkie(1, 2, bal - E(10));

    const streak = await staking.clockStreak(1);
    await expect(staking.connect(user1).saveStreakFromWallet([1])).to.be.revertedWithCustomError(staking, "StashTooLow");
    expect(await staking.clockStreak(1)).to.equal(streak);
  });

  it("saveStreakFromWallet reverts at 30h and at 100h", async function () {
    await jrok.setMover(await staking.getAddress());
    await jrok.mint(await staking.tokenBoundAccounts(1), E(1000));
    await staking.connect(user1).clockIn([1]);

    await time.increase(30 * H);
    await expect(staking.connect(user1).saveStreakFromWallet([1])).to.be.revertedWithCustomError(staking, "TooSoon");

    await time.increase(70 * H);
    await expect(staking.connect(user1).saveStreakFromWallet([1])).to.be.revertedWithCustomError(staking, "TooLate");
  });
});
