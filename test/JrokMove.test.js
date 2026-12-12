const { expect } = require("chai");
const { ethers, upgrades, network } = require("hardhat");

const E = (n) => ethers.parseEther(String(n));

describe("JROK move between Junkie Wallets", function () {
  let staking, jrok, nft, junkieRegistry;
  let owner, user1, user2, furnace;

  beforeEach(async function () {
    [owner, user1, user2, furnace] = await ethers.getSigners();

    const MockERC721 = await ethers.getContractFactory("MockERC721");
    nft = await MockERC721.deploy();

    const JROKToken = await ethers.getContractFactory("JROKToken");
    jrok = await upgrades.deployProxy(JROKToken, [owner.address], { initializer: "initialize", kind: "uups" });

    const JunkieRegistry = await ethers.getContractFactory("JunkieRegistry");
    junkieRegistry = await upgrades.deployProxy(JunkieRegistry, [owner.address, await nft.getAddress()], {
      initializer: "initialize",
      kind: "uups",
    });

    const EmissionsManager = await ethers.getContractFactory("EmissionsManager");
    const emissions = await upgrades.deployProxy(EmissionsManager, [owner.address], {
      initializer: "initialize",
      kind: "uups",
    });

    const registry = await (await ethers.getContractFactory("ERC6551Registry")).deploy();
    const walletImpl = await (await ethers.getContractFactory("JunkieWallet")).deploy();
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
    await jrok.setMover(await staking.getAddress());
    await staking.startStaking();

    await junkieRegistry.setTokenRarity(1, 0);
    await junkieRegistry.setTokenRarity(2, 0);
    await nft.mintId(user1.address, 1);
    await nft.mintId(user1.address, 2);
    await jrok.mint(await staking.getTBA(1), E(100));
    await jrok.mint(await staking.getTBA(2), E(10));
    await nft.connect(user1).approve(await staking.getAddress(), 1);
    await nft.connect(user1).approve(await staking.getAddress(), 2);
    await staking.connect(user1).stake(1);
    await staking.connect(user1).stake(2);
  });

  it("moves between the same holder's trapped Junkies with no fee", async function () {
    const from = await staking.getTBA(1);
    const to = await staking.getTBA(2);
    const furnaceBefore = await jrok.balanceOf(furnace.address);
    await staking.connect(user1).transferJrokToJunkie(1, 2, E(40));
    const fromBal = await jrok.balanceOf(from);
    const toBal = await jrok.balanceOf(to);
    expect(fromBal).to.be.closeTo(E(60), E(1));
    expect(toBal).to.be.closeTo(E(50), E(1));
    expect(await staking.jrokBalanceSnapshot(1)).to.equal(fromBal);
    expect(await staking.jrokBalanceSnapshot(2)).to.equal(toBal);
    expect(await jrok.balanceOf(furnace.address)).to.equal(furnaceBefore);
    expect(await staking.isJrokUnlocked(1)).to.equal(false);
    await expect(
      staking.connect(user1).withdrawTBAForStaker(1, await jrok.getAddress(), user1.address, E(1))
    ).to.be.revertedWithCustomError(await ethers.getContractAt("JunkieWallet", from), "StillLocked");
  });

  it("keeps locked JROK out of a Junkie that unlocks sooner", async function () {
    const DAY = 24 * 3600;
    await network.provider.send("evm_increaseTime", [31 * DAY]);
    await network.provider.send("evm_mine");
    expect(await staking.isJrokUnlocked(1)).to.equal(true);

    await junkieRegistry.setTokenRarity(5, 0);
    await nft.mintId(user1.address, 5);
    await jrok.mint(await staking.getTBA(5), E(50));
    await nft.connect(user1).approve(await staking.getAddress(), 5);
    await staking.connect(user1).stake(5);
    expect(await staking.isJrokUnlocked(5)).to.equal(false);

    await expect(staking.connect(user1).transferJrokToJunkie(5, 1, E(10))).to.be.revertedWithCustomError(
      staking,
      "JrokStillLocked"
    );
    await staking.connect(user1).transferJrokToJunkie(1, 5, E(10));

    await network.provider.send("evm_increaseTime", [31 * DAY]);
    await network.provider.send("evm_mine");
    await staking.connect(user1).transferJrokToJunkie(5, 1, E(10));
  });

  it("reverts for the wrong holder, an unstaked wallet, a pending unstake, itself, and zero", async function () {
    await nft.mintId(user2.address, 3);
    await junkieRegistry.setTokenRarity(3, 0);
    await jrok.mint(await staking.getTBA(3), E(5));
    await nft.connect(user2).approve(await staking.getAddress(), 3);
    await staking.connect(user2).stake(3);
    await expect(staking.connect(user1).transferJrokToJunkie(1, 3, E(1))).to.be.revertedWithCustomError(
      staking,
      "NotStaked"
    );

    await nft.mintId(user1.address, 4);
    await expect(staking.connect(user1).transferJrokToJunkie(1, 4, E(1))).to.be.revertedWithCustomError(
      staking,
      "NotStaked"
    );
    await staking.connect(user1).requestUnstake(2);
    await expect(staking.connect(user1).transferJrokToJunkie(1, 2, E(1))).to.be.revertedWithCustomError(
      staking,
      "UnstakePending"
    );
    await expect(staking.connect(user1).transferJrokToJunkie(1, 1, E(1))).to.be.revertedWithCustomError(
      staking,
      "SameJunkie"
    );
    await expect(staking.connect(user1).transferJrokToJunkie(1, 2, 0)).to.be.revertedWithCustomError(
      staking,
      "ZeroAmount"
    );
  });

  it("refuses an outside address and the Furnace as the source", async function () {
    const stakingAddr = await staking.getAddress();
    await network.provider.send("hardhat_setBalance", [stakingAddr, "0x3635C9ADC5DEA00000"]);
    await network.provider.send("hardhat_impersonateAccount", [stakingAddr]);
    const asStaking = await ethers.getSigner(stakingAddr);
    const from = await staking.getTBA(1);
    await expect(jrok.connect(asStaking).moveBetween(from, user1.address, E(1))).to.be.revertedWithCustomError(
      jrok,
      "MoveNotAllowed"
    );
    await expect(
      jrok.connect(asStaking).moveBetween(furnace.address, from, E(1))
    ).to.be.revertedWithCustomError(jrok, "MoveNotAllowed");
    const dead = "0x000000000000000000000000000000000000dEaD";
    const before = await jrok.balanceOf(dead);
    await jrok.connect(asStaking).moveBetween(from, dead, E(1));
    expect(await jrok.balanceOf(dead)).to.equal(before + E(1));
    await network.provider.send("hardhat_stopImpersonatingAccount", [stakingAddr]);
  });

  it("sets the mover once", async function () {
    await expect(jrok.setMover(await staking.getAddress())).to.be.revertedWithCustomError(jrok, "MoverAlreadySet");
    const fresh = await upgrades.deployProxy(await ethers.getContractFactory("JROKToken"), [owner.address], {
      initializer: "initialize",
      kind: "uups",
    });
    await expect(fresh.setMover(ethers.ZeroAddress)).to.be.revertedWithCustomError(fresh, "ZeroAddress");
  });
});
