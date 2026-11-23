const { expect } = require("chai");
const { ethers } = require("hardhat");
const helpers = require("@nomicfoundation/hardhat-network-helpers");
const fs = require("fs");
const path = require("path");
const { deployStack, attach, SEADROP } = require("../../scripts/lib/stack");
const { checkDeployment, adminRolesHeld } = require("../../scripts/lib/checks");
const { setDropPayout } = require("../../scripts/set-seadrop-payout");
const { pauseOldJrok } = require("../../scripts/pause-old-jrok");
const { freezeRarity } = require("../../scripts/freeze-rarity");
const { startStaking } = require("../../scripts/start-staking");
const { seedFurnace, earmark, SLOT_GAS } = require("../../scripts/seed-furnace");
const { setKeeper } = require("../../scripts/set-keeper");
const { stokeOnce, defendOnce, settleOverdrives, assertKeeperKey } = require("../../scripts/keeper");
const { safeHandoff } = require("../../scripts/safe-handoff");
const { configureBoosters } = require("../../scripts/configure-boosters");
const { POOL_ABI } = require("../../scripts/lib/price");
const chain = require("../../chain-addresses.json").robinhood.uniswapV3;

// The same real contracts as the rehearsal. These tests run in order and share one deployment.
const NFT = "0x25A44b169cd2956c003B743C804a2811b393C4Bf";
const PIPES = "0x57cb60aac5cbd9ce307f589f2e681e42064b7378";
const NFT_OWNER = "0xA0545E30eaD4362078466A1AFfA41049aE123109";
const FEE_RECIPIENT = "0x0000a26b00c1F0DF003000390027140000fAa719";
const SAFE_FACTORY = "0x4e1DCf7AD4e460CfD30791CCC4F9c8a4f820ec67";
const SAFE_SINGLETON = "0x41675C099F32341bf84BFc5382aF534df5C7461a";
const SAFE_FALLBACK = "0xfd0732Dc9E303f09fCEf3a7388Ad10A83459Ec99";

const E = (n) => ethers.parseEther(String(n));
const quiet = () => {};
const OWNABLE = ["function owner() view returns (address)", "function transferOwnership(address)", "function acceptOwnership()"];

