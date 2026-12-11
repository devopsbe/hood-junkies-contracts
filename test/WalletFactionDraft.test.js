const { expect } = require("chai");
const { ethers, upgrades } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");

const E = (n) => ethers.parseEther(String(n));
const DAY = 24 * 3600;

describe("Clique draft from the Junkie Wallet", function () {
  let staking, emissions, jrok, nft, junkieRegistry;
  let owner, user1, user2, furnace;

  async function trap(tokenId, user, stash) {
    await junkieRegistry.setTokenRarity(tokenId, 0);
    await nft.mintId(user.address, tokenId);
    if (stash > 0) await jrok.mint(await staking.getTBA(tokenId), E(stash));
    await nft.connect(user).approve(await staking.getAddress(), tokenId);
    await staking.connect(user).stake(tokenId);
  }

  beforeEach(async function () {
    [owner, user1, user2, furnace] = await ethers.getSigners();

    nft = await (await ethers.getContractFactory("MockERC721")).deploy();
    jrok = await upgrades.deployProxy(await ethers.getContractFactory("JROKToken"), [owner.address], { kind: "uups" });
    junkieRegistry = await upgrades.deployProxy(
      await ethers.getContractFactory("JunkieRegistry"),
      [owner.address, await nft.getAddress()],
      { kind: "uups" }
    );
    emissions = await upgrades.deployProxy(await ethers.getContractFactory("EmissionsManager"), [owner.address], {
      kind: "uups",
    });
    const registry = await (await ethers.getContractFactory("ERC6551Registry")).deploy();
    const walletImpl = await (await ethers.getContractFactory("JunkieWallet")).deploy();
    staking = await upgrades.deployProxy(
      await ethers.getContractFactory("Staking"),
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

    await registry.setStakingManager(await staking.getAddress());
    await emissions.setStaking(await staking.getAddress());
    await emissions.setRegistry(await junkieRegistry.getAddress());
    await emissions.setJrokToken(await jrok.getAddress());
    await jrok.grantRole(await jrok.MINTER_ROLE(), await emissions.getAddress());
    await jrok.grantRole(await jrok.MINTER_ROLE(), owner.address);
    await staking.setFurnace(furnace.address);
    await junkieRegistry.setStakingContract(await staking.getAddress());
    await junkieRegistry.setJrokToken(await jrok.getAddress());
    await junkieRegistry.setFurnace(furnace.address);
    await staking.startStaking();
    await jrok.setMover(await staking.getAddress());

    await trap(1, user1, 10000);
  });

  it("pays 2,000 from the Junkie Wallet to the Furnace, not the holder", async function () {
    const wallet = await staking.getTBA(1);
    const holderBefore = await jrok.balanceOf(user1.address);
    const furnaceBefore = await jrok.balanceOf(furnace.address);

    await expect(staking.connect(user1).draftFactionFromWallet(1, 1))
      .to.emit(junkieRegistry, "FactionDrafted")
      .withArgs(1, 1, 1, E(2000));

    expect(await jrok.balanceOf(user1.address)).to.equal(holderBefore);
    expect((await jrok.balanceOf(furnace.address)) - furnaceBefore).to.equal(E(2000));
    const info = await junkieRegistry.getFactionInfo(1);
    expect(info.faction).to.equal(1n);
    expect(info.nextSwitchCost).to.equal(E(4000));
    expect(info.draftedAt).to.be.gt(0n);
    expect(await staking.jrokBalanceSnapshot(1)).to.equal(await jrok.balanceOf(wallet));
  });

  it("claims the open window into the wallet first, then charges the doubled switch", async function () {
    const wallet = await staking.getTBA(1);
    await staking.connect(user1).draftFactionFromWallet(1, 0);
    await time.increase(DAY);
    const before = await jrok.balanceOf(wallet);
    const tx = await staking.connect(user1).draftFactionFromWallet(1, 2);
    await expect(tx).to.emit(junkieRegistry, "FactionDrafted").withArgs(1, 2, 2, E(4000));
    await expect(tx).to.emit(staking, "RewardsClaimed");
    expect(await jrok.balanceOf(wallet)).to.be.gt(before - E(4000));
  });

  it("rejects a stranger, a short wallet, a repeat clique, and direct registry calls", async function () {
    await expect(staking.connect(user2).draftFactionFromWallet(1, 1)).to.be.revertedWithCustomError(staking, "NotStaked");

    await trap(2, user2, 0);
    await expect(staking.connect(user2).draftFactionFromWallet(2, 1)).to.be.revertedWithCustomError(staking, "StashTooLow");

    await staking.connect(user1).draftFactionFromWallet(1, 1);
    await expect(staking.connect(user1).draftFactionFromWallet(1, 1)).to.be.revertedWithCustomError(
      junkieRegistry,
      "AlreadyInFaction"
    );

    await expect(junkieRegistry.connect(user1).draftFactionForStaker(1, 2, user1.address)).to.be.revertedWithCustomError(
      junkieRegistry,
      "NotStakingContract"
    );
  });

  it("blocks a draft while the pull-out is pending", async function () {
    await staking.connect(user1).requestUnstake(1);
    await expect(staking.connect(user1).draftFactionFromWallet(1, 1)).to.be.revertedWithCustomError(
      staking,
      "UnstakePending"
    );
  });
});
