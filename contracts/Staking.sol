// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "@openzeppelin/contracts-upgradeable/access/AccessControlUpgradeable.sol";
import "@openzeppelin/contracts-upgradeable/utils/PausableUpgradeable.sol";
import "@openzeppelin/contracts-upgradeable/utils/ReentrancyGuardUpgradeable.sol";
import "@openzeppelin/contracts-upgradeable/proxy/utils/UUPSUpgradeable.sol";
import "@openzeppelin/contracts/token/ERC721/IERC721.sol";
import "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import "@openzeppelin/contracts/token/ERC1155/IERC1155.sol";
import "@openzeppelin/contracts/utils/math/Math.sol";

interface IERC6551RegistryHJ {
    function createAccount(
        address implementation,
        uint256 chainId,
        address tokenContract,
        uint256 tokenId,
        uint256 salt,
        bytes calldata initData
    ) external returns (address);
    function account(
        address implementation,
        uint256 chainId,
        address tokenContract,
        uint256 tokenId,
        uint256 salt
    ) external view returns (address);
}

interface IJunkieWalletInit {
    function stakingManager() external view returns (address);
    function withdrawERC20(address token, address to, uint256 amount) external;
    function withdrawETH(address to, uint256 amount) external;
    function withdrawERC20NoFee(address token, address to, uint256 amount) external;
    function withdrawERC1155(
        address token,
        address to,
        uint256 id,
        uint256 amount,
        bytes calldata data
    ) external;
    function withdrawERC1155Batch(
        address token,
        address to,
        uint256[] calldata ids,
        uint256[] calldata amounts,
        bytes calldata data
    ) external;
}

interface IJROKMover {
    function moveBetween(address from, address to, uint256 amount) external;
}

interface IEmissionsManager {
    function previewRewards(
        address user,
        uint256 tokenId,
        uint256 lastClaimTime,
        uint256 stakedAt,
        uint256 totalStakeDuration
    ) external view returns (uint256);
    function mintTo(address to, uint256 amount) external returns (uint256);
    function UNSTAKING_DELAY() external view returns (uint256);
    function RUSH_UNSTAKE_COST() external view returns (uint256);
    function getJrokBalanceMultiplier(uint256 balance) external pure returns (uint256);
    function rarityWeight(uint256 tokenId) external view returns (uint256);
    function clockBonus(uint256 tokenId, uint256 shifts) external view returns (uint256);
    function boostedDailyRate(uint256 tokenId, uint256 totalStakeDuration) external view returns (uint256);
    function overdriveAttemptCost(uint256 tokenId, uint256 nextLevel) external view returns (uint256);
    function overdriveBonusBps(uint256 level) external pure returns (uint256);
    function isRarityAssigned(uint256 tokenId) external view returns (bool);
    function registry() external view returns (address);
}

interface IFactionDraft {
    function draftFactionForStaker(uint256 tokenId, uint8 faction, address staker) external returns (uint256);
}

/**
 * @title Staking
 * @notice Custodial NFT staking → EmissionsManager → JROK to Junkie Wallet.
 *         Booster Registry (8 NFT + 3 ERC-20) + OG Boon (Pipes). 72h unstake / rush burn.
 * @dev Closed-loop guards: JROK stash and boosts are snapshotted at stake/claim/withdraw (nothing
 *      dropped in before a claim pays for the window behind it), boosters are locked in the TBA
 *      while trapped, a pending unstake earns nothing, and every Junkie carries its own
 *      30-day JROK lock on top of the global launch lock. 2% exit fee and faction drafts go to Furnace.
 */
