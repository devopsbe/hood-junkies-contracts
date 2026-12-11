// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "@openzeppelin/contracts-upgradeable/access/AccessControlUpgradeable.sol";
import "@openzeppelin/contracts-upgradeable/utils/ReentrancyGuardUpgradeable.sol";
import "@openzeppelin/contracts-upgradeable/proxy/utils/UUPSUpgradeable.sol";
import "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import "@openzeppelin/contracts/utils/math/Math.sol";
import "./interfaces/INonfungiblePositionManager.sol";
import "./interfaces/IFurnace.sol";

interface IWETH9 is IERC20 {
    function deposit() external payable;
    function withdraw(uint256 wad) external;
}

interface ISwapRouter02 {
    struct ExactInputSingleParams {
        address tokenIn;
        address tokenOut;
        uint24 fee;
        address recipient;
        uint256 amountIn;
        uint256 amountOutMinimum;
        uint160 sqrtPriceLimitX96;
    }
    function exactInputSingle(ExactInputSingleParams calldata params) external payable returns (uint256);
}

interface IUniswapV3PoolOracle {
    function slot0()
        external
        view
        returns (uint160 sqrtPriceX96, int24 tick, uint16 observationIndex, uint16 observationCardinality, uint16, uint8, bool);
    function observations(uint256 index) external view returns (uint32 blockTimestamp, int56, uint160, bool initialized);
    function observe(uint32[] calldata secondsAgos) external view returns (int56[] memory tickCumulatives, uint160[] memory);
    function increaseObservationCardinalityNext(uint16 observationCardinalityNext) external;
}

interface IEmissionsGovernor {
    function stampGovernor(uint256 priceBps) external;
}

/**
 * @title Furnace
 * @notice The one post-mint sink. Every inflow (splitter 30% of creator ETH, OpenSea royalties in ETH/WETH,
 *         2% JROK exit fee, faction drafts, streak saves, LP swap fees) lands here. A keeper calls `stoke()`:
 *           pilot light  — first 30 days after seed (the JROK lock) → 80% deepen / 20% burn
 *           mature       — after that                              → 50% deepen / 25% burn / 25% treasury
 *         JROK inventory is never sold for the treasury. The 25% is unwrapped ETH sent to `treasury`.
 *         The deepen slice is zapped into the protocol-owned JROK/WETH position. The burn slice
 *         buys JROK and sends it to 0xdead.
 *         Recovery reserve: admin-earmarked WETH that `defend()` spends on buy-and-burn, at most
 *         DEFEND_DAILY_MAX a day, only while the pool price is under DEFEND_TRIGGER_BPS of the seed.
 *         Every stoke/defend stamps price vs seed into EmissionsManager's governor, using the pool's
 *         30-minute average so a push just before the keeper runs does not set the emission rate.
 *         The keeper must pass price floors, and neither call runs if spot is already outside them.
 */
