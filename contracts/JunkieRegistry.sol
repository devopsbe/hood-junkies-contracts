// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "@openzeppelin/contracts-upgradeable/access/AccessControlUpgradeable.sol";
import "@openzeppelin/contracts-upgradeable/utils/PausableUpgradeable.sol";
import "@openzeppelin/contracts-upgradeable/utils/ReentrancyGuardUpgradeable.sol";
import "@openzeppelin/contracts-upgradeable/proxy/utils/UUPSUpgradeable.sol";
import "@openzeppelin/contracts/token/ERC721/IERC721.sol";
import "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import "./interfaces/IFurnace.sol";

interface IStakingForRegistry {
    function stakes(address user, uint256 tokenId) external view returns (
        uint256 tokenId_,
        uint256 stakedAt,
        uint256 unstakeRequestedAt,
        uint256 lastClaimTime,
        bool isStaked
    );
}

/**
 * @title JunkieRegistry
 * @notice On-chain rarity + faction identity for OpenSea-minted Hood Junkies NFTs.
 * @dev Faction is identity/sink only — no emission bonuses. Draft cost (2000 × 2^n) goes 100% to the
 *      Furnace. Rarity can be frozen once the launch sync is verified.
 */
contract JunkieRegistry is
    AccessControlUpgradeable,
    PausableUpgradeable,
    ReentrancyGuardUpgradeable,
    UUPSUpgradeable
{
    using SafeERC20 for IERC20;

    bytes32 public constant ADMIN_ROLE = keccak256("ADMIN_ROLE");
    bytes32 public constant UPGRADER_ROLE = keccak256("UPGRADER_ROLE");

    uint256 public constant FACTION_DRAFT_BASE_COST = 2_000 ether;
    uint256 public constant MAX_FACTION_SWITCHES = 45;

    enum Rarity {
        COMMON,
        UNCOMMON,
        RARE,
        MYTHIC
    }

    enum Faction {
        NULLS,
        EL_RESONANCIA,
        GLITCH_SYNDICATE
    }

    uint256 public collectionSize;
    address public nftContract;
    address public stakingContract;
    address public jrokToken;

    mapping(uint256 => Rarity) public tokenRarity;
    mapping(uint256 => bool) public rarityAssigned;
    mapping(uint256 => Faction) public tokenFaction;
    mapping(uint256 => uint256) public factionSwitchCount;
    mapping(uint256 => uint256) public factionDraftedAt;

    // --- Appended storage (UUPS-safe) ---
    address public furnace;
    bool public rarityFrozen;

    event CollectionSizeUpdated(uint256 size);
    event NftContractSet(address indexed nft);
    event StakingContractSet(address indexed staking);
    event JrokTokenSet(address indexed jrok);
    event FurnaceSet(address indexed furnace);
    event RarityFrozen();
    event RarityAssigned(uint256 indexed tokenId, Rarity rarity);
    event FactionDrafted(uint256 indexed tokenId, Faction faction, uint256 switchCount, uint256 jrokPaid);

    error ZeroAddress();
    error InvalidTokenId();
    error RarityNotAssigned();
    error AlreadyInFaction();
    error JrokTokenNotSet();
    error FurnaceNotSet();
    error RarityIsFrozen();
    error MaxFactionSwitchesReached();
    error NotTokenOwnerOrStaker();
    error AlreadySet();
    error NotStakingContract();

    /// @custom:oz-upgrades-unsafe-allow constructor
    constructor() {
        _disableInitializers();
    }

    function initialize(address defaultAdmin, address _nftContract) public initializer {
        __AccessControl_init();
        __Pausable_init();
        __ReentrancyGuard_init();
        __UUPSUpgradeable_init();

        if (defaultAdmin == address(0) || _nftContract == address(0)) revert ZeroAddress();

        _grantRole(DEFAULT_ADMIN_ROLE, defaultAdmin);
        _grantRole(ADMIN_ROLE, defaultAdmin);
        _grantRole(UPGRADER_ROLE, defaultAdmin);

        nftContract = _nftContract;
        collectionSize = 2222;
        emit NftContractSet(_nftContract);
        emit CollectionSizeUpdated(2222);
    }

    function setCollectionSize(uint256 size) external onlyRole(ADMIN_ROLE) {
        require(size > 0, "Zero size");
        collectionSize = size;
        emit CollectionSizeUpdated(size);
    }

    // The NFT contract is fixed at initialize. The three references below are set once.

    function setStakingContract(address _staking) external onlyRole(ADMIN_ROLE) {
        if (_staking == address(0)) revert ZeroAddress();
        if (stakingContract != address(0)) revert AlreadySet();
        stakingContract = _staking;
        emit StakingContractSet(_staking);
    }

    function setJrokToken(address _jrok) external onlyRole(ADMIN_ROLE) {
        if (_jrok == address(0)) revert ZeroAddress();
        if (jrokToken != address(0)) revert AlreadySet();
        jrokToken = _jrok;
        emit JrokTokenSet(_jrok);
    }

    function setFurnace(address _furnace) external onlyRole(ADMIN_ROLE) {
        if (_furnace == address(0)) revert ZeroAddress();
        if (furnace != address(0)) revert AlreadySet();
        furnace = _furnace;
        emit FurnaceSet(_furnace);
    }

    /// @notice One-way switch after the launch rarity sync is verified. No rewrites afterwards.
    function freezeRarity() external onlyRole(ADMIN_ROLE) {
        rarityFrozen = true;
        emit RarityFrozen();
    }

    function setTokenRarity(uint256 tokenId, Rarity rarity) external onlyRole(ADMIN_ROLE) {
        if (rarityFrozen) revert RarityIsFrozen();
        if (tokenId == 0 || tokenId > collectionSize) revert InvalidTokenId();
        tokenRarity[tokenId] = rarity;
        rarityAssigned[tokenId] = true;
        emit RarityAssigned(tokenId, rarity);
    }

    function setTokenRarityBatch(uint256[] calldata tokenIds, Rarity[] calldata rarities)
        external
        onlyRole(ADMIN_ROLE)
    {
        if (rarityFrozen) revert RarityIsFrozen();
        require(tokenIds.length == rarities.length, "Length mismatch");
        for (uint256 i = 0; i < tokenIds.length; i++) {
            uint256 tokenId = tokenIds[i];
            if (tokenId == 0 || tokenId > collectionSize) revert InvalidTokenId();
            tokenRarity[tokenId] = rarities[i];
            rarityAssigned[tokenId] = true;
            emit RarityAssigned(tokenId, rarities[i]);
        }
    }

    function getRarity(uint256 tokenId) external view returns (Rarity) {
        if (!rarityAssigned[tokenId]) revert RarityNotAssigned();
        return tokenRarity[tokenId];
    }

    /**
     * @notice Draft or switch faction from the caller's wallet. Cost = 2000 * 2^switchCount JROK, 100% to the Furnace.
     * @dev Authorized if NFT owner, or staker while NFT is escrowed in staking.
     */
    function draftFaction(uint256 tokenId, Faction faction) external nonReentrant whenNotPaused {
        if (jrokToken == address(0)) revert JrokTokenNotSet();
        if (furnace == address(0)) revert FurnaceNotSet();
        uint256 cost = _draft(tokenId, faction, msg.sender);
        IERC20(jrokToken).safeTransferFrom(msg.sender, address(this), cost);
        IERC20(jrokToken).forceApprove(furnace, cost);
        IFurnace(furnace).collectJROKFee(cost);
    }

    /// @notice Staking only. Records the draft; Staking then moves `cost` from the Junkie Wallet to the Furnace.
    function draftFactionForStaker(uint256 tokenId, Faction faction, address staker)
        external
        nonReentrant
        whenNotPaused
        returns (uint256 cost)
    {
        if (msg.sender != stakingContract) revert NotStakingContract();
        cost = _draft(tokenId, faction, staker);
    }

    function _draft(uint256 tokenId, Faction faction, address caller) internal returns (uint256 cost) {
        if (tokenId == 0 || tokenId > collectionSize) revert InvalidTokenId();

        address tokenOwner = IERC721(nftContract).ownerOf(tokenId);
        bool authorized = tokenOwner == caller;
        if (!authorized && tokenOwner == stakingContract && stakingContract != address(0)) {
            (,,,, bool isStaked) = IStakingForRegistry(stakingContract).stakes(caller, tokenId);
            authorized = isStaked;
        }
        if (!authorized) revert NotTokenOwnerOrStaker();

        // Undrafted tokens read enum 0 by default, so the first draft may pick NULLS.
        if (factionDraftedAt[tokenId] != 0 && tokenFaction[tokenId] == faction) revert AlreadyInFaction();

        uint256 switchCount = factionSwitchCount[tokenId];
        if (switchCount >= MAX_FACTION_SWITCHES) revert MaxFactionSwitchesReached();

        cost = FACTION_DRAFT_BASE_COST * (2 ** switchCount);
        tokenFaction[tokenId] = faction;
        factionSwitchCount[tokenId] = switchCount + 1;
        factionDraftedAt[tokenId] = block.timestamp;

        emit FactionDrafted(tokenId, faction, switchCount + 1, cost);
    }

    function getFactionInfo(uint256 tokenId)
        external
        view
        returns (Faction faction, uint256 switchCount, uint256 nextSwitchCost, uint256 draftedAt)
    {
        faction = tokenFaction[tokenId];
        switchCount = factionSwitchCount[tokenId];
        if (switchCount >= MAX_FACTION_SWITCHES) {
            nextSwitchCost = 0;
        } else {
            nextSwitchCost = FACTION_DRAFT_BASE_COST * (2 ** switchCount);
        }
        draftedAt = factionDraftedAt[tokenId];
    }

    function pause() external onlyRole(ADMIN_ROLE) {
        _pause();
    }

    function unpause() external onlyRole(ADMIN_ROLE) {
        _unpause();
    }

    function _authorizeUpgrade(address newImplementation) internal override onlyRole(UPGRADER_ROLE) {}
}