contract Staking is
    AccessControlUpgradeable,
    PausableUpgradeable,
    ReentrancyGuardUpgradeable,
    UUPSUpgradeable
{
    using SafeERC20 for IERC20;

    bytes32 public constant ADMIN_ROLE = keccak256("ADMIN_ROLE");
    bytes32 public constant UPGRADER_ROLE = keccak256("UPGRADER_ROLE");

    uint256 public constant INITIAL_LOCK_PERIOD = 30 days;
    uint256 public constant MAX_NFT_BOOSTERS = 8;
    uint256 public constant MAX_ERC20_BOOSTERS = 3;
    uint256 public constant BOOSTER_BPS_PER_SLOT = 500;
    uint256 public constant MAX_NFT_BOOSTER_BPS = 4_000;
    uint256 public constant MAX_ERC20_BOOSTER_BPS = 1_500;
    /// @dev Kept for ABI compatibility; equals MAX_ERC20_BOOSTER_BPS.
    uint256 public constant MAX_BOOSTER_BPS = 1_500;
    uint256 public constant OG_PIPE_DIAMOND_ID = 1;
    uint256 public constant OG_PIPE_GOLD_ID = 2;
    uint256 public constant OG_BOON_NONE_BPS = 10_000;
    uint256 public constant OG_BOON_GOLD_BPS = 17_500;
    uint256 public constant OG_BOON_DIAMOND_BPS = 25_000;
    address public constant BURN_ADDRESS = 0x000000000000000000000000000000000000dEaD;
    // --- Clock-in streak ---
    uint256 public constant CLOCK_MIN_GAP = 20 hours;
    uint256 public constant CLOCK_MAX_GAP = 48 hours;
    uint256 public constant CLOCK_SAVE_GAP = 96 hours;
    uint256 public constant CLOCK_STREAK_DAYS = 7;
    uint256 public constant STREAK_SAVE_DAYS = 2;
    // --- Overdrive (rescaled from CJSC 1_000_000 ATH by 60/1250) ---
    uint256 public constant OVERDRIVE_MAX_LEVEL = 4;
    uint256 public constant OVERDRIVE_BASE_COST = 48_000 ether;
    uint256 public constant OVERDRIVE_MIN_SNAPSHOT = 25_000 ether;
    uint256 public constant OVERDRIVE_SUCCESS_1 = 9_000;
    uint256 public constant OVERDRIVE_SUCCESS_2 = 7_000;
    uint256 public constant OVERDRIVE_SUCCESS_3 = 5_000;
    uint256 public constant OVERDRIVE_SUCCESS_4 = 3_000;
    uint8 public constant AURA_POWER = 1;
    uint8 public constant AURA_RASTA = 2;
    uint8 public constant AURA_STORM = 3;

    IERC721 public nftContract;
    address public jrokToken;
    address public emissionsManager;
    IERC6551RegistryHJ public registry;
    address public accountImplementation;
    /// @dev Single post-mint sink (formerly buybackTreasury slot). Read live by every Junkie Wallet.
    address public furnace;

    uint256 public stakingStartTime;
    uint256 public totalStaked;

    struct StakeInfo {
        uint256 tokenId;
        uint256 stakedAt;
        uint256 unstakeRequestedAt;
        uint256 lastClaimTime;
        bool isStaked;
    }

    mapping(address => mapping(uint256 => StakeInfo)) public stakes;
    mapping(address => mapping(uint256 => uint256)) public cumulativeStakeDuration;
    mapping(address => uint256[]) public userStakedTokens;
    mapping(uint256 => address) public tokenBoundAccounts;
    mapping(address => bool) public isTBAAccount;
    mapping(uint256 => address) public tokenStaker;

    struct NftBooster {
        address collection;
        bool active;
    }

    struct Erc20Booster {
        address token;
        uint256 threshold;
        bool active;
    }

    NftBooster[3] public nftBoosters;
    Erc20Booster[3] public erc20Boosters;

    // --- Appended storage (UUPS-safe) ---
    NftBooster[5] private _nftBoostersExtra; // indices 3..7
    address public ogPipes;
    /// @dev JROK held in the TBA as of the last stake / claim / Staking-routed withdraw.
    mapping(uint256 => uint256) public jrokBalanceSnapshot;
    /// @dev Per-Junkie JROK unlock timestamp (stakedAt + INITIAL_LOCK_PERIOD).
    mapping(uint256 => uint256) public jrokUnlockAt;
    /// @dev Appended storage. Streams the stock-token payout. Zero until set.
    address public communityPot;
    /// @dev Appended storage. Clock-in streak: last punch, consecutive days, banked bonus days.
    mapping(uint256 => uint256) public lastClockIn;
    mapping(uint256 => uint256) public clockStreak;
    mapping(uint256 => uint256) public bonusShifts;
    /// @dev Appended storage. Level resets on unstake. Pending request stores the hash block, next level, and chance.
    mapping(uint256 => uint256) public overdriveLevel;
    /// @dev Kept so the upgrade layout does not shift. The roll does not use it.
    uint256 public overdriveNonce;
    mapping(uint256 => uint256) public overdriveRequestBlock;
    mapping(uint256 => uint256) private _pendingNextLevel;
    mapping(uint256 => uint256) private _pendingChance;
    /// @dev Appended storage. 0 none, 1 CCFF00 Power, 2 RASTA, 3 $JROK Storm. Resets on unstake.
    mapping(uint256 => uint8) public levelAura;
    /// @dev Appended storage. Boosts held as of the last stake / claim / Staking-routed JROK withdraw.
    struct BoostSnapshot {
        uint32 nftBps;
        uint32 erc20Bps;
        uint32 ogBoonBps;
    }
    mapping(uint256 => BoostSnapshot) public boostSnapshot;

    event StakingStarted(uint256 timestamp);
    event ClockedIn(uint256 indexed tokenId, uint256 streak);
    event StreakSaved(uint256 indexed tokenId, uint256 fee);
    event FurnaceSet(address indexed furnace);
    event CommunityPotSet(address indexed pot);
    event JrokSnapshot(uint256 indexed tokenId, uint256 balance);
    event Staked(address indexed user, uint256 indexed tokenId, uint256 timestamp);
    event UnstakeRequested(address indexed user, uint256 indexed tokenId, uint256 timestamp);
    event UnstakeCancelled(address indexed user, uint256 indexed tokenId, uint256 timestamp);
    event Unstaked(address indexed user, uint256 indexed tokenId, uint256 timestamp);
    event RushUnstaked(address indexed user, uint256 indexed tokenId, uint256 jrokBurned);
    event RewardsClaimed(address indexed user, uint256 indexed tokenId, uint256 amount);
    event JunkieWalletCreated(uint256 indexed tokenId, address wallet);
    event NftBoosterSet(uint256 indexed index, address collection, bool active);
    event Erc20BoosterSet(uint256 indexed index, address token, uint256 threshold, bool active);
    event OgPipesSet(address indexed pipes);
    event OverdriveRequested(uint256 indexed tokenId, uint256 nextLevel, uint256 cost, uint256 successBps);
    event JrokMoved(address indexed staker, uint256 indexed fromId, uint256 indexed toId, uint256 amount);
    event OverdriveSettled(uint256 indexed tokenId, uint256 nextLevel, bool success, uint256 roll);
    event LevelAuraSet(uint256 indexed tokenId, uint8 auraId);

    error StakingNotStarted();
    error NotTokenOwner();
    error AlreadyStaked();
    error NotStaked();
    error UnstakeDelayNotMet();
    error UnstakeNotRequested();
    error ZeroAddress();
    error InvalidBoosterIndex();
    error WalletNotSet();
    error BadWallet();
    error TooSoon();
    error TooLate();
    error UnstakePending();
    error OverdrivePending();
    error MaxOverdriveLevelReached();
    error SnapshotBelowTier();
    error NoOverdriveRequest();
    error OverdriveNotReady();
    error AuraNotUnlocked();
    error RarityNotAssigned();
    error AlreadySet();
    error SameJunkie();
    error ZeroAmount();
    error StashTooLow();
    error JrokStillLocked();

    /// @custom:oz-upgrades-unsafe-allow constructor
    constructor() {
        _disableInitializers();
    }

    function initialize(
        address _nft,
        address _jrok,
        address _emissions,
        address _registry,
        address _accountImpl,
        address defaultAdmin
    ) public initializer {
        __AccessControl_init();
        __Pausable_init();
        __ReentrancyGuard_init();
        __UUPSUpgradeable_init();

        if (
            _nft == address(0) ||
            _jrok == address(0) ||
            _emissions == address(0) ||
            _registry == address(0) ||
            _accountImpl == address(0) ||
            defaultAdmin == address(0)
        ) revert ZeroAddress();

        nftContract = IERC721(_nft);
        jrokToken = _jrok;
        emissionsManager = _emissions;
        registry = IERC6551RegistryHJ(_registry);
        accountImplementation = _accountImpl;

        _grantRole(DEFAULT_ADMIN_ROLE, defaultAdmin);
        _grantRole(ADMIN_ROLE, defaultAdmin);
        _grantRole(UPGRADER_ROLE, defaultAdmin);
    }

    function startStaking() external onlyRole(ADMIN_ROLE) {
        if (stakingStartTime == 0) {
            stakingStartTime = block.timestamp;
            emit StakingStarted(block.timestamp);
        }
    }

    /// @notice Once. Every Junkie Wallet reads its fee sink from here.
    function setFurnace(address _furnace) external onlyRole(ADMIN_ROLE) {
        if (_furnace == address(0)) revert ZeroAddress();
        if (furnace != address(0)) revert AlreadySet();
        furnace = _furnace;
        emit FurnaceSet(_furnace);
    }

    function setCommunityPot(address pot) external onlyRole(ADMIN_ROLE) {
        if (pot == address(0)) revert ZeroAddress();
        communityPot = pot;
        emit CommunityPotSet(pot);
    }

    function setAccountImplementation(address impl) external onlyRole(ADMIN_ROLE) {
        if (impl == address(0)) revert ZeroAddress();
        accountImplementation = impl;
    }

    function isLockPeriodOver() public view returns (bool) {
        if (stakingStartTime == 0) return false;
        return block.timestamp >= stakingStartTime + INITIAL_LOCK_PERIOD;
    }

    function lockTimeRemaining() public view returns (uint256) {
        if (stakingStartTime == 0) return INITIAL_LOCK_PERIOD;
        uint256 end = stakingStartTime + INITIAL_LOCK_PERIOD;
        if (block.timestamp >= end) return 0;
        return end - block.timestamp;
    }

    /// @notice JROK may leave this Junkie's wallet only after the global launch lock AND its own 30-day lock.
    function isJrokUnlocked(uint256 tokenId) public view returns (bool) {
        return isLockPeriodOver() && block.timestamp >= jrokUnlockAt[tokenId];
    }

    /// @notice True for OG Pipes and any active NFT / ERC-20 booster — frozen in the TBA while trapped.
    function isBoosterAsset(address asset) public view returns (bool) {
        if (asset == address(0)) return false;
        if (asset == ogPipes) return true;
        for (uint256 i = 0; i < MAX_NFT_BOOSTERS; i++) {
            NftBooster memory b = _nftBoosterAt(i);
            if (b.active && b.collection == asset) return true;
        }
        for (uint256 i = 0; i < MAX_ERC20_BOOSTERS; i++) {
            if (erc20Boosters[i].active && erc20Boosters[i].token == asset) return true;
        }
        return false;
    }

    function getOrCreateTBA(uint256 tokenId) public returns (address) {
        if (tokenBoundAccounts[tokenId] != address(0)) {
            return tokenBoundAccounts[tokenId];
        }

        address wallet = registry.createAccount(
            accountImplementation,
            block.chainid,
            address(nftContract),
            tokenId,
            0,
            ""
        );
        if (IJunkieWalletInit(wallet).stakingManager() != address(this)) revert BadWallet();

        tokenBoundAccounts[tokenId] = wallet;
        isTBAAccount[wallet] = true;
        emit JunkieWalletCreated(tokenId, wallet);
        return wallet;
    }

    function getTBA(uint256 tokenId) public view returns (address) {
        address stored = tokenBoundAccounts[tokenId];
        if (stored != address(0)) return stored;
        return registry.account(
            accountImplementation,
            block.chainid,
            address(nftContract),
            tokenId,
            0
        );
    }

    function stake(uint256 tokenId) external nonReentrant whenNotPaused {
        if (stakingStartTime == 0) revert StakingNotStarted();
        if (nftContract.ownerOf(tokenId) != msg.sender) revert NotTokenOwner();
        if (stakes[msg.sender][tokenId].isStaked) revert AlreadyStaked();
        // Without a rarity every claim and unstake would revert, and the Junkie would be stuck here.
        if (!IEmissionsManager(emissionsManager).isRarityAssigned(tokenId)) revert RarityNotAssigned();

        getOrCreateTBA(tokenId);

        stakes[msg.sender][tokenId] = StakeInfo({
            tokenId: tokenId,
            stakedAt: block.timestamp,
            unstakeRequestedAt: 0,
            lastClaimTime: block.timestamp,
            isStaked: true
        });
        tokenStaker[tokenId] = msg.sender;
        userStakedTokens[msg.sender].push(tokenId);
        totalStaked++;
        jrokUnlockAt[tokenId] = block.timestamp + INITIAL_LOCK_PERIOD;
        delete lastClockIn[tokenId];
        delete clockStreak[tokenId];
        _snapshot(tokenId);

        nftContract.transferFrom(msg.sender, address(this), tokenId);
        emit Staked(msg.sender, tokenId, block.timestamp);
    }

    /// @notice Not pausable: a pause never stops a holder from starting an exit.
    function requestUnstake(uint256 tokenId) external nonReentrant {
        StakeInfo storage info = stakes[msg.sender][tokenId];
        if (!info.isStaked) revert NotStaked();
        if (info.unstakeRequestedAt != 0) revert UnstakePending();
        _claimRewards(msg.sender, tokenId);
        info.unstakeRequestedAt = block.timestamp;
        emit UnstakeRequested(msg.sender, tokenId, block.timestamp);
    }

    /// @notice Back to work. The pending time earned nothing and does not count toward time-hold.
    ///         A later exit needs a fresh request and the full delay.
    function cancelUnstake(uint256 tokenId) external nonReentrant whenNotPaused {
        StakeInfo storage info = stakes[msg.sender][tokenId];
        if (!info.isStaked) revert NotStaked();
        if (info.unstakeRequestedAt == 0) revert UnstakeNotRequested();
        info.stakedAt += block.timestamp - info.unstakeRequestedAt;
        info.lastClaimTime = block.timestamp;
        info.unstakeRequestedAt = 0;
        _snapshot(tokenId);
        emit UnstakeCancelled(msg.sender, tokenId, block.timestamp);
    }

    function unstake(uint256 tokenId) external nonReentrant {
        StakeInfo storage info = stakes[msg.sender][tokenId];
        if (!info.isStaked) revert NotStaked();
        if (info.unstakeRequestedAt == 0) revert UnstakeNotRequested();

        uint256 delay = IEmissionsManager(emissionsManager).UNSTAKING_DELAY();
        if (block.timestamp < info.unstakeRequestedAt + delay) revert UnstakeDelayNotMet();

        _claimRewards(msg.sender, tokenId);
        _finalizeUnstake(msg.sender, tokenId);
        emit Unstaked(msg.sender, tokenId, block.timestamp);
    }

    /// @notice Burn from this Junkie Wallet to skip the unstake delay. Paid before the claim,
    ///         so rewards cooked in this call neither raise the fee nor cover it.
    function rushUnstake(uint256 tokenId) external nonReentrant whenNotPaused {
        StakeInfo storage info = stakes[msg.sender][tokenId];
        if (!info.isStaked) revert NotStaked();

        address wallet = tokenBoundAccounts[tokenId];
        if (wallet == address(0)) revert WalletNotSet();
        uint256 cost = rushUnstakeCost(tokenId);
        if (IERC20(jrokToken).balanceOf(wallet) < cost) revert StashTooLow();
        IJROKMover(jrokToken).moveBetween(wallet, BURN_ADDRESS, cost);

        _claimRewards(msg.sender, tokenId);
        _finalizeUnstake(msg.sender, tokenId);
        emit RushUnstaked(msg.sender, tokenId, cost);
    }

    function claimRewards(uint256 tokenId) external nonReentrant whenNotPaused {
        if (!stakes[msg.sender][tokenId].isStaked) revert NotStaked();
        _claimRewards(msg.sender, tokenId);
    }

    function claimAllRewards() external nonReentrant whenNotPaused {
        uint256[] storage tokens = userStakedTokens[msg.sender];
        for (uint256 i = 0; i < tokens.length; i++) {
            if (stakes[msg.sender][tokens[i]].isStaked) {
                _claimRewards(msg.sender, tokens[i]);
            }
        }
    }

    /// @notice Daily punch for staked Junkies. 20h min gap, >48h resets. From the 7th day in a row
    ///         each punch banks one bonus shift (CLOCK_BONUS_BPS of base), paid on the next claim.
    function clockIn(uint256[] calldata tokenIds) external nonReentrant whenNotPaused {
        for (uint256 i = 0; i < tokenIds.length; i++) _punch(tokenIds[i], false);
    }

    /// @notice Missed a day (48h–96h gap)? Pay STREAK_SAVE_DAYS × boosted daily rate in JROK from the
    ///         caller's EOA to the Furnace and keep the streak. The missed day earns nothing.
    function saveStreak(uint256[] calldata tokenIds) external nonReentrant whenNotPaused {
        if (furnace == address(0)) revert ZeroAddress();
        for (uint256 i = 0; i < tokenIds.length; i++) {
            uint256 tokenId = tokenIds[i];
            uint256 fee = STREAK_SAVE_DAYS
                * IEmissionsManager(emissionsManager).boostedDailyRate(tokenId, _durationAt(msg.sender, tokenId, block.timestamp));
            _punch(tokenId, true);
            if (fee > 0) IERC20(jrokToken).safeTransferFrom(msg.sender, furnace, fee);
            emit StreakSaved(tokenId, fee);
        }
    }

    /// @notice Same 48h–96h save, paid from the Junkie Wallet. No approval and no 2% fee.
    ///         Claims first, so the open cook can cover the fee and pays at the old stash.
    function saveStreakFromWallet(uint256[] calldata tokenIds) external nonReentrant whenNotPaused {
        if (furnace == address(0)) revert ZeroAddress();
        for (uint256 i = 0; i < tokenIds.length; i++) {
            uint256 tokenId = tokenIds[i];
            StakeInfo storage info = stakes[msg.sender][tokenId];
            if (!info.isStaked) revert NotStaked();
            if (info.unstakeRequestedAt != 0) revert UnstakePending();
            address wallet = tokenBoundAccounts[tokenId];
            if (wallet == address(0)) revert WalletNotSet();

            _claimRewards(msg.sender, tokenId);
            uint256 fee = STREAK_SAVE_DAYS
                * IEmissionsManager(emissionsManager).boostedDailyRate(tokenId, _durationAt(msg.sender, tokenId, block.timestamp));
            if (fee > 0) {
                if (IERC20(jrokToken).balanceOf(wallet) < fee) revert StashTooLow();
                IJROKMover(jrokToken).moveBetween(wallet, furnace, fee);
                _snapshot(tokenId);
            }
            _punch(tokenId, true);
            emit StreakSaved(tokenId, fee);
        }
    }

    /// @notice Burn to skip the unstake delay. Base × rarity weight × live Junkie-wallet stash tier.
    ///         Read before the rush claim, so the payout in this transaction does not raise the fee.
    function rushUnstakeCost(uint256 tokenId) public view returns (uint256) {
        address wallet = getTBA(tokenId);
        uint256 bal = wallet == address(0) ? 0 : IERC20(jrokToken).balanceOf(wallet);
        IEmissionsManager emissions = IEmissionsManager(emissionsManager);
        return emissions.RUSH_UNSTAKE_COST() * emissions.rarityWeight(tokenId) * emissions.getJrokBalanceMultiplier(bal) / 10_000;
    }

    /// @notice Equip an aura this level has unlocked. Level 2 is Power, 3 adds RASTA, 4 adds $JROK Storm.
    function setLevelAura(uint256 tokenId, uint8 auraId) external nonReentrant whenNotPaused {
        StakeInfo storage info = stakes[msg.sender][tokenId];
        if (!info.isStaked) revert NotStaked();
        if (info.unstakeRequestedAt != 0) revert UnstakePending();
        if (!_auraUnlocked(overdriveLevel[tokenId], auraId)) revert AuraNotUnlocked();
        levelAura[tokenId] = auraId;
        emit LevelAuraSet(tokenId, auraId);
    }

    /// @notice Next attempt: level, next level, cost, success bps, rarity-base bonus bps that level pays.
    ///         At max level, cost and success bps are 0 and the bonus bps are the current level.
    function getOverdriveQuote(uint256 tokenId)
        external
        view
        returns (uint256 level, uint256 nextLevel, uint256 cost, uint256 successBps, uint256 multiplierBps)
    {
        level = overdriveLevel[tokenId];
        if (level >= OVERDRIVE_MAX_LEVEL) {
            return (level, level, 0, 0, IEmissionsManager(emissionsManager).overdriveBonusBps(level));
        }
        nextLevel = level + 1;
        cost = IEmissionsManager(emissionsManager).overdriveAttemptCost(tokenId, nextLevel);
        successBps = _overdriveChance(nextLevel);
        multiplierBps = IEmissionsManager(emissionsManager).overdriveBonusBps(nextLevel);
    }

    /// @notice Move JROK from one trapped Junkie to another of the same holder. No 2% fee.
    ///         Claims both first so the open window pays at the old stash.
    function transferJrokToJunkie(uint256 fromId, uint256 toId, uint256 amount) external nonReentrant whenNotPaused {
        if (fromId == toId) revert SameJunkie();
        if (amount == 0) revert ZeroAmount();
        if (tokenStaker[fromId] != msg.sender || tokenStaker[toId] != msg.sender) revert NotStaked();
        StakeInfo storage fromInfo = stakes[msg.sender][fromId];
        StakeInfo storage toInfo = stakes[msg.sender][toId];
        if (!fromInfo.isStaked || !toInfo.isStaked) revert NotStaked();
        if (fromInfo.unstakeRequestedAt != 0 || toInfo.unstakeRequestedAt != 0) revert UnstakePending();
        // Locked JROK may not move into a Junkie that unlocks sooner, or it could leave early from there.
        if (!isJrokUnlocked(fromId) && jrokUnlockAt[toId] < jrokUnlockAt[fromId]) revert JrokStillLocked();

        _claimRewards(msg.sender, fromId);
        _claimRewards(msg.sender, toId);

        address fromWallet = tokenBoundAccounts[fromId];
        address toWallet = tokenBoundAccounts[toId];
        if (fromWallet == address(0) || toWallet == address(0)) revert WalletNotSet();
        IJROKMover(jrokToken).moveBetween(fromWallet, toWallet, amount);
        _snapshot(fromId);
        _snapshot(toId);
        emit JrokMoved(msg.sender, fromId, toId, amount);
    }

    /// @notice Claim or switch this trapped Junkie's clique, paid from its Junkie Wallet to the Furnace.
    ///         No 2% exit fee. Claims first, so the open window pays at the old stash.
    function draftFactionFromWallet(uint256 tokenId, uint8 faction) external nonReentrant whenNotPaused {
        if (furnace == address(0)) revert ZeroAddress();
        StakeInfo storage info = stakes[msg.sender][tokenId];
        if (!info.isStaked) revert NotStaked();
        if (info.unstakeRequestedAt != 0) revert UnstakePending();
        address wallet = tokenBoundAccounts[tokenId];
        if (wallet == address(0)) revert WalletNotSet();

        _claimRewards(msg.sender, tokenId);
        address junkieRegistry = IEmissionsManager(emissionsManager).registry();
        uint256 cost = IFactionDraft(junkieRegistry).draftFactionForStaker(tokenId, faction, msg.sender);
        if (IERC20(jrokToken).balanceOf(wallet) < cost) revert StashTooLow();
        IJROKMover(jrokToken).moveBetween(wallet, furnace, cost);
        _snapshot(tokenId);
    }

    /// @notice Pay the Furnace from this Junkie Wallet for the next overdrive level.
    ///         The roll is locked to block.number + 2. No 2% exit fee.
    function requestOverdriveUpgrade(uint256 tokenId) external nonReentrant whenNotPaused {
        if (furnace == address(0)) revert ZeroAddress();
        StakeInfo storage info = stakes[msg.sender][tokenId];
        if (!info.isStaked) revert NotStaked();
        if (info.unstakeRequestedAt != 0) revert UnstakePending();
        if (overdriveRequestBlock[tokenId] != 0) revert OverdrivePending();
        uint256 level = overdriveLevel[tokenId];
        if (level >= OVERDRIVE_MAX_LEVEL) revert MaxOverdriveLevelReached();

        _claimRewards(msg.sender, tokenId);
        if (jrokBalanceSnapshot[tokenId] < OVERDRIVE_MIN_SNAPSHOT) revert SnapshotBelowTier();

        uint256 nextLevel = level + 1;
        uint256 cost = IEmissionsManager(emissionsManager).overdriveAttemptCost(tokenId, nextLevel);
        uint256 chance = _overdriveChance(nextLevel);
        address wallet = tokenBoundAccounts[tokenId];
        if (wallet == address(0)) revert WalletNotSet();
        IJROKMover(jrokToken).moveBetween(wallet, furnace, cost);
        _snapshot(tokenId);

        overdriveRequestBlock[tokenId] = block.number + 2;
        _pendingNextLevel[tokenId] = nextLevel;
        _pendingChance[tokenId] = chance;
        emit OverdriveRequested(tokenId, nextLevel, cost, chance);
    }

    /// @notice Reveal the locked roll. Anyone may call. JROK stays in the Furnace either way.
    ///         Rewards up to now are paid at the old level first, so a win only pays forward.
    ///         Not pausable, so a pause longer than the 256-block window cannot turn paid rolls into losses.
    function settleOverdriveUpgrade(uint256 tokenId) external nonReentrant {
        uint256 hashBlock = overdriveRequestBlock[tokenId];
        if (hashBlock == 0) revert NoOverdriveRequest();
        if (block.number <= hashBlock) revert OverdriveNotReady();
        _claimRewards(tokenStaker[tokenId], tokenId);
    }

    function calculateRewards(address user, uint256 tokenId) public view returns (uint256) {
        StakeInfo memory info = stakes[user][tokenId];
        if (!info.isStaked || info.unstakeRequestedAt != 0) return 0;
        return IEmissionsManager(emissionsManager).previewRewards(
            user,
            tokenId,
            info.lastClaimTime,
            info.stakedAt,
            _durationAt(user, tokenId, info.lastClaimTime)
        ) + IEmissionsManager(emissionsManager).clockBonus(tokenId, bonusShifts[tokenId]);
    }

    /// @notice Boosts that pay: the lower of the last snapshot and what the wallet holds now.
    function getNftBoosterBps(uint256 tokenId) public view returns (uint256) {
        return Math.min(boostSnapshot[tokenId].nftBps, liveNftBoosterBps(tokenId));
    }

    function getErc20BoosterBps(uint256 tokenId) public view returns (uint256) {
        return Math.min(boostSnapshot[tokenId].erc20Bps, liveErc20BoosterBps(tokenId));
    }

    function getOgBoonBps(uint256 tokenId) public view returns (uint256) {
        return Math.max(OG_BOON_NONE_BPS, Math.min(boostSnapshot[tokenId].ogBoonBps, liveOgBoonBps(tokenId)));
    }

    /// @notice What the wallet holds right now. Counts from the next claim.
    function liveNftBoosterBps(uint256 tokenId) public view returns (uint256) {
        address wallet = tokenBoundAccounts[tokenId];
        if (wallet == address(0)) return 0;
        uint256 bps;
        for (uint256 i = 0; i < MAX_NFT_BOOSTERS; i++) {
            NftBooster memory b = _nftBoosterAt(i);
            if (!b.active || b.collection == address(0)) continue;
            try IERC721(b.collection).balanceOf(wallet) returns (uint256 bal) {
                if (bal >= 1) bps += BOOSTER_BPS_PER_SLOT;
            } catch {}
        }
        return bps > MAX_NFT_BOOSTER_BPS ? MAX_NFT_BOOSTER_BPS : bps;
    }

    function liveErc20BoosterBps(uint256 tokenId) public view returns (uint256) {
        address wallet = tokenBoundAccounts[tokenId];
        if (wallet == address(0)) return 0;
        uint256 bps;
        for (uint256 i = 0; i < MAX_ERC20_BOOSTERS; i++) {
            Erc20Booster memory b = erc20Boosters[i];
            if (!b.active || b.token == address(0)) continue;
            try IERC20(b.token).balanceOf(wallet) returns (uint256 bal) {
                if (bal >= b.threshold) bps += BOOSTER_BPS_PER_SLOT;
            } catch {}
        }
        return bps > MAX_ERC20_BOOSTER_BPS ? MAX_ERC20_BOOSTER_BPS : bps;
    }

    /**
     * @notice OG Boon from Pipes in the Junkie Wallet. Diamond and Gold stack;
     *         extra copies of the same id do not. Returns absolute multiplier bps
     *         (10_000 = 1×, 25_000 = 2.5×, 17_500 = 1.75×, both = 43_750).
     */
    function liveOgBoonBps(uint256 tokenId) public view returns (uint256) {
        address wallet = tokenBoundAccounts[tokenId];
        if (wallet == address(0) || ogPipes == address(0)) return OG_BOON_NONE_BPS;

        uint256 bps = OG_BOON_NONE_BPS;
        try IERC1155(ogPipes).balanceOf(wallet, OG_PIPE_DIAMOND_ID) returns (uint256 diamondBal) {
            if (diamondBal >= 1) {
                bps = (bps * OG_BOON_DIAMOND_BPS) / 10_000;
            }
        } catch {}
        try IERC1155(ogPipes).balanceOf(wallet, OG_PIPE_GOLD_ID) returns (uint256 goldBal) {
            if (goldBal >= 1) {
                bps = (bps * OG_BOON_GOLD_BPS) / 10_000;
            }
        } catch {}
        return bps;
    }

    function nftBoosterAt(uint256 index) external view returns (address collection, bool active) {
        if (index >= MAX_NFT_BOOSTERS) revert InvalidBoosterIndex();
        NftBooster memory b = _nftBoosterAt(index);
        return (b.collection, b.active);
    }

    function setNftBooster(uint256 index, address collection, bool active) external onlyRole(ADMIN_ROLE) {
        if (index >= MAX_NFT_BOOSTERS) revert InvalidBoosterIndex();
        if (index < 3) {
            nftBoosters[index] = NftBooster({collection: collection, active: active});
        } else {
            _nftBoostersExtra[index - 3] = NftBooster({collection: collection, active: active});
        }
        emit NftBoosterSet(index, collection, active);
    }

    function setErc20Booster(uint256 index, address token, uint256 threshold, bool active)
        external
        onlyRole(ADMIN_ROLE)
    {
        if (index >= MAX_ERC20_BOOSTERS) revert InvalidBoosterIndex();
        erc20Boosters[index] = Erc20Booster({token: token, threshold: threshold, active: active});
        emit Erc20BoosterSet(index, token, threshold, active);
    }

    function setOgPipes(address pipes) external onlyRole(ADMIN_ROLE) {
        ogPipes = pipes;
        emit OgPipesSet(pipes);
    }

    function getUserStakedTokens(address user) external view returns (uint256[] memory) {
        return userStakedTokens[user];
    }

    /**
     * @notice Withdraw an ERC20 from the trapped Junkie Wallet.
     * @dev JROK path: settle rewards at the current snapshot, withdraw (2% to Furnace inside the
     *      wallet), then re-snapshot so the lower stash applies going forward.
     */
    function withdrawTBAForStaker(uint256 tokenId, address token, address to, uint256 amount)
        external
        nonReentrant
    {
        if (!stakes[msg.sender][tokenId].isStaked) revert NotStaked();
        address wallet = tokenBoundAccounts[tokenId];
        if (wallet == address(0)) revert WalletNotSet();
        bool isJrok = token == jrokToken;
        if (isJrok) _claimRewards(msg.sender, tokenId);
        IJunkieWalletInit(wallet).withdrawERC20(token, to, amount);
        if (isJrok) _snapshot(tokenId);
    }

    function withdrawTBAETHForStaker(uint256 tokenId, address to, uint256 amount) external nonReentrant {
        if (!stakes[msg.sender][tokenId].isStaked) revert NotStaked();
        address wallet = tokenBoundAccounts[tokenId];
        if (wallet == address(0)) revert WalletNotSet();
        IJunkieWalletInit(wallet).withdrawETH(to, amount);
    }

    function withdrawTBANoFeeForStaker(uint256 tokenId, address token, address to, uint256 amount)
        external
        nonReentrant
    {
        if (!stakes[msg.sender][tokenId].isStaked) revert NotStaked();
        address wallet = tokenBoundAccounts[tokenId];
        if (wallet == address(0)) revert WalletNotSet();
        IJunkieWalletInit(wallet).withdrawERC20NoFee(token, to, amount);
    }

    function withdrawTBA1155ForStaker(
        uint256 tokenId,
        address token,
        address to,
        uint256 id,
        uint256 amount,
        bytes calldata data
    ) external nonReentrant {
        if (!stakes[msg.sender][tokenId].isStaked) revert NotStaked();
        address wallet = tokenBoundAccounts[tokenId];
        if (wallet == address(0)) revert WalletNotSet();
        IJunkieWalletInit(wallet).withdrawERC1155(token, to, id, amount, data);
    }

    function withdrawTBA1155BatchForStaker(
        uint256 tokenId,
        address token,
        address to,
        uint256[] calldata ids,
        uint256[] calldata amounts,
        bytes calldata data
    ) external nonReentrant {
        if (!stakes[msg.sender][tokenId].isStaked) revert NotStaked();
        address wallet = tokenBoundAccounts[tokenId];
        if (wallet == address(0)) revert WalletNotSet();
        IJunkieWalletInit(wallet).withdrawERC1155Batch(token, to, ids, amounts, data);
    }

    function pause() external onlyRole(ADMIN_ROLE) {
        _pause();
    }

    function unpause() external onlyRole(ADMIN_ROLE) {
        _unpause();
    }

    function _nftBoosterAt(uint256 index) internal view returns (NftBooster memory) {
        if (index < 3) return nftBoosters[index];
        return _nftBoostersExtra[index - 3];
    }

    /// @dev Pays the window since the last claim at the stash, boosts, level and time-hold tier held
    ///      when it opened. A pending unstake earns nothing. Then settles a ripe roll and re-snapshots,
    ///      so anything gained now only pays forward.
    function _claimRewards(address user, uint256 tokenId) internal {
        StakeInfo storage info = stakes[user][tokenId];
        if (info.unstakeRequestedAt == 0) {
            uint256 amount = IEmissionsManager(emissionsManager).previewRewards(
                user,
                tokenId,
                info.lastClaimTime,
                info.stakedAt,
                _durationAt(user, tokenId, info.lastClaimTime)
            );
            info.lastClaimTime = block.timestamp;
            uint256 shifts = bonusShifts[tokenId];
            if (shifts > 0) {
                bonusShifts[tokenId] = 0;
                amount += IEmissionsManager(emissionsManager).clockBonus(tokenId, shifts);
            }
            if (amount > 0) {
                uint256 minted = IEmissionsManager(emissionsManager).mintTo(tokenBoundAccounts[tokenId], amount);
                if (minted > 0) emit RewardsClaimed(user, tokenId, minted);
            }
        }

        uint256 hashBlock = overdriveRequestBlock[tokenId];
        if (hashBlock != 0 && block.number > hashBlock) _settleOverdrive(tokenId);
        _snapshot(tokenId);
    }

    function _snapshot(uint256 tokenId) internal {
        address wallet = tokenBoundAccounts[tokenId];
        uint256 bal = wallet == address(0) ? 0 : IERC20(jrokToken).balanceOf(wallet);
        jrokBalanceSnapshot[tokenId] = bal;
        boostSnapshot[tokenId] = BoostSnapshot({
            nftBps: uint32(liveNftBoosterBps(tokenId)),
            erc20Bps: uint32(liveErc20BoosterBps(tokenId)),
            ogBoonBps: uint32(liveOgBoonBps(tokenId))
        });
        emit JrokSnapshot(tokenId, bal);
    }

    /// @dev Shared clock-in step. `saving` requires a 48h–96h gap; a normal punch needs ≥20h and resets past 48h.
    function _punch(uint256 tokenId, bool saving) internal {
        StakeInfo storage info = stakes[msg.sender][tokenId];
        if (!info.isStaked) revert NotStaked();
        if (info.unstakeRequestedAt != 0) revert UnstakePending();

        uint256 last = lastClockIn[tokenId];
        uint256 gap = block.timestamp - last;
        if (saving) {
            if (last == 0 || gap <= CLOCK_MAX_GAP) revert TooSoon();
            if (gap > CLOCK_SAVE_GAP) revert TooLate();
        } else {
            if (last != 0 && gap < CLOCK_MIN_GAP) revert TooSoon();
            if (gap > CLOCK_MAX_GAP) clockStreak[tokenId] = 0;
        }

        uint256 streak = ++clockStreak[tokenId];
        lastClockIn[tokenId] = block.timestamp;
        if (streak >= CLOCK_STREAK_DAYS) bonusShifts[tokenId]++;
        emit ClockedIn(tokenId, streak);
    }

    function _finalizeUnstake(address user, uint256 tokenId) internal {
        StakeInfo storage info = stakes[user][tokenId];
        // Time spent waiting on an unstake request earned nothing and does not count toward time-hold.
        uint256 end = info.unstakeRequestedAt != 0 ? info.unstakeRequestedAt : block.timestamp;
        cumulativeStakeDuration[user][tokenId] += end - info.stakedAt;
        info.isStaked = false;
        info.unstakeRequestedAt = 0;
        delete tokenStaker[tokenId];
        delete lastClockIn[tokenId];
        delete clockStreak[tokenId];
        delete overdriveLevel[tokenId];
        delete levelAura[tokenId];
        delete overdriveRequestBlock[tokenId];
        delete _pendingNextLevel[tokenId];
        delete _pendingChance[tokenId];
        totalStaked--;
        _removeFromStakedList(user, tokenId);
        nftContract.transferFrom(address(this), user, tokenId);
    }

    /// @dev Lifetime staked seconds as of `t`, a time inside the current stake.
    function _durationAt(address user, uint256 tokenId, uint256 t) internal view returns (uint256) {
        return cumulativeStakeDuration[user][tokenId] + (t - stakes[user][tokenId].stakedAt);
    }

    function _removeFromStakedList(address user, uint256 tokenId) internal {
        uint256[] storage tokens = userStakedTokens[user];
        for (uint256 i = 0; i < tokens.length; i++) {
            if (tokens[i] == tokenId) {
                tokens[i] = tokens[tokens.length - 1];
                tokens.pop();
                break;
            }
        }
    }

    function _overdriveChance(uint256 nextLevel) internal pure returns (uint256) {
        if (nextLevel == 1) return OVERDRIVE_SUCCESS_1;
        if (nextLevel == 2) return OVERDRIVE_SUCCESS_2;
        if (nextLevel == 3) return OVERDRIVE_SUCCESS_3;
        return OVERDRIVE_SUCCESS_4;
    }

    /// @dev Roll is blockhash(hashBlock). After 256 blocks that hash is gone and the attempt is a loss.
    ///      Callers check that a request exists and its hash block has passed.
    function _settleOverdrive(uint256 tokenId) internal {
        uint256 hashBlock = overdriveRequestBlock[tokenId];
        uint256 nextLevel = _pendingNextLevel[tokenId];
        uint256 chance = _pendingChance[tokenId];
        delete overdriveRequestBlock[tokenId];
        delete _pendingNextLevel[tokenId];
        delete _pendingChance[tokenId];

        uint256 roll;
        bool success;
        if (block.number - hashBlock > 256) {
            success = false;
        } else {
            roll = uint256(keccak256(abi.encode(blockhash(hashBlock), tokenId))) % 10_000;
            success = roll < chance;
        }
        if (success) {
            overdriveLevel[tokenId] = nextLevel;
            if (nextLevel >= 2 && nextLevel <= OVERDRIVE_MAX_LEVEL) {
                uint8 auraId = uint8(nextLevel - 1);
                levelAura[tokenId] = auraId;
                emit LevelAuraSet(tokenId, auraId);
            }
        }
        emit OverdriveSettled(tokenId, nextLevel, success, roll);
    }

    /// @dev Power from level 2, RASTA from level 3, $JROK Storm from level 4.
    function _auraUnlocked(uint256 level, uint8 auraId) internal pure returns (bool) {
        if (auraId == AURA_POWER) return level >= 2;
        if (auraId == AURA_RASTA) return level >= 3;
        if (auraId == AURA_STORM) return level >= 4;
        return false;
    }

    function _authorizeUpgrade(address newImplementation) internal override onlyRole(UPGRADER_ROLE) {}
}
