const { expect } = require("chai");
const { ethers } = require("hardhat");
const { time, loadFixture } = require("@nomicfoundation/hardhat-network-helpers");
const { deployStack } = require("./helpers/stack");

const DAY = 24 * 3600;
const E = (n) => ethers.parseEther(String(n));

// Each test asserts the safe behaviour for one audit finding (F-number from the hardening plan).
describe("Hardening: wallet, staking, token, splitter", function () {
  let s;

  beforeEach(async function () {
    s = await loadFixture(deployStack);
  });

  async function walletBeforeStake(tokenId) {
    await s.staking.getOrCreateTBA(tokenId);
    return ethers.getContractAt("JunkieWallet", await s.staking.tokenBoundAccounts(tokenId));
  }

  it("F1: the wallet refuses to hand out approvals", async function () {
    const { pipes, jrok, user1, walletImpl, deploy } = s;
    const tba = await walletBeforeStake(1);
    const token = await deploy("MockERC20");

    const approveAll = pipes.interface.encodeFunctionData("setApprovalForAll", [user1.address, true]);
    await expect(tba.connect(user1).execute(await pipes.getAddress(), 0, approveAll))
      .to.be.revertedWithCustomError(walletImpl, "ApprovalBlocked");
    const approve = jrok.interface.encodeFunctionData("approve", [user1.address, 1n]);
    await expect(tba.connect(user1).execute(await token.getAddress(), 0, approve))
      .to.be.revertedWithCustomError(walletImpl, "ApprovalBlocked");
  });

  it("F1: an operator approved before the stake cannot pull a pipe out of a staked wallet", async function () {
    const { pipes, user1, stake } = s;
    const pre = await walletBeforeStake(1);
    const approveAll = pipes.interface.encodeFunctionData("setApprovalForAll", [user1.address, true]);
    await pre.connect(user1).execute(await pipes.getAddress(), 0, approveAll).catch(() => {});

    const tba = await stake(1);
    const wallet = await tba.getAddress();
    await pipes.mint(wallet, 1, 1);
    await expect(pipes.connect(user1).safeTransferFrom(wallet, user1.address, 1, 1, "0x")).to.be.reverted;
    expect(await pipes.balanceOf(wallet, 1)).to.equal(1n);
  });

  it("F1: a pipe dropped in before a claim does not boost the window behind it", async function () {
    const { staking, pipes, jrok, user1, stake } = s;
    const wallet = await (await stake(1)).getAddress();
    await time.increase(30 * DAY);
    await pipes.mint(wallet, 1, 1); // Diamond, 2.5×

    expect(await staking.liveOgBoonBps(1)).to.equal(25_000n);
    expect(await staking.getOgBoonBps(1)).to.equal(10_000n);
    await staking.connect(user1).claimRewards(1);
    const first = await jrok.balanceOf(wallet);
    expect(first).to.be.gte(E(1800)); // 30 days × 60, not × 2.5
    expect(first).to.be.lt(E(1801));

    // The pipe counts from this claim on: 60 × 2.5 × 1.1 (stash tier 1 after 1,800 JROK)
    expect(await staking.getOgBoonBps(1)).to.equal(25_000n);
    await time.increase(DAY);
    await staking.connect(user1).claimRewards(1);
    const second = (await jrok.balanceOf(wallet)) - first;
    expect(second).to.be.gte(E(165));
    expect(second).to.be.lt(E(166));
  });

  it("F1: a booster that stops qualifying stops paying at once", async function () {
    const { staking, stake, deploy } = s;
    const tba = await walletBeforeStake(1);
    const partner = await deploy("MockERC721");
    await staking.setNftBooster(0, await partner.getAddress(), true);
    await partner.mintId(await tba.getAddress(), 7);

    await stake(1);
    expect(await staking.getNftBoosterBps(1)).to.equal(500n);
    await staking.setNftBooster(0, await partner.getAddress(), false);
    expect(await staking.getNftBoosterBps(1)).to.equal(0n);
  });

  it("F6: no new minter can be granted after the freeze, by any route", async function () {
    const { jrok, user2 } = s;
    await jrok.freezeAllocations();
    await expect(jrok.grantRole(await jrok.MINTER_ROLE(), user2.address))
      .to.be.revertedWithCustomError(jrok, "AllocationsAreFrozen");
    await expect(jrok.addMinter(user2.address)).to.be.revertedWithCustomError(jrok, "AllocationsAreFrozen");
  });

  it("F7: a Junkie with no rarity cannot be staked", async function () {
    const { staking, nft, user1 } = s;
    await nft.mintId(user1.address, 3);
    await nft.connect(user1).approve(await staking.getAddress(), 3);
    await expect(staking.connect(user1).stake(3)).to.be.revertedWithCustomError(staking, "RarityNotAssigned");
  });

  it("F8: a pending unstake earns nothing", async function () {
    const { staking, jrok, user1, stake } = s;
    const wallet = await (await stake(1)).getAddress();
    await time.increase(DAY);
    await staking.connect(user1).requestUnstake(1);
    const paid = await jrok.balanceOf(wallet);

    await time.increase(10 * DAY);
    expect(await staking.calculateRewards(user1.address, 1)).to.equal(0n);
    await staking.connect(user1).unstake(1);
    expect(await jrok.balanceOf(wallet)).to.equal(paid);
  });

  it("F8: cancelUnstake resumes rewards, drops the pending time, and restarts the 72h wait", async function () {
    const { staking, jrok, user1, stake } = s;
    const wallet = await (await stake(1)).getAddress();
    await staking.connect(user1).requestUnstake(1);
    await expect(staking.connect(user1).requestUnstake(1)).to.be.revertedWithCustomError(staking, "UnstakePending");

    await time.increase(100 * DAY); // would cross the 90-day time-hold tier if it counted
    await staking.connect(user1).cancelUnstake(1);
    const before = await jrok.balanceOf(wallet);
    await time.increase(DAY);
    await staking.connect(user1).claimRewards(1);
    const earned = (await jrok.balanceOf(wallet)) - before;
    expect(earned).to.be.gte(E(60));
    expect(earned).to.be.lt(E(61));

    await staking.connect(user1).requestUnstake(1);
    await expect(staking.connect(user1).unstake(1)).to.be.revertedWithCustomError(staking, "UnstakeDelayNotMet");
  });

  it("F9: the time-hold tier is the one held when the window opened", async function () {
    const { staking, jrok, user1, stake } = s;
    const wallet = await (await stake(1)).getAddress();
    await time.increase(100 * DAY);
    await staking.connect(user1).claimRewards(1);
    const first = await jrok.balanceOf(wallet);
    expect(first).to.be.gte(E(6000)); // 100 days × 60, not × 1.25
    expect(first).to.be.lt(E(6001));

    // Next window opens past 90 days: 60 × 1.25 time-hold × 1.5 stash tier 3
    await time.increase(DAY);
    await staking.connect(user1).claimRewards(1);
    const second = (await jrok.balanceOf(wallet)) - first;
    expect(second).to.be.gte(E(112.5));
    expect(second).to.be.lt(E(113.5));
  });

  it("F11: implementations cannot be initialized by a stranger", async function () {
    const { owner, nft, jrok, emissions, registry, walletImpl } = s;
    const a = owner.address;
    const cases = {
      JROKToken: [a],
      EmissionsManager: [a],
      JunkieRegistry: [a, await nft.getAddress()],
      Furnace: [await jrok.getAddress(), a, a],
      Staking: [await nft.getAddress(), await jrok.getAddress(), await emissions.getAddress(),
        await registry.getAddress(), await walletImpl.getAddress(), a],
    };
    for (const [name, args] of Object.entries(cases)) {
      const impl = await s.deploy(name);
      await expect(impl.initialize(...args)).to.be.revertedWithCustomError(impl, "InvalidInitialization");
    }
    await expect(walletImpl.initialize(a, 1, await nft.getAddress(), 1))
      .to.be.revertedWithCustomError(walletImpl, "AlreadyInitialized");
  });

  it("F12: a partner NFT sent with safeTransferFrom lands in the wallet", async function () {
    const { user1, stake, deploy } = s;
    const wallet = await (await stake(1)).getAddress();
    const partner = await deploy("MockERC721");
    await partner.mintId(user1.address, 9);
    await partner.connect(user1)["safeTransferFrom(address,address,uint256)"](user1.address, wallet, 9);
    expect(await partner.ownerOf(9)).to.equal(wallet);
  });

  it("F13: core references are set once", async function () {
    const { staking, junkieRegistry, user2 } = s;
    await expect(staking.setFurnace(user2.address)).to.be.revertedWithCustomError(staking, "AlreadySet");
    for (const fn of ["setStakingContract", "setJrokToken", "setFurnace"]) {
      await expect(junkieRegistry[fn](user2.address)).to.be.revertedWithCustomError(junkieRegistry, "AlreadySet");
    }
  });

  it("F5: a payee that rejects ETH does not block the sale, and is paid when it claims", async function () {
    const { owner, user1, user2, deploy } = s;
    const payee = await deploy("MockPayee");
    const furnace = ethers.Wallet.createRandom().address;
    const splitter = await deploy("SaleSplitter", user1.address, await payee.getAddress(), user2.address, owner.address, furnace);
    const at = await splitter.getAddress();

    await owner.sendTransaction({ to: at, value: 10_000n });
    expect(await ethers.provider.getBalance(furnace)).to.equal(3_000n);
    expect(await splitter.owed(await payee.getAddress())).to.equal(1_750n);
    expect(await ethers.provider.getBalance(at)).to.equal(1_750n);

    // A stranger cannot redirect the held share, only push it to the payee.
    const p = await payee.getAddress();
    await expect(splitter.connect(user2).claim(p, user2.address)).to.be.revertedWithCustomError(splitter, "NotPayee");
    await expect(splitter.connect(user2).claim(p, p)).to.be.revertedWithCustomError(splitter, "PaymentFailed");

    await payee.setAccept(true);
    await payee.claimFrom(at);
    expect(await ethers.provider.getBalance(p)).to.equal(1_750n);
    expect(await splitter.owed(p)).to.equal(0n);
    await expect(splitter.connect(user2).claim(p, p)).to.be.revertedWithCustomError(splitter, "NothingOwed");
  });
});
