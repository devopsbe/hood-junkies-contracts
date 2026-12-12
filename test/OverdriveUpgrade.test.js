const { expect } = require("chai");
const { ethers, upgrades, network } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");
const { AbiCoder, keccak256 } = require("ethers");

const H = 3600;
const DAY = 24 * H;
const E = (n) => ethers.parseEther(String(n));
const coder = AbiCoder.defaultAbiCoder();

function rollOf(blockHash, tokenId) {
  const hash = keccak256(coder.encode(["bytes32", "uint256"], [blockHash, tokenId]));
  return BigInt(hash) % 10000n;
}

describe("Overdrive upgrade", function () {
  let staking, emissions, jrok, nft, junkieRegistry;
  let owner, user1, user2, furnace;

  async function mineHashBlock(tokenId, win) {
    const hashBlock = Number(await staking.overdriveRequestBlock(tokenId));
    const next = Number((await staking.overdriveLevel(tokenId)) + 1n);
    const chance = [
      0n,
      await staking.OVERDRIVE_SUCCESS_1(),
      await staking.OVERDRIVE_SUCCESS_2(),
      await staking.OVERDRIVE_SUCCESS_3(),
      await staking.OVERDRIVE_SUCCESS_4(),
    ][next];
    const gap = hashBlock - (await ethers.provider.getBlockNumber());
    for (let i = 0; i < gap - 1; i++) await network.provider.send("evm_mine");

    const gate = BigInt(chance);
    for (let i = 1n; i < 400n; i++) {
      const snap = await network.provider.send("evm_snapshot");
      await network.provider.send("hardhat_setPrevRandao", [ethers.toBeHex(i, 32)]);
      await network.provider.send("evm_mine");
      const mined = await ethers.provider.getBlock(hashBlock);
      const roll = rollOf(mined.hash, tokenId);
      if (win ? roll < gate : roll >= gate) return;
      await network.provider.send("evm_revert", [snap]);
    }
    throw new Error("no block hash");
  }

  async function settle(tokenId, win, signer = user1) {
    await mineHashBlock(tokenId, win);
    return staking.connect(signer).settleOverdriveUpgrade(tokenId);
  }

  async function previewOneDay(tokenId) {
    const info = await staking.stakes(user1.address, tokenId);
    await time.setNextBlockTimestamp(info.lastClaimTime + BigInt(DAY));
    await network.provider.send("evm_mine");
    return emissions.previewRewards(user1.address, tokenId, info.lastClaimTime, info.stakedAt, 0);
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
    emissions = await upgrades.deployProxy(EmissionsManager, [owner.address], {
      initializer: "initialize",
      kind: "uups",
    });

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

    await junkieRegistry.setTokenRarity(1, 0);
    await nft.mintId(user1.address, 1);
    await staking.startStaking();
    await jrok.setMover(await staking.getAddress());
    // 505,000 covers four Common attempts (480,000) and leaves the 25,000 gate in place.
    await jrok.mint(await staking.getTBA(1), E(505000));
    await nft.connect(user1).approve(await staking.getAddress(), 1);
    await staking.connect(user1).stake(1);
    await jrok.mint(user1.address, E(600000));
    await jrok.connect(user1).approve(await staking.getAddress(), E(600000));
  });

  it("quotes the rescaled ladder", async function () {
    expect(await staking.OVERDRIVE_MAX_LEVEL()).to.equal(4n);
    expect(await staking.OVERDRIVE_BASE_COST()).to.equal(E(48000));
    expect(await staking.OVERDRIVE_MIN_SNAPSHOT()).to.equal(E(25000));
    const q = await staking.getOverdriveQuote(1);
    expect(q.level).to.equal(0n);
    expect(q.nextLevel).to.equal(1n);
    expect(q.cost).to.equal(E(48000));
    expect(q.successBps).to.equal(9000n);
    expect(q.multiplierBps).to.equal(5000n);
    expect(await staking.OVERDRIVE_SUCCESS_2()).to.equal(7000n);
    expect(await staking.OVERDRIVE_SUCCESS_3()).to.equal(5000n);
    expect(await staking.OVERDRIVE_SUCCESS_4()).to.equal(3000n);
    expect(await emissions.OVERDRIVE_BONUS_2()).to.equal(7500n);
    expect(await emissions.OVERDRIVE_BONUS_3()).to.equal(10000n);
    expect(await emissions.OVERDRIVE_BONUS_4()).to.equal(15000n);
    expect(await emissions.overdriveBonusBps(1)).to.equal(5000n);
    expect(await emissions.overdriveBonusBps(2)).to.equal(7500n);
    expect(await emissions.overdriveBonusBps(3)).to.equal(10000n);
    expect(await emissions.overdriveBonusBps(4)).to.equal(15000n);
    expect(await emissions.OVERDRIVE_BASE_COST()).to.equal(await staking.OVERDRIVE_BASE_COST());
    expect(await emissions.COMMON_DAILY_RATE()).to.equal(E(60));
    expect(await emissions.CLOCK_BONUS_BPS()).to.equal(5000n);
  });

  it("pulls the attempt cost from the Junkie Wallet into the Furnace", async function () {
    const wallet = await staking.getTBA(1);
    const holderBefore = await jrok.balanceOf(user1.address);
    const walletBefore = await jrok.balanceOf(wallet);
    const before = await jrok.balanceOf(furnace.address);
    await expect(staking.connect(user1).requestOverdriveUpgrade(1))
      .to.emit(staking, "OverdriveRequested")
      .withArgs(1, 1, E(48000), 9000);
    expect(await jrok.balanceOf(user1.address)).to.equal(holderBefore);
    expect((await jrok.balanceOf(furnace.address)) - before).to.equal(E(48000));
    expect(walletBefore - (await jrok.balanceOf(wallet))).to.be.closeTo(E(48000), E(1));
    expect(await staking.jrokBalanceSnapshot(1)).to.be.gte(E(25000));
    const hashBlock = await staking.overdriveRequestBlock(1);
    expect(hashBlock).to.equal(BigInt(await ethers.provider.getBlockNumber()) + 2n);
  });

  it("settles a win and a loss from the locked block hash", async function () {
    await staking.connect(user1).requestOverdriveUpgrade(1);
    const parked = await jrok.balanceOf(furnace.address);
    await expect(await settle(1, false)).to.emit(staking, "OverdriveSettled");
    expect(await staking.overdriveLevel(1)).to.equal(0n);
    expect(await staking.overdriveRequestBlock(1)).to.equal(0n);
    expect(await jrok.balanceOf(furnace.address)).to.equal(parked);
    expect(await staking.overdriveNonce()).to.equal(0n);

    await staking.connect(user1).requestOverdriveUpgrade(1);
    await expect(await settle(1, true)).to.emit(staking, "OverdriveSettled");
    expect(await staking.overdriveLevel(1)).to.equal(1n);
    expect(await staking.levelAura(1)).to.equal(0n);
    expect(await jrok.balanceOf(furnace.address)).to.equal(parked + E(48000));
    const q = await staking.getOverdriveQuote(1);
    expect(q.nextLevel).to.equal(2n);
    expect(q.cost).to.equal(E(96000));
    expect(q.successBps).to.equal(7000n);
    expect(q.multiplierBps).to.equal(7500n);
  });

  it("blocks a second request while one is pending", async function () {
    await staking.connect(user1).requestOverdriveUpgrade(1);
    await expect(staking.connect(user1).requestOverdriveUpgrade(1)).to.be.revertedWithCustomError(
      staking,
      "OverdrivePending"
    );
  });

  it("reverts a request at level 4", async function () {
    for (let i = 0; i < 4; i++) {
      await staking.connect(user1).requestOverdriveUpgrade(1);
      await settle(1, true);
    }
    expect(await staking.overdriveLevel(1)).to.equal(4n);
    const q = await staking.getOverdriveQuote(1);
    expect(q.level).to.equal(4n);
    expect(q.cost).to.equal(0n);
    expect(q.successBps).to.equal(0n);
    expect(q.multiplierBps).to.equal(15000n);
    await expect(staking.connect(user1).requestOverdriveUpgrade(1)).to.be.revertedWithCustomError(
      staking,
      "MaxOverdriveLevelReached"
    );
  });

  it("reverts when the snapshot is under 25_000", async function () {
    await nft.mintId(user1.address, 2);
    await junkieRegistry.setTokenRarity(2, 0);
    await jrok.mint(await staking.getTBA(2), E(24999));
    await nft.connect(user1).approve(await staking.getAddress(), 2);
    await staking.connect(user1).stake(2);
    expect(await staking.jrokBalanceSnapshot(2)).to.equal(E(24999));
    await expect(staking.connect(user1).requestOverdriveUpgrade(2)).to.be.revertedWithCustomError(
      staking,
      "SnapshotBelowTier"
    );
  });

  it("pays 2x before a level-1 settle and 2.5x after, with no other boosts", async function () {
    expect(await previewOneDay(1)).to.equal(E(120));
    await staking.connect(user1).claimRewards(1);
    await staking.connect(user1).requestOverdriveUpgrade(1);
    await settle(1, true);
    expect(await previewOneDay(1)).to.equal(E(150));
  });

  it("keeps one banked Common clock-in shift at +30 JROK after overdrive", async function () {
    await staking.connect(user1).requestOverdriveUpgrade(1);
    await settle(1, true);
    for (let i = 0; i < 7; i++) {
      await time.increase(24 * H);
      await staking.connect(user1).clockIn([1]);
    }
    expect(await staking.bonusShifts(1)).to.equal(1n);
    const info = await staking.stakes(user1.address, 1);
    const base = await emissions.previewRewards(user1.address, 1, info.lastClaimTime, info.stakedAt, 0);
    expect((await staking.calculateRewards(user1.address, 1)) - base).to.equal(E(30));
  });

  it("equips the new aura from level 2 and lets the staker switch unlocked ones", async function () {
    await staking.connect(user1).requestOverdriveUpgrade(1);
    await settle(1, true);
    expect(await staking.levelAura(1)).to.equal(0n);

    await staking.connect(user1).requestOverdriveUpgrade(1);
    await settle(1, true);
    expect(await staking.overdriveLevel(1)).to.equal(2n);
    expect(await staking.levelAura(1)).to.equal(1n);
    await expect(staking.connect(user1).setLevelAura(1, 2)).to.be.revertedWithCustomError(
      staking,
      "AuraNotUnlocked"
    );

    await staking.connect(user1).requestOverdriveUpgrade(1);
    await settle(1, true);
    expect(await staking.levelAura(1)).to.equal(2n);
    await staking.connect(user1).setLevelAura(1, 1);
    expect(await staking.levelAura(1)).to.equal(1n);

    await staking.connect(user1).requestOverdriveUpgrade(1);
    await settle(1, true);
    expect(await staking.overdriveLevel(1)).to.equal(4n);
    expect(await staking.levelAura(1)).to.equal(3n);
    await staking.connect(user1).setLevelAura(1, 1);
    await staking.connect(user1).setLevelAura(1, 2);
    await staking.connect(user1).setLevelAura(1, 3);
    expect(await staking.levelAura(1)).to.equal(3n);
    await expect(staking.connect(user2).setLevelAura(1, 1)).to.be.revertedWithCustomError(staking, "NotStaked");
  });

  it("resets level and aura on unstake and drops a pending roll", async function () {
    await staking.connect(user1).requestOverdriveUpgrade(1);
    await settle(1, true);
    await staking.connect(user1).requestOverdriveUpgrade(1);
    await settle(1, true);
    expect(await staking.levelAura(1)).to.equal(1n);

    await staking.connect(user1).requestOverdriveUpgrade(1);
    await staking.connect(user1).requestUnstake(1);
    await time.increase(72 * H);
    await staking.connect(user1).unstake(1);
    expect(await staking.overdriveLevel(1)).to.equal(0n);
    expect(await staking.levelAura(1)).to.equal(0n);
    expect(await staking.overdriveRequestBlock(1)).to.equal(0n);
    await expect(staking.connect(user2).settleOverdriveUpgrade(1)).to.be.revertedWithCustomError(
      staking,
      "NoOverdriveRequest"
    );
  });

  it("lets anyone settle the locked roll", async function () {
    await staking.connect(user1).requestOverdriveUpgrade(1);
    await mineHashBlock(1, true);
    await staking.connect(user2).settleOverdriveUpgrade(1);
    expect(await staking.overdriveLevel(1)).to.equal(1n);
  });

  it("settles a paid roll while the contract is paused", async function () {
    await staking.connect(user1).requestOverdriveUpgrade(1);
    await staking.pause();
    await mineHashBlock(1, true);
    await staking.connect(user2).settleOverdriveUpgrade(1);
    expect(await staking.overdriveLevel(1)).to.equal(1n);
    expect(await staking.overdriveRequestBlock(1)).to.equal(0n);
  });

  it("settles a ripe attempt inside claim", async function () {
    await staking.connect(user1).claimRewards(1);
    await staking.connect(user1).requestOverdriveUpgrade(1);
    await mineHashBlock(1, true);
    await staking.connect(user1).claimRewards(1);
    expect(await staking.overdriveLevel(1)).to.equal(1n);
    expect(await staking.overdriveRequestBlock(1)).to.equal(0n);
    expect(await previewOneDay(1)).to.equal(E(150));
  });

  it("a level won late does not pay the window behind it", async function () {
    const wallet = await staking.getTBA(1);
    const before = await jrok.balanceOf(wallet);
    await time.increase(10 * DAY);
    await staking.connect(user1).requestOverdriveUpgrade(1);
    // The request claims the open window, then pulls 48,000. Net change is rewards minus that cost.
    const net = (await jrok.balanceOf(wallet)) - before;
    const cooked = net + E(48000);
    expect(cooked).to.be.gte(E(1200));
    expect(cooked).to.be.lt(E(1201));
    await settle(1, true);
    await staking.connect(user1).claimRewards(1);
  });

  it("treats a roll older than 256 blocks as a loss", async function () {
    await staking.connect(user1).requestOverdriveUpgrade(1);
    await network.provider.send("hardhat_mine", ["0x120"]);
    await staking.connect(user2).settleOverdriveUpgrade(1);
    expect(await staking.overdriveLevel(1)).to.equal(0n);
    expect(await staking.overdriveRequestBlock(1)).to.equal(0n);
  });

  it("scales rush unstake by rarity weight and the live stash tier", async function () {
    expect(await staking.rushUnstakeCost(1)).to.equal(E(5000));
    await junkieRegistry.setTokenRarity(1, 3);
    expect(await staking.rushUnstakeCost(1)).to.equal(E(50000));
  });

  it("charges a Mythic 10× the Common attempt", async function () {
    await junkieRegistry.setTokenRarity(1, 3);
    const q = await staking.getOverdriveQuote(1);
    expect(q.cost).to.equal(E(480000));
    await jrok.mint(await staking.getTBA(1), E(480000));
    const before = await jrok.balanceOf(furnace.address);
    await staking.connect(user1).requestOverdriveUpgrade(1);
    expect((await jrok.balanceOf(furnace.address)) - before).to.equal(E(480000));
  });
});
