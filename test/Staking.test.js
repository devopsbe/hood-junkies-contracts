const { expect } = require("chai");
const { ethers, upgrades } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");

describe("Staking", function () {
  let staking, emissions, registry, junkieRegistry, jrok, nft, walletImpl;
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

    await junkieRegistry.setTokenRarity(1, 0); // COMMON
    await nft.mintId(user1.address, 1);
    await staking.startStaking();
  });

  it("stakes NFT and claims rewards to Junkie Wallet", async function () {
    await nft.connect(user1).approve(await staking.getAddress(), 1);
    await staking.connect(user1).stake(1);

    const stake = await staking.stakes(user1.address, 1);
    expect(stake.isStaked).to.equal(true);
    expect(await nft.ownerOf(1)).to.equal(await staking.getAddress());

    const wallet = await staking.tokenBoundAccounts(1);
    expect(wallet).to.not.equal(ethers.ZeroAddress);

    await time.increase(24 * 3600);
    await staking.connect(user1).claimRewards(1);

    // COMMON ~60/day; allow small overshoot from mine timing
    const bal = await jrok.balanceOf(wallet);
    expect(bal).to.be.gte(ethers.parseEther("60"));
    expect(bal).to.be.lt(ethers.parseEther("61"));
  });

  it("fails closed: JROK cannot leave the wallet when no Furnace is set", async function () {
    await nft.connect(user1).approve(await staking.getAddress(), 1);
    await staking.connect(user1).stake(1);
    await time.increase(31 * 24 * 3600);
    await staking.connect(user1).claimRewards(1);

    expect(await staking.furnace()).to.equal(ethers.ZeroAddress);
    await expect(
      staking.connect(user1).withdrawTBAForStaker(1, await jrok.getAddress(), user1.address, 1n)
    ).to.be.revertedWithCustomError(walletImpl, "FurnaceNotSet");
  });

  it("reverts wallet creation before the staking manager is set", async function () {
    const ERC6551Registry = await ethers.getContractFactory("ERC6551Registry");
    const fresh = await ERC6551Registry.deploy();
    await expect(
      fresh.createAccount(await walletImpl.getAddress(), 4663, await nft.getAddress(), 1, 0, "0x")
    ).to.be.revertedWithCustomError(fresh, "NotStakingManager");
  });

  it("pause blocks a new claim and a new unstake request, and unstake still finishes", async function () {
    await nft.connect(user1).approve(await staking.getAddress(), 1);
    await staking.connect(user1).stake(1);
    await staking.connect(user1).requestUnstake(1);
    await staking.pause();

    await expect(staking.connect(user1).claimRewards(1)).to.be.revertedWithCustomError(
      staking,
      "EnforcedPause"
    );
    await expect(staking.connect(user1).requestUnstake(1)).to.be.revertedWithCustomError(
      staking,
      "EnforcedPause"
    );
    await nft.mintId(user1.address, 2);
    await junkieRegistry.setTokenRarity(2, 0);
    await nft.connect(user1).approve(await staking.getAddress(), 2);
    await expect(staking.connect(user1).stake(2)).to.be.revertedWithCustomError(staking, "EnforcedPause");

    await time.increase(72 * 3600 + 1);
    await staking.connect(user1).unstake(1);
    expect(await nft.ownerOf(1)).to.equal(user1.address);
  });
});
