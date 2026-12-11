const { expect } = require("chai");
const { ethers, upgrades } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");

describe("Staking boosters + OG Boon + ERC-1155", function () {
  let staking, emissions, registry, junkieRegistry, jrok, nft, walletImpl, pipes;
  let owner, user1;

  beforeEach(async function () {
    [owner, user1] = await ethers.getSigners();

    const MockERC721 = await ethers.getContractFactory("MockERC721");
    nft = await MockERC721.deploy();
    await nft.waitForDeployment();

    const JROKToken = await ethers.getContractFactory("JROKToken");
    jrok = await upgrades.deployProxy(JROKToken, [owner.address], {
      initializer: "initialize",
      kind: "uups",
    });
    await jrok.waitForDeployment();

    const JunkieRegistry = await ethers.getContractFactory("JunkieRegistry");
    junkieRegistry = await upgrades.deployProxy(
      JunkieRegistry,
      [owner.address, await nft.getAddress()],
      { initializer: "initialize", kind: "uups" }
    );
    await junkieRegistry.waitForDeployment();

    const EmissionsManager = await ethers.getContractFactory("EmissionsManager");
    emissions = await upgrades.deployProxy(EmissionsManager, [owner.address], {
      initializer: "initialize",
      kind: "uups",
    });
    await emissions.waitForDeployment();

    const ERC6551Registry = await ethers.getContractFactory("ERC6551Registry");
    registry = await ERC6551Registry.deploy();
    await registry.waitForDeployment();

    const JunkieWallet = await ethers.getContractFactory("JunkieWallet");
    walletImpl = await JunkieWallet.deploy();
    await walletImpl.waitForDeployment();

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
    await staking.waitForDeployment();

    await registry.setStakingManager(await staking.getAddress());
    await emissions.setStaking(await staking.getAddress());
    await emissions.setRegistry(await junkieRegistry.getAddress());
    await emissions.setJrokToken(await jrok.getAddress());
    await jrok.grantRole(await jrok.MINTER_ROLE(), await emissions.getAddress());

    const MockERC1155 = await ethers.getContractFactory("MockERC1155");
    pipes = await MockERC1155.deploy();
    await pipes.waitForDeployment();
    await staking.setOgPipes(await pipes.getAddress());

    await junkieRegistry.setTokenRarity(1, 0); // COMMON
    await nft.mintId(user1.address, 1);
    await staking.startStaking();
  });

  async function stakeAndGetWallet() {
    await nft.connect(user1).approve(await staking.getAddress(), 1);
    await staking.connect(user1).stake(1);
    return staking.tokenBoundAccounts(1);
  }

  it("locks Pipes in the TBA while trapped; frees them after unstake", async function () {
    const wallet = await stakeAndGetWallet();
    const pipesAddr = await pipes.getAddress();

    await pipes.mint(user1.address, 1, 2);
    await pipes.connect(user1).safeTransferFrom(user1.address, wallet, 1, 2, "0x");
    expect(await pipes.balanceOf(wallet, 1)).to.equal(2n);
    expect(await staking.isBoosterAsset(pipesAddr)).to.equal(true);

    // No booster rotation: pipes cannot leave while the Junkie is staked
    await expect(
      staking.connect(user1).withdrawTBA1155ForStaker(1, pipesAddr, user1.address, 1, 1, "0x")
    ).to.be.revertedWithCustomError(walletImpl, "BoosterLocked");

    await staking.connect(user1).requestUnstake(1);
    await time.increase(72 * 3600);
    await staking.connect(user1).unstake(1);

    // Untrapped: owner moves pipes freely through the wallet
    const tba = await ethers.getContractAt("JunkieWallet", wallet);
    await tba.connect(user1).withdrawERC1155(pipesAddr, user1.address, 1, 1, "0x");
    expect(await pipes.balanceOf(wallet, 1)).to.equal(1n);
    expect(await pipes.balanceOf(user1.address, 1)).to.equal(1n);
  });

  it("counts 8 NFT booster slots up to 4000 bps", async function () {
    const wallet = await staking.getTBA(1); // loaded before the stake, so the stake snapshot sees them
    const collections = [];
    for (let i = 0; i < 8; i++) {
      const MockERC721 = await ethers.getContractFactory("MockERC721");
      const c = await MockERC721.deploy();
      await c.waitForDeployment();
      collections.push(c);
      await staking.setNftBooster(i, await c.getAddress(), true);
      await c.mintId(wallet, 1);
    }

    const slot7 = await staking.nftBoosterAt(7);
    expect(slot7.collection).to.equal(await collections[7].getAddress());
    expect(slot7.active).to.equal(true);

    await stakeAndGetWallet();
    expect(await staking.getNftBoosterBps(1)).to.equal(4000n);
  });

  it("applies OG Boon from the next claim: gold / diamond / both stack / extras ignored", async function () {
    const wallet = await stakeAndGetWallet();
    expect(await staking.getOgBoonBps(1)).to.equal(10_000n);

    await pipes.mint(wallet, 2, 1); // Gold
    expect(await staking.liveOgBoonBps(1)).to.equal(17_500n);
    expect(await staking.getOgBoonBps(1)).to.equal(10_000n); // not paid until a claim snapshots it
    await staking.connect(user1).claimRewards(1);
    expect(await staking.getOgBoonBps(1)).to.equal(17_500n);

    await pipes.mint(wallet, 1, 1); // Diamond
    await staking.connect(user1).claimRewards(1);
    expect(await staking.getOgBoonBps(1)).to.equal(43_750n); // 2.5 × 1.75

    await pipes.mint(wallet, 1, 5); // extra Diamond copies
    await staking.connect(user1).claimRewards(1);
    expect(await staking.getOgBoonBps(1)).to.equal(43_750n);
  });

  it("multiplies previewRewards by OG Boon", async function () {
    await pipes.mint(await staking.getTBA(1), 1, 1); // Diamond 2.5×, in the wallet at stake time
    await stakeAndGetWallet();

    const lastClaim = (await staking.stakes(user1.address, 1)).lastClaimTime;
    await time.increase(24 * 3600);

    const rewards = await emissions.previewRewards(
      user1.address,
      1,
      lastClaim,
      lastClaim,
      0
    );
    // 60 × 2.5 = 150
    expect(rewards).to.be.gte(ethers.parseEther("150"));
    expect(rewards).to.be.lt(ethers.parseEther("151"));
  });

  it("both pipes (4.375×) pay above the 3× stack cap", async function () {
    const wallet = await staking.getTBA(1);
    await pipes.mint(wallet, 1, 1);
    await pipes.mint(wallet, 2, 1);
    await stakeAndGetWallet();

    const lastClaim = (await staking.stakes(user1.address, 1)).lastClaimTime;
    await time.increase(24 * 3600);

    const rewards = await emissions.previewRewards(
      user1.address,
      1,
      lastClaim,
      lastClaim,
      0
    );
    // 60 × 4.375 = 262.5. The pipe multiplies after the 3× clip.
    expect(rewards).to.be.gte(ethers.parseEther("262.5"));
    expect(rewards).to.be.lt(ethers.parseEther("263.5"));
  });
});
