const { expect } = require("chai");
const { ethers } = require("hardhat");

describe("CommunityPot", function () {
  it("streams the stock token equally to staked Junkies over 7 days", async function () {
    const [holderA, holderB, furnace] = await ethers.getSigners();
    const Stock = await ethers.getContractFactory("MockERC20");
    const stock = await Stock.deploy();
    const Staking = await ethers.getContractFactory("MockStakingForPot");
    const staking = await Staking.deploy();
    const Pot = await ethers.getContractFactory("CommunityPot");
    const pot = await Pot.deploy(await stock.getAddress(), await staking.getAddress(), furnace.address);
    await staking.setPot(await pot.getAddress());

    await staking.stake(1, holderA.address);
    await staking.stake(2, holderB.address);

    const amount = ethers.parseEther("14");
    await stock.mint(furnace.address, amount);
    await stock.connect(furnace).approve(await pot.getAddress(), amount);
    await pot.connect(furnace).fund(amount);

    await ethers.provider.send("evm_increaseTime", [7 * 24 * 60 * 60]);
    await ethers.provider.send("evm_mine", []);

    expect(await pot.earned(1)).to.be.closeTo(ethers.parseEther("7"), ethers.parseEther("0.001"));
    expect(await pot.earned(2)).to.be.closeTo(ethers.parseEther("7"), ethers.parseEther("0.001"));

    await pot.connect(holderA).claim(1);
    expect(await stock.balanceOf(holderA.address)).to.be.closeTo(ethers.parseEther("7"), ethers.parseEther("0.001"));
    await expect(pot.connect(holderB).claim(1)).to.be.revertedWithCustomError(pot, "NotStaker");

    await staking.unstake(2);
    expect(await stock.balanceOf(holderB.address)).to.be.closeTo(ethers.parseEther("7"), ethers.parseEther("0.001"));
  });
});