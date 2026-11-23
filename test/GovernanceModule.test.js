const { expect } = require("chai");
const { ethers, upgrades } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");

describe("GovernanceModule (founder-bonded mode)", function () {
  let jrok, governance, mockTarget;
  let founder, user1, user2, buyback;

  const ONE = ethers.parseEther("1");
  const INITIAL_BOND = ethers.parseEther("1000000");

  async function moveToExecutionWindow() {
    await time.increase(3 * 24 * 3600);
    await time.increase(2 * 24 * 3600);
  }

  async function moveToVotingWindow() {
    await time.increase(24 * 3600 + 1);
  }

  beforeEach(async function () {
    [founder, user1, user2, buyback] = await ethers.getSigners();

    const JROKToken = await ethers.getContractFactory("JROKToken");
    jrok = await upgrades.deployProxy(JROKToken, [founder.address], {
      initializer: "initialize",
      kind: "uups",
      unsafeAllow: ["missing-initializer-call"],
    });
    await jrok.waitForDeployment();

    const GovernanceModule = await ethers.getContractFactory("GovernanceModule");
    governance = await upgrades.deployProxy(
      GovernanceModule,
      [await jrok.getAddress(), founder.address],
      { initializer: "initialize", kind: "uups" }
    );
    await governance.waitForDeployment();

    const MockERC20 = await ethers.getContractFactory("MockERC20");
    mockTarget = await MockERC20.deploy();
    await mockTarget.waitForDeployment();

    const MINTER_ROLE = await jrok.MINTER_ROLE();
    await jrok.grantRole(MINTER_ROLE, founder.address);

    await jrok.mint(founder.address, ethers.parseEther("12000000"));
    await jrok.mint(user1.address, ethers.parseEther("250000"));
    await jrok.mint(user2.address, ethers.parseEther("150000"));

    await jrok.delegate(founder.address);
    await jrok.connect(user1).delegate(user1.address);
    await jrok.connect(user2).delegate(user2.address);

    await governance.setAllowedTarget(await mockTarget.getAddress(), true);
    await governance.setBuybackDestination(buyback.address);
    await jrok.approve(await governance.getAddress(), ethers.parseEther("20000000"));
  });

  describe("Founder-only executable propose", function () {
    it("allows founder to create executable proposals", async function () {
      const iface = new ethers.Interface(["function mint(address to,uint256 amount)"]);
      const callData = iface.encodeFunctionData("mint", [user1.address, ONE]);

      await expect(
        governance.propose("Exec", "Founder action", await mockTarget.getAddress(), callData)
      )
        .to.emit(governance, "ProposalCreated")
        .and.to.emit(governance, "ProposalBondPaid");
    });

    it("rejects non-founder executable proposal", async function () {
      const iface = new ethers.Interface(["function mint(address to,uint256 amount)"]);
      const callData = iface.encodeFunctionData("mint", [user1.address, ONE]);

      await expect(
        governance.connect(user1).propose("Bad", "Nope", await mockTarget.getAddress(), callData)
      ).to.be.revertedWithCustomError(governance, "FounderOnly");
    });
  });

  describe("Signaling proposals", function () {
    it("allows non-founder to create signaling proposal", async function () {
      await expect(governance.connect(user1).proposeSignal("Signal", "Community input"))
        .to.emit(governance, "SignalProposalCreated")
        .withArgs(0, user1.address, "Signal");

      expect(await governance.isExecutable(0)).to.equal(false);
    });

    it("keeps voting open for delegated holders on signaling proposals", async function () {
      await governance.connect(user1).proposeSignal("Signal", "Vote this");
      await moveToVotingWindow();

      await expect(governance.connect(user2).castVote(0, 1)).to.emit(governance, "VoteCast");
    });

    it("prevents execute on signaling proposals", async function () {
      await governance.connect(user1).proposeSignal("Signal", "No execute");
      await expect(governance.execute(0)).to.be.revertedWithCustomError(
        governance,
        "SignalingProposalCannotExecute"
      );
    });
  });

  describe("Bond lifecycle and decay", function () {
    it("escrows founder bond and forwards 100% to the Safe on execute", async function () {
      const iface = new ethers.Interface(["function mint(address to,uint256 amount)"]);
      const callData = iface.encodeFunctionData("mint", [user1.address, ONE]);

      const founderBefore = await jrok.balanceOf(founder.address);
      const buybackBefore = await jrok.balanceOf(buyback.address);
      const deadBefore = await jrok.balanceOf(await governance.DEAD_ADDRESS());

      await governance.propose("Exec", "Bonded", await mockTarget.getAddress(), callData);
      expect(await governance.proposalBondEscrow(0)).to.equal(INITIAL_BOND);

      await moveToVotingWindow();
      await governance.castVote(0, 1);
      await governance.connect(user1).castVote(0, 1);
      await moveToExecutionWindow();

      await expect(governance.execute(0)).to.emit(governance, "ProposalBondDistributed");

      expect(await governance.getRewardsPoolBalance()).to.equal(0n);
      expect((await jrok.balanceOf(buyback.address)) - buybackBefore).to.equal(INITIAL_BOND);
      expect((await jrok.balanceOf(await governance.DEAD_ADDRESS())) - deadBefore).to.equal(0n);
      expect(await jrok.balanceOf(founder.address)).to.equal(founderBefore - INITIAL_BOND);
    });

    it("decays bond by 100k per executed proposal and floors at 100k", async function () {
      const iface = new ethers.Interface(["function mint(address to,uint256 amount)"]);

      for (let i = 0; i < 11; i++) {
        const callData = iface.encodeFunctionData("mint", [user1.address, BigInt(i + 1)]);
        await governance.propose(`Exec-${i}`, "Decay", await mockTarget.getAddress(), callData);
        await moveToVotingWindow();
        await governance.castVote(i, 1);
        await governance.connect(user1).castVote(i, 1);
        await moveToExecutionWindow();
        await governance.execute(i);
      }

      expect(await governance.currentProposalBond()).to.equal(ethers.parseEther("100000"));
    });
  });
});
