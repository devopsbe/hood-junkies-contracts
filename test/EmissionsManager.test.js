const { expect } = require("chai");
const { ethers, upgrades } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");

describe("EmissionsManager", function () {
  let emissions, registry, stakingMock, jrok, nft;
  let owner;

  beforeEach(async function () {
    [owner] = await ethers.getSigners();

    const MockERC721 = await ethers.getContractFactory("MockERC721");
    nft = await MockERC721.deploy();
    await nft.waitForDeployment();

    const JunkieRegistry = await ethers.getContractFactory("JunkieRegistry");
    registry = await upgrades.deployProxy(
      JunkieRegistry,
      [owner.address, await nft.getAddress()],
      { initializer: "initialize", kind: "uups" }
    );
    await registry.waitForDeployment();

    const JROKToken = await ethers.getContractFactory("JROKToken");
    jrok = await upgrades.deployProxy(JROKToken, [owner.address], {
      initializer: "initialize",
      kind: "uups",
    });
    await jrok.waitForDeployment();

    // Minimal mock staking via Solidity-free ethers Contract — use EmissionsManager wiring with a deployable stub
    const MockStaking = await ethers.getContractFactory("MockStakingForEmissions");
    stakingMock = await MockStaking.deploy();
    await stakingMock.waitForDeployment();

    const EmissionsManager = await ethers.getContractFactory("EmissionsManager");
    emissions = await upgrades.deployProxy(EmissionsManager, [owner.address], {
      initializer: "initialize",
      kind: "uups",
    });
    await emissions.waitForDeployment();

    await emissions.setRegistry(await registry.getAddress());
    await emissions.setStaking(await stakingMock.getAddress());
    await emissions.setJrokToken(await jrok.getAddress());
    await registry.setTokenRarity(1, 0); // COMMON
    await stakingMock.setStakingStartTime(await time.latest());
  });

  it("exposes TOKENOMICS daily rates", async function () {
    expect(await emissions.COMMON_DAILY_RATE()).to.equal(ethers.parseEther("60"));
    expect(await emissions.UNCOMMON_DAILY_RATE()).to.equal(ethers.parseEther("120"));
    expect(await emissions.RARE_DAILY_RATE()).to.equal(ethers.parseEther("240"));
    expect(await emissions.MYTHIC_DAILY_RATE()).to.equal(ethers.parseEther("600"));
  });

  it("previewRewards accrues common rate over 1 day", async function () {
    const lastClaim = await time.latest();
    await time.increase(24 * 3600);
    const rewards = await emissions.previewRewards(
      owner.address,
      1,
      lastClaim,
      lastClaim,
      0
    );
    expect(rewards).to.equal(ethers.parseEther("60"));
  });

  it("previewRewards applies OG Boon multiplier", async function () {
    await stakingMock.setOgBoonBps(25_000); // Diamond 2.5×
    const lastClaim = await time.latest();
    await time.increase(24 * 3600);
    const rewards = await emissions.previewRewards(
      owner.address,
      1,
      lastClaim,
      lastClaim,
      0
    );
    expect(rewards).to.equal(ethers.parseEther("150"));
  });

  it("previewRewards reads the JROK snapshot, not a live balance", async function () {
    await stakingMock.setJrokBalanceSnapshot(1, ethers.parseEther("25000")); // tier 4 → 2×
    const lastClaim = await time.latest();
    await time.increase(24 * 3600);
    const rewards = await emissions.previewRewards(owner.address, 1, lastClaim, lastClaim, 0);
    expect(rewards).to.equal(ethers.parseEther("120"));
  });

  it("splits a claim across a halving boundary", async function () {
    // Boundary lands 12h after lastClaim: 12h at 60/day + 12h at 30/day = 45
    const now = await time.latest();
    await stakingMock.setStakingStartTime(now - (365 * 24 * 3600 - 12 * 3600));
    const lastClaim = await time.latest();
    await time.increase(24 * 3600);
    const rewards = await emissions.previewRewards(owner.address, 1, lastClaim, lastClaim, 0);
    expect(rewards).to.be.closeTo(ethers.parseEther("45"), ethers.parseEther("0.01"));
  });

  it("exposes 2000 JROK faction draft base cost", async function () {
    expect(await emissions.FACTION_DRAFT_BASE_COST()).to.equal(ethers.parseEther("2000"));
  });

  it("caps NFT booster bps at 4000", async function () {
    await stakingMock.setNftBoosterBps(9_999);
    expect(await emissions.getNftBoosterBps(1)).to.equal(4_000n);
  });

  it("multiplies a 2× stash by both pipes after the cap", async function () {
    await stakingMock.setOgBoonBps(43_750); // both pipes, 4.375×
    await stakingMock.setJrokBalanceSnapshot(1, ethers.parseEther("25000")); // 2×
    // 60 × 2 × 4.375 = 525. The 2× stash is under the cap, so the pipe is not clipped.
    expect(await emissions.boostedDailyRate(1, 0)).to.equal(ethers.parseEther("525"));
  });

  it("multiplies a stack already on the 3× cap by the pipe", async function () {
    await stakingMock.setOgBoonBps(43_750);
    await stakingMock.setJrokBalanceSnapshot(1, ethers.parseEther("25000")); // 2×
    const year = 365 * 24 * 3600; // time-hold 2×, so 2 × 2 clips to 3
    // 60 × 3 × 4.375 = 787.5. The NFT boost is still 0.
    expect(await emissions.boostedDailyRate(1, year)).to.equal(ethers.parseEther("787.5"));
  });

  it("multiplies a capped stack by the partner NFT boost", async function () {
    await stakingMock.setJrokBalanceSnapshot(1, ethers.parseEther("25000")); // 2×
    await stakingMock.setNftBoosterBps(4_000); // +40%, after the clip
    await stakingMock.setErc20BoosterBps(1_500); // +15%, inside the clip
    const year = 365 * 24 * 3600; // 2 × 2 × 1.15 clips to 3, then × 1.4 = 4.2
    expect(await emissions.boostedDailyRate(1, year)).to.equal(ethers.parseEther("252"));
  });

  it("multiplies a capped stack by both pipes and the NFT boost", async function () {
    await stakingMock.setOgBoonBps(43_750);
    await stakingMock.setJrokBalanceSnapshot(1, ethers.parseEther("25000"));
    await stakingMock.setNftBoosterBps(4_000);
    const year = 365 * 24 * 3600; // 3 × 4.375 × 1.4 = 18.375
    expect(await emissions.boostedDailyRate(1, year)).to.equal(ethers.parseEther("1102.5"));
  });

  it("clips a no-pipe stack at 3× base", async function () {
    await stakingMock.setJrokBalanceSnapshot(1, ethers.parseEther("25000")); // 2×
    await stakingMock.setErc20BoosterBps(1_500); // +15%
    const year = 365 * 24 * 3600; // 2 × 2 × 1.15 = 4.6, clipped to 180
    expect(await emissions.boostedDailyRate(1, year)).to.equal(ethers.parseEther("180"));
  });

  it("sets staking and registry once", async function () {
    await expect(emissions.setStaking(await stakingMock.getAddress())).to.be.revertedWithCustomError(
      emissions,
      "AlreadySet"
    );
    await expect(emissions.setRegistry(await registry.getAddress())).to.be.revertedWithCustomError(
      emissions,
      "AlreadySet"
    );
  });

  describe("governor", function () {
    beforeEach(async function () {
      await emissions.grantRole(await emissions.GOVERNOR_ROLE(), owner.address);
    });

    it("only GOVERNOR_ROLE can stamp; clamps to [25%, 100%]", async function () {
      const [, stranger] = await ethers.getSigners();
      await expect(emissions.connect(stranger).stampGovernor(5_000)).to.be.reverted;
      await emissions.stampGovernor(500);
      expect(await emissions.currentGovernorBps()).to.equal(2_500n);
      await emissions.stampGovernor(15_000);
      expect(await emissions.currentGovernorBps()).to.equal(10_000n);
    });

    it("pays each second at the governor level in force then, not at claim time", async function () {
      const lastClaim = await time.latest();
      await time.increase(12 * 3600 - 1);
      await emissions.stampGovernor(5_000); // lands at lastClaim + 12h
      await time.increase(12 * 3600 - 1);
      await emissions.stampGovernor(10_000); // price recovers just before the claim
      // 12h at 100% + 12h at 50% = 45, not 60
      const rewards = await emissions.previewRewards(owner.address, 1, lastClaim, lastClaim, 0);
      expect(rewards).to.be.closeTo(ethers.parseEther("45"), ethers.parseEther("0.01"));
    });
  });
});