(process.env.FORK ? describe : describe.skip)("Fork: launch scripts against the real contracts", function () {
  this.timeout(900_000);
  let admin, minter, keeper, stranger, nftOwner;
  let info, k, weth, router;

  const as = async (address) => {
    await helpers.impersonateAccount(address);
    await helpers.setBalance(address, E(10));
    return ethers.getSigner(address);
  };
  const giveJrok = async (to, amount) => k.jrok.connect(await as(info.contracts.EmissionsManager)).mint(to, amount);

  before(async function () {
    await ethers.provider.send("hardhat_mine", []);
    [admin, minter, keeper, stranger] = await ethers.getSigners();
    nftOwner = await as(NFT_OWNER);
    weth = await (await ethers.getContractAt(["function WETH9() view returns (address)"], chain.nonfungiblePositionManager)).WETH9();
    router = await ethers.getContractAt(
      ["function exactInputSingle((address tokenIn,address tokenOut,uint24 fee,address recipient,uint256 amountIn,uint256 amountOutMinimum,uint160 sqrtPriceLimitX96)) payable returns (uint256)"],
      chain.swapRouter02
    );
    info = await deployStack({
      nft: NFT, weth, swapRouter: chain.swapRouter02, positionManager: chain.nonfungiblePositionManager,
      ogPipes: PIPES, log: quiet,
    });
    k = await attach(info);
  });

  it("points the drop at the new stack", async function () {
    await setDropPayout(info, 500, nftOwner);
    const failed = (await checkDeployment(info)).filter((r) => !r.pass);
    expect(failed, JSON.stringify(failed)).to.have.length(0);
  });

  it("pauses the abandoned JROK and leaves the new one running", async function () {
    const old = await pauseOldJrok(nftOwner, info);
    expect(await (await ethers.getContractAt("JROKToken", old)).paused()).to.equal(true);
    expect(await k.jrok.paused()).to.equal(false);
  });

  it("has nothing to configure until a partner file exists", async function () {
    await configureBoosters(info, path.join(__dirname, "no-such-boosters.json"), admin, quiet);
    expect((await k.staking.ogPipes()).toLowerCase()).to.equal(PIPES.toLowerCase());
  });

  it("refuses to freeze a partial rarity set, then freezes all 2,222", async function () {
    await k.registry.setTokenRarity(1, 0);
    await expect(freezeRarity(info, [{ tokenId: 1, rarity: 0 }], admin)).to.be.rejectedWith(/unset or differ/);
    expect(await k.registry.rarityFrozen()).to.equal(false);

    const size = Number(await k.registry.collectionSize());
    const assignments = [];
    for (let start = 1; start <= size; start += 50) {
      const ids = [];
      for (let id = start; id < start + 50 && id <= size; id++) {
        ids.push(id);
        assignments.push({ tokenId: id, rarity: 0 });
      }
      await (await k.registry.setTokenRarityBatch(ids, ids.map(() => 0))).wait();
    }
    const counts = await freezeRarity(info, assignments, admin);
    expect(counts.Common).to.equal(size);
    expect(await k.registry.rarityFrozen()).to.equal(true);
    await expect(k.registry.setTokenRarity(1, 1)).to.be.revertedWithCustomError(k.registry, "RarityIsFrozen");
  });

  it("opens staking only after that freeze", async function () {
    const at = await startStaking(info, admin);
    expect(at).to.be.gt(0n);
    expect(await startStaking(info, admin)).to.equal(at);
  });

  it("seeds the pool and prices each oracle slot inside the budget", async function () {
    await admin.sendTransaction({ to: info.contracts.Furnace, value: E(5) });
    await seedFurnace(info, E(5), admin, { slots: 300, log: quiet });
    const pool = await ethers.getContractAt(POOL_ABI, await k.furnace.pool());
    const before = Number((await pool.slot0()).observationCardinalityNext);
    const gas = (await (await pool.connect(admin).increaseObservationCardinalityNext(before + 50)).wait()).gasUsed;
    expect(gas / 50n).to.be.lt(SLOT_GAS);
  });

  it("earmarks 3 ETH to the reserve and 2 ETH to the treasury", async function () {
    await admin.sendTransaction({ to: info.contracts.Furnace, value: E(5) });
    const treasury = await ethers.provider.getBalance("0x3FAc87ba5B77e26b9B638d91cd96c0D1BbBb6402");
    await earmark(info, E(3), E(2), admin);
    expect(await k.furnace.reserveWeth()).to.equal(E(3));
    expect(await ethers.provider.getBalance("0x3FAc87ba5B77e26b9B638d91cd96c0D1BbBb6402")).to.equal(treasury + E(2));
  });

  it("gives STOKER_ROLE to a key that holds nothing else", async function () {
    await setKeeper(info, keeper.address, admin);
    await assertKeeperKey(info, keeper.address);
    expect(await k.furnace.hasRole(await k.furnace.STOKER_ROLE(), admin.address)).to.equal(false);
  });

  it("the keeper stokes a donation and defends a real drawdown", async function () {
    await giveJrok(stranger.address, E(1_000_000));
    await k.jrok.connect(stranger).approve(info.contracts.Furnace, E(1_000_000));
    await k.furnace.connect(stranger).collectJROKFee(E(1_000_000));
    expect(await stokeOnce(info, keeper, 15, quiet)).to.equal(true);

    await giveJrok(stranger.address, E(7_000_000));
    await k.jrok.connect(stranger).approve(chain.swapRouter02, E(7_000_000));
    await router.connect(stranger).exactInputSingle({
      tokenIn: info.contracts.JROKToken, tokenOut: weth, fee: 3000, recipient: stranger.address,
      amountIn: E(7_000_000), amountOutMinimum: 0, sqrtPriceLimitX96: 0,
    });
    await helpers.time.increase(3600);
    expect(await defendOnce(info, keeper, 15, quiet)).to.equal(true);
    expect(await k.furnace.reserveWeth()).to.equal(E(2.9));
  });

  it("the keeper settles an overdrive roll before the 51 minute loss", async function () {
    const drop = await ethers.getContractAt(
      ["function getPublicDrop(address) view returns (tuple(uint80 mintPrice,uint48 startTime,uint48 endTime,uint16 maxTotalMintableByWallet,uint16 feeBps,bool restrictFeeRecipients))",
        "function mintPublic(address,address,address,uint256) payable"],
      SEADROP
    );
    const { mintPrice, startTime } = await drop.getPublicDrop(NFT);
    if ((await helpers.time.latest()) < startTime) await helpers.time.increaseTo(startTime + 1n);
    await drop.connect(minter).mintPublic(NFT, FEE_RECIPIENT, ethers.ZeroAddress, 1, { value: mintPrice });
    const nft = await ethers.getContractAt(["function approve(address,uint256)"], NFT);
    await nft.connect(minter).approve(info.contracts.Staking, 1);
    await k.staking.connect(minter).stake(1);

    const wallet = await k.staking.tokenBoundAccounts(1);
    await giveJrok(wallet, E(25_000));
    await k.staking.connect(minter).claimRewards(1);
    const cost = await k.emissions.overdriveAttemptCost(1, 1);
    await giveJrok(minter.address, cost);
    await k.jrok.connect(minter).approve(info.contracts.Staking, cost);
    const from = await ethers.provider.getBlockNumber();
    await k.staking.connect(minter).requestOverdriveUpgrade(1);
    await helpers.mine(3);

    const pending = new Set();
    expect(await settleOverdrives(info, keeper, pending, from, await ethers.provider.getBlockNumber(), quiet)).to.equal(1);
    expect(await k.staking.overdriveRequestBlock(1)).to.equal(0n);
  });

  it("moves every role and both collections to a Safe that has already executed a transaction", async function () {
    for (const addr of [NFT, PIPES]) {
      const c = await ethers.getContractAt(OWNABLE, addr, nftOwner);
      if ((await c.owner()).toLowerCase() !== admin.address.toLowerCase()) {
        await (await c.transferOwnership(admin.address)).wait();
        if ((await c.owner()).toLowerCase() !== admin.address.toLowerCase()) await (await c.connect(admin).acceptOwnership()).wait();
      }
    }

    const safeAbi = [
      "function setup(address[] owners,uint256 threshold,address to,bytes data,address fallbackHandler,address paymentToken,uint256 payment,address paymentReceiver)",
      "function getTransactionHash(address to,uint256 value,bytes data,uint8 operation,uint256 safeTxGas,uint256 baseGas,uint256 gasPrice,address gasToken,address refundReceiver,uint256 _nonce) view returns (bytes32)",
      "function approveHash(bytes32 hashToApprove)",
      "function execTransaction(address to,uint256 value,bytes data,uint8 operation,uint256 safeTxGas,uint256 baseGas,uint256 gasPrice,address gasToken,address refundReceiver,bytes signatures) payable returns (bool)",
      "function nonce() view returns (uint256)",
    ];
    const factory = await ethers.getContractAt(
      ["function createProxyWithNonce(address singleton, bytes initializer, uint256 saltNonce) returns (address proxy)",
        "event ProxyCreation(address indexed proxy, address singleton)"],
      SAFE_FACTORY
    );
    const init = new ethers.Interface(safeAbi).encodeFunctionData("setup", [
      [admin.address], 1, ethers.ZeroAddress, "0x", SAFE_FALLBACK, ethers.ZeroAddress, 0, ethers.ZeroAddress,
    ]);
    const created = await (await factory.createProxyWithNonce(SAFE_SINGLETON, init, Date.now())).wait();
    const safeAddr = created.logs.map((l) => { try { return factory.interface.parseLog(l); } catch { return null; } })
      .find((e) => e && e.name === "ProxyCreation").args.proxy;

    const safe = await ethers.getContractAt(safeAbi, safeAddr);
    const hash = await safe.getTransactionHash(admin.address, 0, "0x", 0, 0, 0, 0, ethers.ZeroAddress, ethers.ZeroAddress, await safe.nonce());
    await safe.connect(admin).approveHash(hash);
    const sig = ethers.solidityPacked(["uint256", "uint256", "uint8"], [BigInt(admin.address), 0n, 1]);
    await safe.execTransaction(admin.address, 0, "0x", 0, 0, 0, 0, ethers.ZeroAddress, ethers.ZeroAddress, sig);
    expect(await safe.nonce()).to.equal(1n);

    const handed = await safeHandoff(info, safeAddr, admin, quiet);
    for (const addr of [NFT, PIPES]) {
      const c = await ethers.getContractAt(OWNABLE, addr);
      if ((await c.owner()).toLowerCase() !== safeAddr.toLowerCase()) {
        await (await c.connect(await as(safeAddr)).acceptOwnership()).wait();
      }
    }
    const failed = (await checkDeployment(handed)).filter((r) => !r.pass);
    expect(failed, JSON.stringify(failed)).to.have.length(0);
    expect(await adminRolesHeld(handed, admin.address)).to.deep.equal([]);
    expect(fs.existsSync(path.join(__dirname, "..", "..", "deployments", "4663.json"))).to.equal(false);
  });
});