contract Furnace is IFurnace, AccessControlUpgradeable, ReentrancyGuardUpgradeable, UUPSUpgradeable {
    using SafeERC20 for IERC20;

    bytes32 public constant ADMIN_ROLE = keccak256("ADMIN_ROLE");
    bytes32 public constant UPGRADER_ROLE = keccak256("UPGRADER_ROLE");
    bytes32 public constant STOKER_ROLE = keccak256("STOKER_ROLE");

    address public constant DEAD = 0x000000000000000000000000000000000000dEaD;
    uint256 public constant BPS = 10_000;
    uint256 public constant PILOT_DEEPEN_BPS = 8_000;
    uint256 public constant MATURE_DEEPEN_BPS = 5_000;
    /// @dev Mature WETH only. 25% is unwrapped and sent to the treasury. Pilot light pays nothing.
    uint256 public constant PAYOUT_BPS = 2_500;
    /// @dev Zap accepts at most 1% less than the post-swap desired amounts.
    uint256 public constant ZAP_SLIPPAGE_BPS = 100;
    uint256 public constant PILOT_LIGHT_PERIOD = 30 days;
    uint256 public constant DEFEND_TRIGGER_BPS = 5_000;
    uint256 public constant DEFEND_DAILY_MAX = 0.1 ether;
    uint256 public constant DEFEND_COOLDOWN = 1 days;
    /// @dev Governor stamps read the pool's average price over this window, never spot.
    uint32 public constant TWAP_WINDOW = 30 minutes;
    /// @dev With less history than this the average is cheap to move, so the stamp is skipped.
    uint32 public constant MIN_TWAP_WINDOW = 5 minutes;
    /// @dev Oracle slots bought at seed. The launch script grows them to cover TWAP_WINDOW at chain block rate.
    uint16 public constant SEED_OBSERVATIONS = 300;
    /// @dev 1.0001^140_000 is about 1.2 million ×, far past the governor's clamp and safe from overflow.
    uint256 public constant MAX_TICK_MOVE = 140_000;
    uint256 public constant TREASURY_GAS = 100_000;
    uint256 private constant Q96 = 2 ** 96;

    IERC20 public jrok;
    IWETH9 public weth;
    ISwapRouter02 public swapRouter;
    INonfungiblePositionManager public positionManager;
    address public pool;
    uint24 public feeTier;
    int24 public tickLower;
    int24 public tickUpper;
    uint256 public lpTokenId;
    /// @dev Unused since the pilot light went time-based (`pilotLightUntil`). Kept for storage layout.
    uint256 public pilotLightMinJrok;

    uint256 public totalBurned;
    uint256 public totalDeepenedJrok;
    uint256 public totalDeepenedWeth;
    /// @dev Appended storage. Stock-token payout. WETH reserved here is excluded from the next stoke.
    address public communityPot;
    address public payoutToken;
    uint24 public payoutFeeTier;
    uint256 public reservedPayoutWeth;
    /// @dev Appended storage. Balance: governor target, seed price reference, time pilot, recovery reserve.
    address public emissions;
    uint256 public seedPriceX96;
    uint256 public pilotLightUntil;
    uint256 public reserveWeth;
    uint256 public lastDefendAt;
    /// @dev Appended storage. Mature 25% and earmarked launch ETH go here. Set once, before seed.
    address public treasury;
    /// @dev Appended storage. Pool tick at seed (the governor's 100% mark) and the one-shot earmark flag.
    int24 public seedTick;
    bool public earmarked;
    /// @dev Appended storage. Premint and mint ETH held for later releases. `stoke` cannot spend these.
    uint256 public reservedJrok;
    uint256 public reservedDepthWeth;
    uint256 public seededJrok;
    uint256 public seededWeth;
    bool public depthReserved;

    event JROKCollected(address indexed from, uint256 amount);
    event ETHReceived(address indexed from, uint256 amount);
    event DexSet(address router, address positionManager, uint24 feeTier, int24 tickLower, int24 tickUpper);
    event PilotLightSet(uint256 until);
    event EmissionsSet(address indexed emissions);
    event SeedPriceSet(uint256 priceX96);
    event Earmarked(uint256 toReserve, uint256 toPayout);
    event Defended(uint256 wethIn, uint256 jrokBurned, uint256 priceBps);
    event Seeded(address pool, uint256 lpTokenId, uint256 jrokIn, uint256 wethIn);
    event Stoked(uint256 deepenBps, uint256 jrokBurned, uint256 jrokDeepened, uint256 wethDeepened);
    event TreasurySet(address indexed treasury);
    event TreasuryPaid(address indexed treasury, uint256 amount);
    event TreasuryPaymentDeferred(uint256 amount);
    event DeepenSkipped(uint256 jrokHeld, uint256 wethHeld);
    event DepthReserved(uint256 jrokAmount, uint256 wethAmount);
    event DepthReleased(uint256 jrokAmount, uint256 wethAmount);

    error ZeroAddress();
    error DexNotSet();
    error NotSeeded();
    error AlreadySeeded();
    error NothingToStoke();
    error NotEnoughFreeWeth();
    error TreasuryNotSet();
    error SlippageRequired();
    error AlreadySet();
    error PriceAboveTrigger();
    error DefendCooldown();
    error NothingToDefend();
    error PoolPriceMismatch();
    error FloorRequired();
    error PriceOutOfBand();
    error DepthNotReserved();
    error NothingToRelease();
    error RatioShort();

    /// @custom:oz-upgrades-unsafe-allow constructor
    constructor() {
        _disableInitializers();
    }

    function initialize(address _jrok, address _weth, address defaultAdmin) public initializer {
        __AccessControl_init();
        __ReentrancyGuard_init();
        __UUPSUpgradeable_init();
        if (_jrok == address(0) || _weth == address(0) || defaultAdmin == address(0)) revert ZeroAddress();

        jrok = IERC20(_jrok);
        weth = IWETH9(_weth);
        pilotLightMinJrok = 22_200_000 ether;

        _grantRole(DEFAULT_ADMIN_ROLE, defaultAdmin);
        _grantRole(ADMIN_ROLE, defaultAdmin);
        _grantRole(UPGRADER_ROLE, defaultAdmin);
        _grantRole(STOKER_ROLE, defaultAdmin);
    }

    // ------------------------------------------------------------ admin

    function setDex(address _router, address _npm, uint24 _fee, int24 _tickLower, int24 _tickUpper)
        external
        onlyRole(ADMIN_ROLE)
    {
        if (lpTokenId != 0) revert AlreadySeeded();
        if (_router == address(0) || _npm == address(0)) revert ZeroAddress();
        swapRouter = ISwapRouter02(_router);
        positionManager = INonfungiblePositionManager(_npm);
        feeTier = _fee;
        tickLower = _tickLower;
        tickUpper = _tickUpper;
        emit DexSet(_router, _npm, _fee, _tickLower, _tickUpper);
    }

    /// @notice Pilot light runs until this timestamp. `seed()` sets it to seed + 30 days.
    function setPilotLightUntil(uint256 until) external onlyRole(ADMIN_ROLE) {
        if (lpTokenId != 0) revert AlreadySeeded();
        pilotLightUntil = until;
        emit PilotLightSet(until);
    }

    /// @notice EmissionsManager to stamp. It must grant this contract GOVERNOR_ROLE.
    function setEmissions(address _emissions) external onlyRole(ADMIN_ROLE) {
        if (_emissions == address(0)) revert ZeroAddress();
        emissions = _emissions;
        emit EmissionsSet(_emissions);
    }

    /// @notice Only for pools seeded before this field existed. `seed()` records it otherwise.
    function setSeedPriceX96(uint256 priceX96) external onlyRole(ADMIN_ROLE) {
        if (lpTokenId != 0) revert AlreadySeeded();
        seedPriceX96 = priceX96;
        emit SeedPriceSet(priceX96);
    }

    /// @notice Payee for the mature 25% and for `earmark`'s payout leg. Once, before seed.
    function setTreasury(address _treasury) external onlyRole(ADMIN_ROLE) {
        if (lpTokenId != 0) revert AlreadySeeded();
        if (treasury != address(0)) revert AlreadySet();
        if (_treasury == address(0)) revert ZeroAddress();
        treasury = _treasury;
        emit TreasurySet(_treasury);
    }

    /// @notice Move free WETH into the recovery reserve and send the payout leg to the treasury as ETH.
    ///         Launch: send 5 ETH after `seed()`, then `earmark(3 ether, 2 ether)`. Runs once.
    function earmark(uint256 toReserve, uint256 toPayout) external onlyRole(ADMIN_ROLE) nonReentrant {
        if (lpTokenId == 0) revert NotSeeded();
        if (earmarked) revert AlreadySet();
        earmarked = true;
        _wrapAll();
        if (_freeWeth() < toReserve + toPayout) revert NotEnoughFreeWeth();
        reserveWeth += toReserve;
        if (toPayout > 0) _payTreasury(toPayout);
        emit Earmarked(toReserve, toPayout);
    }

    /**
     * @notice One-time: create/init the JROK-WETH pool and open the protocol LP from Furnace inventory
     *         (10M premint + Studio ETH). Wraps all ETH first.
     */
    function seed(
        uint160 sqrtPriceX96,
        uint256 jrokAmount,
        uint256 wethAmount,
        uint256 amount0Min,
        uint256 amount1Min
    ) external onlyRole(ADMIN_ROLE) nonReentrant {
        if (address(positionManager) == address(0)) revert DexNotSet();
        if (treasury == address(0)) revert TreasuryNotSet();
        if (lpTokenId != 0) revert AlreadySeeded();
        if (amount0Min == 0 || amount1Min == 0) revert SlippageRequired();
        _wrapAll();

        (address t0, address t1) = _sorted();
        pool = positionManager.createAndInitializePoolIfNecessary(t0, t1, feeTier, sqrtPriceX96);
        // Anyone can open this pool first. Never seed into a price other than the one asked for.
        (uint160 livePrice, int24 tick, , , , , ) = IUniswapV3PoolOracle(pool).slot0();
        if (livePrice != sqrtPriceX96) revert PoolPriceMismatch();
        seedTick = tick;
        IUniswapV3PoolOracle(pool).increaseObservationCardinalityNext(SEED_OBSERVATIONS);

        (uint256 a0, uint256 a1) = t0 == address(jrok) ? (jrokAmount, wethAmount) : (wethAmount, jrokAmount);
        IERC20(t0).forceApprove(address(positionManager), a0);
        IERC20(t1).forceApprove(address(positionManager), a1);
        (lpTokenId, , , ) = positionManager.mint(
            INonfungiblePositionManager.MintParams({
                token0: t0, token1: t1, fee: feeTier, tickLower: tickLower, tickUpper: tickUpper,
                amount0Desired: a0, amount1Desired: a1, amount0Min: amount0Min, amount1Min: amount1Min,
                recipient: address(this), deadline: block.timestamp
            })
        );
        totalDeepenedJrok += jrokAmount;
        totalDeepenedWeth += wethAmount;
        seededJrok = jrokAmount;
        seededWeth = wethAmount;
        seedPriceX96 = _priceX96();
        pilotLightUntil = block.timestamp + PILOT_LIGHT_PERIOD;
        emit Seeded(pool, lpTokenId, jrokAmount, wethAmount);
    }

    /// @notice Once, after seed. Holds leftover premint and mint ETH out of `stoke`.
    function setDepthReserve(uint256 jrokAmount, uint256 wethAmount) external onlyRole(ADMIN_ROLE) nonReentrant {
        if (lpTokenId == 0) revert NotSeeded();
        if (depthReserved) revert AlreadySet();
        _wrapAll();
        if (jrokAmount > jrok.balanceOf(address(this))) revert NotEnoughFreeWeth();
        if (wethAmount > _freeWeth()) revert NotEnoughFreeWeth();
        reservedJrok = jrokAmount;
        reservedDepthWeth = wethAmount;
        depthReserved = true;
        emit DepthReserved(jrokAmount, wethAmount);
    }

    /// @notice Move a matched slice of the depth reserve into the LP. No burn and no zap.
    ///         WETH drawn is `jrokAmount * seededWeth / seededJrok`.
    function releaseDepth(uint256 jrokAmount) external onlyRole(ADMIN_ROLE) nonReentrant {
        if (!depthReserved) revert DepthNotReserved();
        if (jrokAmount == 0 || jrokAmount > reservedJrok) revert NothingToRelease();
        uint256 wethAmount = Math.mulDiv(jrokAmount, seededWeth, seededJrok);
        if (wethAmount == 0 || wethAmount > reservedDepthWeth) revert RatioShort();
        reservedJrok -= jrokAmount;
        reservedDepthWeth -= wethAmount;
        (uint256 jAdded, uint256 wAdded) = _addPair(jrokAmount, wethAmount);
        // A position that takes a few wei less must not leave that dust where stoke can burn it.
        if (jAdded < jrokAmount) reservedJrok += jrokAmount - jAdded;
        if (wAdded < wethAmount) reservedDepthWeth += wethAmount - wAdded;
        emit DepthReleased(jAdded, wAdded);
    }

    // ------------------------------------------------------------ inflows

    receive() external payable {
        emit ETHReceived(msg.sender, msg.value);
    }

    /// @notice Pull JROK from the caller (Junkie Wallet 2% fee, faction draft, donations).
    function collectJROKFee(uint256 amount) external override {
        jrok.safeTransferFrom(msg.sender, address(this), amount);
        emit JROKCollected(msg.sender, amount);
    }

    // ------------------------------------------------------------ stoke

    /// @notice True until the 30-day JROK lock ends. Time-based: the pool's JROK count only rises on dumps.
    function isPilotLight() public view returns (bool) {
        return pool == address(0) || block.timestamp < pilotLightUntil;
    }

    /// @notice Spot JROK price in WETH as bps of the seed price. 10_000 until a seed price exists.
    function priceBps() public view returns (uint256) {
        if (pool == address(0) || seedPriceX96 == 0) return BPS;
        uint256 p = _priceX96();
        return address(jrok) < address(weth) ? Math.mulDiv(p, BPS, seedPriceX96) : Math.mulDiv(seedPriceX96, BPS, p);
    }

    /// @notice The same ratio from the pool's TWAP_WINDOW average. This is what the governor is stamped with.
    function twapPriceBps() public view returns (uint256) {
        if (pool == address(0) || seedPriceX96 == 0) return BPS;
        (int24 tick, ) = _twapTick();
        return _tickBps(tick);
    }

    function deepenBps() public view returns (uint256) {
        return isPilotLight() ? PILOT_DEEPEN_BPS : MATURE_DEEPEN_BPS;
    }

    /**
     * @notice Keeper entry. Wraps ETH, collects LP fees, splits inventory, zaps the deepen slice into
     *         the LP and burns the rest. Both floor prices (1e18-scaled) are required. They bound each
     *         swap, and the call reverts up front if spot is already past either one.
     */
    function stoke(uint256 minJrokPerWeth, uint256 minWethPerJrok) external onlyRole(STOKER_ROLE) nonReentrant {
        if (address(swapRouter) == address(0) || address(positionManager) == address(0)) revert DexNotSet();
        if (lpTokenId == 0) revert NotSeeded();
        if (minJrokPerWeth == 0 || minWethPerJrok == 0) revert FloorRequired();
        if (_wethToJrok(1e18) < minJrokPerWeth || _jrokToWeth(1e18) < minWethPerJrok) revert PriceOutOfBand();

        _wrapAll();
        positionManager.collect(
            INonfungiblePositionManager.CollectParams({
                tokenId: lpTokenId, recipient: address(this),
                amount0Max: type(uint128).max, amount1Max: type(uint128).max
            })
        );

        uint256 w = _freeWeth();
        uint256 jBal = jrok.balanceOf(address(this));
        uint256 j = jBal > reservedJrok ? jBal - reservedJrok : 0;
        if (w == 0 && j == 0) revert NothingToStoke();

        uint256 bps = deepenBps();
        uint256 wDeepen;
        uint256 wPay;
        uint256 wBurn;
        if (!isPilotLight()) {
            wDeepen = (w * MATURE_DEEPEN_BPS) / BPS;
            wPay = (w * PAYOUT_BPS) / BPS;
            wBurn = w - wDeepen - wPay;
        } else {
            wDeepen = (w * bps) / BPS;
            wBurn = w - wDeepen;
        }
        if (wPay > 0) _payTreasury(wPay);
        uint256 jDeepen = (j * bps) / BPS;

        // Burn slice: WETH → JROK, then everything to 0xdead. JROK is never sold for the payout.
        uint256 burnAmt = j - jDeepen;
        if (wBurn > 0) burnAmt += _swap(address(weth), address(jrok), wBurn, minJrokPerWeth);
        if (burnAmt > 0) {
            jrok.safeTransfer(DEAD, burnAmt);
            totalBurned += burnAmt;
        }

        // Deepen slice: balance legs at spot, then add to the position.
        (uint256 jAdded, uint256 wAdded) = _zapAndDeepen(jDeepen, wDeepen, minJrokPerWeth, minWethPerJrok);
        emit Stoked(bps, burnAmt, jAdded, wAdded);
        _stampGovernor();
    }

    /// @notice Recovery buy-and-burn from the reserve. Only under DEFEND_TRIGGER_BPS of seed, once a day.
    function defend(uint256 minJrokPerWeth) external onlyRole(STOKER_ROLE) nonReentrant {
        if (address(swapRouter) == address(0)) revert DexNotSet();
        if (lpTokenId == 0) revert NotSeeded();
        if (minJrokPerWeth == 0) revert FloorRequired();
        if (_wethToJrok(1e18) < minJrokPerWeth) revert PriceOutOfBand();
        uint256 px = priceBps();
        if (px >= DEFEND_TRIGGER_BPS) revert PriceAboveTrigger();
        if (lastDefendAt != 0 && block.timestamp < lastDefendAt + DEFEND_COOLDOWN) revert DefendCooldown();
        uint256 amount = reserveWeth < DEFEND_DAILY_MAX ? reserveWeth : DEFEND_DAILY_MAX;
        if (amount == 0) revert NothingToDefend();

        reserveWeth -= amount;
        lastDefendAt = block.timestamp;
        uint256 bought = _swap(address(weth), address(jrok), amount, minJrokPerWeth);
        jrok.safeTransfer(DEAD, bought);
        totalBurned += bought;
        emit Defended(amount, bought, px);
        _stampGovernor();
    }

    // ------------------------------------------------------------ internals

    /// @dev Unwrap WETH and forward ETH, along with anything held back from an earlier failed send.
    ///      If the treasury refuses it, re-wrap and hold it in `reservedPayoutWeth` (outside
    ///      `_freeWeth`) for the next run, so a bad treasury address cannot stop the Furnace.
    function _payTreasury(uint256 wethAmount) internal {
        if (treasury == address(0)) revert TreasuryNotSet();
        uint256 amount = wethAmount + reservedPayoutWeth;
        weth.withdraw(amount);
        (bool ok, ) = treasury.call{value: amount, gas: TREASURY_GAS}("");
        if (ok) {
            reservedPayoutWeth = 0;
            emit TreasuryPaid(treasury, amount);
        } else {
            weth.deposit{value: amount}();
            reservedPayoutWeth = amount;
            emit TreasuryPaymentDeferred(amount);
        }
    }

    function _freeWeth() internal view returns (uint256) {
        uint256 bal = weth.balanceOf(address(this));
        uint256 held = reservedPayoutWeth + reserveWeth + reservedDepthWeth;
        return bal > held ? bal - held : 0;
    }

    /// @dev Stamps the average price, not spot. With too little history the last stamp stands.
    function _stampGovernor() internal {
        if (emissions == address(0) || seedPriceX96 == 0) return;
        (int24 tick, uint32 window) = _twapTick();
        if (window < MIN_TWAP_WINDOW) return;
        IEmissionsGovernor(emissions).stampGovernor(_tickBps(tick));
    }

    /// @dev Average tick over the last TWAP_WINDOW, or over all the history the pool holds if shorter.
    function _twapTick() internal view returns (int24 tick, uint32 window) {
        IUniswapV3PoolOracle p = IUniswapV3PoolOracle(pool);
        uint16 index;
        uint16 cardinality;
        (, tick, index, cardinality, , , ) = p.slot0();
        // Oldest observation: the slot after the newest, or slot 0 while the ring is still filling.
        (uint32 oldest, , , bool initialized) = p.observations((uint256(index) + 1) % cardinality);
        if (!initialized) (oldest, , , ) = p.observations(0);
        window = uint32(block.timestamp) - oldest;
        if (window > TWAP_WINDOW) window = TWAP_WINDOW;
        if (window == 0) return (tick, 0);

        uint32[] memory ago = new uint32[](2);
        ago[0] = window;
        (int56[] memory cum, ) = p.observe(ago);
        int56 delta = cum[1] - cum[0];
        int56 span = int56(uint56(window));
        tick = int24(delta / span);
        if (delta < 0 && delta % span != 0) tick--; // round toward minus infinity, as Uniswap does
    }

    /// @dev JROK price at `tick` as bps of the seed price: 1.0001^(ticks moved since seed), by squaring
    ///      in 1e18 fixed point. A tick up is JROK dearer when JROK is token0, cheaper when it is token1.
    function _tickBps(int24 tick) internal view returns (uint256) {
        int256 d = int256(tick) - int256(seedTick);
        if (address(jrok) > address(weth)) d = -d;
        uint256 n = d < 0 ? uint256(-d) : uint256(d);
        if (n > MAX_TICK_MOVE) n = MAX_TICK_MOVE;
        uint256 ratio = 1e18;
        for (uint256 b = 1.0001e18; n > 0; n >>= 1) {
            if (n & 1 == 1) ratio = (ratio * b) / 1e18;
            b = (b * b) / 1e18;
        }
        return d < 0 ? (BPS * 1e18) / ratio : (ratio * BPS) / 1e18;
    }

    /// @dev Add both legs at the amounts given. Reverts if the position manager refuses, so a release cannot drop its reserve.
    function _addPair(uint256 j, uint256 w) internal returns (uint256 jAdded, uint256 wAdded) {
        (address t0, ) = _sorted();
        (uint256 a0, uint256 a1) = t0 == address(jrok) ? (j, w) : (w, j);
        jrok.forceApprove(address(positionManager), j);
        IERC20(address(weth)).forceApprove(address(positionManager), w);
        (, uint256 used0, uint256 used1) = positionManager.increaseLiquidity(
            INonfungiblePositionManager.IncreaseLiquidityParams({
                tokenId: lpTokenId,
                amount0Desired: a0,
                amount1Desired: a1,
                amount0Min: (a0 * (BPS - ZAP_SLIPPAGE_BPS)) / BPS,
                amount1Min: (a1 * (BPS - ZAP_SLIPPAGE_BPS)) / BPS,
                deadline: block.timestamp
            })
        );
        (jAdded, wAdded) = t0 == address(jrok) ? (used0, used1) : (used1, used0);
        totalDeepenedJrok += jAdded;
        totalDeepenedWeth += wAdded;
    }

    function _zapAndDeepen(uint256 j, uint256 w, uint256 minJrokPerWeth, uint256 minWethPerJrok)
        internal
        returns (uint256 jAdded, uint256 wAdded)
    {
        if (j == 0 && w == 0) return (0, 0);
        uint256 wAsJ = _wethToJrok(w);
        uint256 half = (j + wAsJ) / 2;
        if (j > half) {
            uint256 sell = j - half;
            j -= sell;
            w += _swap(address(jrok), address(weth), sell, minWethPerJrok);
        } else if (wAsJ > half) {
            uint256 sell = w - _jrokToWeth(half);
            w -= sell;
            j += _swap(address(weth), address(jrok), sell, minJrokPerWeth);
        }

        // The balancing swap moved the price, so the two legs no longer match the pool. Fit them to
        // the pool's ratio as it is now. Whatever is left over waits for the next run.
        uint256 wNeed = _jrokToWeth(j);
        if (w > wNeed) w = wNeed;
        else j = _wethToJrok(w);
        if (j == 0 || w == 0) return (0, 0);

        (address t0, ) = _sorted();
        (uint256 a0, uint256 a1) = t0 == address(jrok) ? (j, w) : (w, j);
        jrok.forceApprove(address(positionManager), j);
        IERC20(address(weth)).forceApprove(address(positionManager), w);
        try positionManager.increaseLiquidity(
            INonfungiblePositionManager.IncreaseLiquidityParams({
                tokenId: lpTokenId, amount0Desired: a0, amount1Desired: a1,
                amount0Min: (a0 * (BPS - ZAP_SLIPPAGE_BPS)) / BPS,
                amount1Min: (a1 * (BPS - ZAP_SLIPPAGE_BPS)) / BPS,
                deadline: block.timestamp
            })
        ) returns (uint128, uint256 u0, uint256 u1) {
            (jAdded, wAdded) = t0 == address(jrok) ? (u0, u1) : (u1, u0);
            totalDeepenedJrok += jAdded;
            totalDeepenedWeth += wAdded;
        } catch {
            // A failed add must not stop the burn, the payout or the governor stamp.
            emit DeepenSkipped(j, w);
        }
    }

    function _swap(address tokenIn, address tokenOut, uint256 amountIn, uint256 minOutPerIn)
        internal
        returns (uint256)
    {
        return _swapFee(tokenIn, tokenOut, amountIn, minOutPerIn, feeTier);
    }

    function _swapFee(address tokenIn, address tokenOut, uint256 amountIn, uint256 minOutPerIn, uint24 fee)
        internal
        returns (uint256)
    {
        if (amountIn == 0) return 0;
        IERC20(tokenIn).forceApprove(address(swapRouter), amountIn);
        return swapRouter.exactInputSingle(
            ISwapRouter02.ExactInputSingleParams({
                tokenIn: tokenIn, tokenOut: tokenOut, fee: fee, recipient: address(this),
                amountIn: amountIn, amountOutMinimum: (amountIn * minOutPerIn) / 1e18, sqrtPriceLimitX96: 0
            })
        );
    }

    function _wrapAll() internal {
        uint256 bal = address(this).balance;
        if (bal > 0) weth.deposit{value: bal}();
    }

    function _sorted() internal view returns (address, address) {
        return address(jrok) < address(weth) ? (address(jrok), address(weth)) : (address(weth), address(jrok));
    }

    /// @dev token1-per-token0 price in Q96 from the pool's sqrtPriceX96.
    function _priceX96() internal view returns (uint256) {
        (uint160 sqrtP, , , , , , ) = IUniswapV3PoolOracle(pool).slot0();
        return Math.mulDiv(uint256(sqrtP), uint256(sqrtP), Q96);
    }

    function _wethToJrok(uint256 w) internal view returns (uint256) {
        if (w == 0) return 0;
        uint256 p = _priceX96();
        return address(jrok) < address(weth) ? Math.mulDiv(w, Q96, p) : Math.mulDiv(w, p, Q96);
    }

    function _jrokToWeth(uint256 j) internal view returns (uint256) {
        if (j == 0) return 0;
        uint256 p = _priceX96();
        return address(jrok) < address(weth) ? Math.mulDiv(j, p, Q96) : Math.mulDiv(j, Q96, p);
    }

    function _authorizeUpgrade(address newImplementation) internal override onlyRole(UPGRADER_ROLE) {}
}
