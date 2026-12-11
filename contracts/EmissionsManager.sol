// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "@openzeppelin/contracts-upgradeable/access/AccessControlUpgradeable.sol";
import "@openzeppelin/contracts-upgradeable/proxy/utils/UUPSUpgradeable.sol";
import "./JunkieRegistry.sol";

interface IJROKMinter {
    function mint(address to, uint256 amount) external;
    function totalSupply() external view returns (uint256);
    function MAX_SUPPLY() external view returns (uint256);
}

interface IStakingForEmissions {
    function jrokBalanceSnapshot(uint256 tokenId) external view returns (uint256);
    function overdriveLevel(uint256 tokenId) external view returns (uint256);
    function getNftBoosterBps(uint256 tokenId) external view returns (uint256);
    function getErc20BoosterBps(uint256 tokenId) external view returns (uint256);
    function getOgBoonBps(uint256 tokenId) external view returns (uint256);
    function stakingStartTime() external view returns (uint256);
}

/**
 * @title EmissionsManager
 * @notice Sole JROK minter. Reward math from TOKENOMICS.md — no faction / loyalty / war.
 *         The 3× cap clips time, stash, and partner tokens. The OG Pipe multiplies after that,
 *         then the partner NFT boost. Overdrive adds a rarity-base bonus after both.
 */
contract EmissionsManager is AccessControlUpgradeable, UUPSUpgradeable {
    bytes32 public constant ADMIN_ROLE = keccak256("ADMIN_ROLE");
    bytes32 public constant UPGRADER_ROLE = keccak256("UPGRADER_ROLE");
    /// @dev Granted to the Furnace. Stamps pool price vs seed price.
    bytes32 public constant GOVERNOR_ROLE = keccak256("GOVERNOR_ROLE");

    // --- Daily rates (TOKENOMICS) ---
    uint256 public constant COMMON_DAILY_RATE = 60 ether;
    uint256 public constant UNCOMMON_DAILY_RATE = 120 ether;
    uint256 public constant RARE_DAILY_RATE = 240 ether;
    uint256 public constant MYTHIC_DAILY_RATE = 600 ether;

    // --- Time-hold (persisted totalStakeDuration) ---
    uint256 public constant TIME_HOLD_TIER_1 = 90 days;
    uint256 public constant TIME_HOLD_TIER_2 = 180 days;
    uint256 public constant TIME_HOLD_TIER_3 = 365 days;
    uint256 public constant TIME_HOLD_BPS_0 = 10_000;
    uint256 public constant TIME_HOLD_BPS_1 = 12_500;
    uint256 public constant TIME_HOLD_BPS_2 = 15_000;
    uint256 public constant TIME_HOLD_BPS_3 = 20_000;

    // --- JROK balance tiers (Junkie Wallet) ---
    uint256 public constant JROK_TIER_1 = 500 ether;
    uint256 public constant JROK_TIER_2 = 2_500 ether;
    uint256 public constant JROK_TIER_3 = 5_000 ether;
    uint256 public constant JROK_TIER_4 = 25_000 ether;
    uint256 public constant JROK_BPS_0 = 10_000;
    uint256 public constant JROK_BPS_1 = 11_000;
    uint256 public constant JROK_BPS_2 = 12_500;
    uint256 public constant JROK_BPS_3 = 15_000;
    uint256 public constant JROK_BPS_4 = 20_000;

    // --- Boosters (per slot / caps; Staking owns registries) ---
    uint256 public constant BOOSTER_BPS_PER_SLOT = 500;
    uint256 public constant MAX_NFT_BOOSTER_BPS = 4_000;
    uint256 public constant MAX_ERC20_BOOSTER_BPS = 1_500;
    /// @dev Kept for ABI compatibility; equals MAX_ERC20_BOOSTER_BPS.
    uint256 public constant MAX_BOOSTER_BPS = 1_500;
    uint256 public constant OG_BOON_NONE_BPS = 10_000;
    uint256 public constant OG_BOON_GOLD_BPS = 17_500;
    uint256 public constant OG_BOON_DIAMOND_BPS = 25_000;

    // --- Halving ---
    uint256 public constant HALVING_PERIOD = 365 days;
    uint256 public constant MAX_EPOCH = 20;

    // --- Unstake sinks (exposed for Staking consumers) ---
    uint256 public constant UNSTAKING_DELAY = 72 hours;
    uint256 public constant RUSH_UNSTAKE_COST = 2_500 ether;
    uint256 public constant FACTION_DRAFT_BASE_COST = 2_000 ether;

    // --- Clock-in streak (Staking tracks the streak; each banked shift pays this share of base) ---
    uint256 public constant CLOCK_BONUS_BPS = 5_000;

    // --- Balance ---
    /// @dev timeHold × stash × partner tokens never pay more than 3× the rarity base.
    ///      The OG Pipe multiplies that clipped rate, then the partner NFT boost.
    ///      Neither multiplies Overdrive.
    uint256 public constant MAX_BOOST_BPS = 30_000;
    /// @dev Common attempt unit. Charged as nextLevel × this × rarity weight.
    uint256 public constant OVERDRIVE_BASE_COST = 48_000 ether;
    uint256 public constant OVERDRIVE_BONUS_1 = 5_000;
    uint256 public constant OVERDRIVE_BONUS_2 = 7_500;
    uint256 public constant OVERDRIVE_BONUS_3 = 10_000;
    uint256 public constant OVERDRIVE_BONUS_4 = 15_000;
    /// @dev Emissions follow pool price vs seed price, clamped to [25%, 100%].
    uint256 public constant GOVERNOR_FLOOR_BPS = 2_500;

    address public staking;
    address public registry;
    address public jrokToken;

    /// @dev Appended storage. `cum` = ∫ governor bps dt from t = 0, treating time before the first
    ///      stamp as 100%. Rewards over [a, b) pay (cum(b) − cum(a)) / (b − a) of the boosted rate.
    struct GovPoint {
        uint256 at;
        uint256 bps;
        uint256 cum;
    }
    GovPoint[] public govPoints;

    event StakingSet(address indexed staking);
    event RegistrySet(address indexed registry);
    event JrokTokenSet(address indexed jrok);
    event Minted(address indexed to, uint256 requested, uint256 minted);
    event GovernorStamped(uint256 priceBps, uint256 governorBps);

    error ZeroAddress();
    error OnlyStaking();
    error AlreadySet();

    modifier onlyStaking() {
        if (msg.sender != staking) revert OnlyStaking();
        _;
    }

    /// @custom:oz-upgrades-unsafe-allow constructor
    constructor() {
        _disableInitializers();
    }

    function initialize(address defaultAdmin) public initializer {
        __AccessControl_init();
        __UUPSUpgradeable_init();

        if (defaultAdmin == address(0)) revert ZeroAddress();
        _grantRole(DEFAULT_ADMIN_ROLE, defaultAdmin);
        _grantRole(ADMIN_ROLE, defaultAdmin);
        _grantRole(UPGRADER_ROLE, defaultAdmin);
    }

    function setStaking(address _staking) external onlyRole(ADMIN_ROLE) {
        if (_staking == address(0)) revert ZeroAddress();
        if (staking != address(0)) revert AlreadySet();
        staking = _staking;
        emit StakingSet(_staking);
    }

    function setRegistry(address _registry) external onlyRole(ADMIN_ROLE) {
        if (_registry == address(0)) revert ZeroAddress();
        if (registry != address(0)) revert AlreadySet();
        registry = _registry;
        emit RegistrySet(_registry);
    }

    function setJrokToken(address _jrok) external onlyRole(ADMIN_ROLE) {
        if (_jrok == address(0)) revert ZeroAddress();
        if (jrokToken != address(0)) revert AlreadySet();
        jrokToken = _jrok;
        emit JrokTokenSet(_jrok);
    }

    /**
     * @notice Soft-cap mint: mints min(amount, remaining supply). Only Staking may call.
     */
    function mintTo(address to, uint256 amount) external onlyStaking returns (uint256 minted) {
        if (to == address(0) || amount == 0) return 0;

        IJROKMinter jrok = IJROKMinter(jrokToken);
        uint256 supply = jrok.totalSupply();
        uint256 maxSupply = jrok.MAX_SUPPLY();
        if (supply >= maxSupply) {
            emit Minted(to, amount, 0);
            return 0;
        }

        uint256 remaining = maxSupply - supply;
        minted = amount > remaining ? remaining : amount;
        if (minted > 0) {
            jrok.mint(to, minted);
        }
        emit Minted(to, amount, minted);
    }

    /**
     * @notice Preview accrued rewards for a stake using TOKENOMICS stack.
     * @dev Stack: timeHold × jrokSnapshot × erc20Boosters, clipped at 3×, then × ogBoon × nftBoosters.
     *      Overdrive adds a share of the rarity base after the pipe and the NFT boost.
     *      JROK tier reads Staking's snapshot (set at stake / claim / withdraw), not the live balance.
     *      Halving is epoch-split: each second is divided by the divisor of the epoch it was earned in.
     */
    function previewRewards(
        address /* user */,
        uint256 tokenId,
        uint256 lastClaimTime,
        uint256 /* stakedAt */,
        uint256 totalStakeDuration
    ) external view returns (uint256) {
        if (lastClaimTime == 0 || lastClaimTime >= block.timestamp) return 0;
        uint256 dailyRate = _boostedDailyRate(tokenId, totalStakeDuration);
        uint256 start = IStakingForEmissions(staking).stakingStartTime();
        uint256 raw = _epochSplitRewards(dailyRate, lastClaimTime, block.timestamp, start) / 1 days;
        return (raw * governorBps(lastClaimTime, block.timestamp)) / 10_000;
    }

    // ------------------------------------------------------------ governor

    /// @notice Furnace keeper runs stamp pool price as bps of the seed price. Clamped to [25%, 100%].
    function stampGovernor(uint256 priceBps) external onlyRole(GOVERNOR_ROLE) {
        uint256 bps = priceBps > 10_000 ? 10_000 : priceBps;
        if (bps < GOVERNOR_FLOOR_BPS) bps = GOVERNOR_FLOOR_BPS;
        govPoints.push(GovPoint({at: block.timestamp, bps: bps, cum: _govIndex(block.timestamp)}));
        emit GovernorStamped(priceBps, bps);
    }

    /// @notice Time-weighted governor bps over [from, to). 10_000 before the first stamp.
    function governorBps(uint256 from, uint256 to) public view returns (uint256) {
        if (to <= from || govPoints.length == 0) return 10_000;
        return (_govIndex(to) - _govIndex(from)) / (to - from);
    }

    /// @notice Governor bps in force right now.
    function currentGovernorBps() external view returns (uint256) {
        uint256 n = govPoints.length;
        return n == 0 ? 10_000 : govPoints[n - 1].bps;
    }

    function govPointCount() external view returns (uint256) {
        return govPoints.length;
    }

    function _govIndex(uint256 t) internal view returns (uint256) {
        uint256 n = govPoints.length;
        if (n == 0 || t < govPoints[0].at) return t * 10_000;
        uint256 lo = 0;
        uint256 hi = n - 1;
        while (lo < hi) {
            uint256 mid = (lo + hi + 1) / 2;
            if (govPoints[mid].at <= t) lo = mid;
            else hi = mid - 1;
        }
        GovPoint storage p = govPoints[lo];
        return p.cum + p.bps * (t - p.at);
    }

    /// @notice Fully boosted JROK per day for a token right now, after the current halving.
    function boostedDailyRate(uint256 tokenId, uint256 totalStakeDuration) external view returns (uint256) {
        uint256 start = IStakingForEmissions(staking).stakingStartTime();
        return _boostedDailyRate(tokenId, totalStakeDuration) / getHalvingDivisor(start);
    }

    /// @notice JROK owed for `shifts` banked clock-in days: CLOCK_BONUS_BPS of base rate each, after halving.
    function clockBonus(uint256 tokenId, uint256 shifts) external view returns (uint256) {
        if (shifts == 0) return 0;
        uint256 base = _dailyRate(JunkieRegistry(registry).getRarity(tokenId));
        uint256 start = IStakingForEmissions(staking).stakingStartTime();
        return (base * shifts * CLOCK_BONUS_BPS) / 10_000 / getHalvingDivisor(start);
    }

    /// @dev Time, stash, and partner tokens clip at MAX_BOOST_BPS. The pipe multiplies that
    ///      result, then the partner NFT boost. A level then adds bonus bps of the rarity base
    ///      when the snapshot is still tier 4. The caller halves and governs this rate. Clock-in does not.
    function _boostedDailyRate(uint256 tokenId, uint256 totalStakeDuration) internal view returns (uint256) {
        uint256 base = _dailyRate(JunkieRegistry(registry).getRarity(tokenId));
        uint256 dailyRate = (base * getTimeHoldMultiplier(totalStakeDuration)) / 10_000;
        uint256 jrokBal = IStakingForEmissions(staking).jrokBalanceSnapshot(tokenId);
        dailyRate = (dailyRate * getJrokBalanceMultiplier(jrokBal)) / 10_000;
        dailyRate = (dailyRate * (10_000 + getErc20BoosterBps(tokenId))) / 10_000;
        uint256 cap = (base * MAX_BOOST_BPS) / 10_000;
        if (dailyRate > cap) dailyRate = cap;
        dailyRate = (dailyRate * getOgBoonBps(tokenId)) / 10_000;
        dailyRate = (dailyRate * (10_000 + getNftBoosterBps(tokenId))) / 10_000;

        uint256 level = IStakingForEmissions(staking).overdriveLevel(tokenId);
        if (level > 0 && jrokBal >= JROK_TIER_4) {
            dailyRate += (base * overdriveBonusBps(level)) / 10_000;
        }
        return dailyRate;
    }

    /// @notice Rarity-base bonus for a level. 0 at level 0. 50% / 75% / 100% / 150% of base.
    function overdriveBonusBps(uint256 level) public pure returns (uint256) {
        if (level == 1) return OVERDRIVE_BONUS_1;
        if (level == 2) return OVERDRIVE_BONUS_2;
        if (level == 3) return OVERDRIVE_BONUS_3;
        if (level >= 4) return OVERDRIVE_BONUS_4;
        return 0;
    }

    /// @notice Staking refuses a Junkie until this is true. Reward math reverts without a rarity.
    function isRarityAssigned(uint256 tokenId) external view returns (bool) {
        return registry != address(0) && JunkieRegistry(registry).rarityAssigned(tokenId);
    }

    /// @notice 1 / 2 / 4 / 10, matching the daily rates. Common when the registry is unset.
    function rarityWeight(uint256 tokenId) public view returns (uint256) {
        if (registry == address(0)) return 1;
        JunkieRegistry.Rarity r = JunkieRegistry(registry).getRarity(tokenId);
        if (r == JunkieRegistry.Rarity.UNCOMMON) return 2;
        if (r == JunkieRegistry.Rarity.RARE) return 4;
        if (r == JunkieRegistry.Rarity.MYTHIC) return 10;
        return 1;
    }

    /// @notice JROK pulled for an attempt to reach `nextLevel`.
    function overdriveAttemptCost(uint256 tokenId, uint256 nextLevel) public view returns (uint256) {
        return nextLevel * OVERDRIVE_BASE_COST * rarityWeight(tokenId);
    }

    /// @dev Sum of boostedDailyRate × seconds / 2^epoch over each halving epoch in [from, to). Not yet /1 day.
    function _epochSplitRewards(uint256 rate, uint256 from, uint256 to, uint256 start)
        internal
        pure
        returns (uint256 total)
    {
        if (start == 0) return rate * (to - from);
        uint256 t = from;
        while (t < to) {
            uint256 epoch = t <= start ? 0 : (t - start) / HALVING_PERIOD;
            uint256 epochEnd = start + (epoch + 1) * HALVING_PERIOD;
            uint256 sliceEnd = epochEnd < to ? epochEnd : to;
            if (epoch > MAX_EPOCH) epoch = MAX_EPOCH;
            total += (rate * (sliceEnd - t)) >> epoch;
            t = sliceEnd;
        }
    }

    function getTimeHoldMultiplier(uint256 totalStakeDuration) public pure returns (uint256) {
        if (totalStakeDuration >= TIME_HOLD_TIER_3) return TIME_HOLD_BPS_3;
        if (totalStakeDuration >= TIME_HOLD_TIER_2) return TIME_HOLD_BPS_2;
        if (totalStakeDuration >= TIME_HOLD_TIER_1) return TIME_HOLD_BPS_1;
        return TIME_HOLD_BPS_0;
    }

    function getJrokBalanceMultiplier(uint256 balance) public pure returns (uint256) {
        if (balance >= JROK_TIER_4) return JROK_BPS_4;
        if (balance >= JROK_TIER_3) return JROK_BPS_3;
        if (balance >= JROK_TIER_2) return JROK_BPS_2;
        if (balance >= JROK_TIER_1) return JROK_BPS_1;
        return JROK_BPS_0;
    }

    function getNftBoosterBps(uint256 tokenId) public view returns (uint256) {
        if (staking == address(0)) return 0;
        uint256 bps = IStakingForEmissions(staking).getNftBoosterBps(tokenId);
        return bps > MAX_NFT_BOOSTER_BPS ? MAX_NFT_BOOSTER_BPS : bps;
    }

    function getErc20BoosterBps(uint256 tokenId) public view returns (uint256) {
        if (staking == address(0)) return 0;
        uint256 bps = IStakingForEmissions(staking).getErc20BoosterBps(tokenId);
        return bps > MAX_ERC20_BOOSTER_BPS ? MAX_ERC20_BOOSTER_BPS : bps;
    }

    function getOgBoonBps(uint256 tokenId) public view returns (uint256) {
        if (staking == address(0)) return OG_BOON_NONE_BPS;
        return IStakingForEmissions(staking).getOgBoonBps(tokenId);
    }

    /**
     * @notice Halving divisor = 2^epoch, epoch capped at MAX_EPOCH.
     */
    function getHalvingDivisor(uint256 stakingStartTime) public view returns (uint256) {
        if (stakingStartTime == 0 || block.timestamp <= stakingStartTime) return 1;
        uint256 epoch = (block.timestamp - stakingStartTime) / HALVING_PERIOD;
        if (epoch > MAX_EPOCH) epoch = MAX_EPOCH;
        return 1 << epoch;
    }

    function _dailyRate(JunkieRegistry.Rarity rarity) internal pure returns (uint256) {
        if (rarity == JunkieRegistry.Rarity.COMMON) return COMMON_DAILY_RATE;
        if (rarity == JunkieRegistry.Rarity.UNCOMMON) return UNCOMMON_DAILY_RATE;
        if (rarity == JunkieRegistry.Rarity.RARE) return RARE_DAILY_RATE;
        if (rarity == JunkieRegistry.Rarity.MYTHIC) return MYTHIC_DAILY_RATE;
        return COMMON_DAILY_RATE;
    }

    function _authorizeUpgrade(address newImplementation) internal override onlyRole(UPGRADER_ROLE) {}
}
