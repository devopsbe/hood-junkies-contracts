// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "@openzeppelin/contracts-upgradeable/token/ERC20/ERC20Upgradeable.sol";
import "@openzeppelin/contracts-upgradeable/token/ERC20/extensions/ERC20VotesUpgradeable.sol";
import "@openzeppelin/contracts-upgradeable/access/AccessControlUpgradeable.sol";
import "@openzeppelin/contracts-upgradeable/utils/PausableUpgradeable.sol";
import "@openzeppelin/contracts-upgradeable/proxy/utils/UUPSUpgradeable.sol";

interface IJunkieMover {
    function isTBAAccount(address account) external view returns (bool);
    function furnace() external view returns (address);
}

/**
 * @title JROKToken
 * @notice Junkie Rock ($JROK) — 889M hard cap (10M LP premint + 879M staking budget), ERC20Votes.
 *         MINTER_ROLE belongs to EmissionsManager only. Allocations freeze after the LP premint so
 *         adminMint can never grow beyond what was published at launch.
 */
contract JROKToken is
    ERC20Upgradeable,
    ERC20VotesUpgradeable,
    AccessControlUpgradeable,
    PausableUpgradeable,
    UUPSUpgradeable
{
    bytes32 public constant MINTER_ROLE = keccak256("MINTER_ROLE");
    bytes32 public constant ADMIN_ROLE = keccak256("ADMIN_ROLE");
    bytes32 public constant UPGRADER_ROLE = keccak256("UPGRADER_ROLE");

    uint256 public constant MAX_SUPPLY = 889_000_000 ether;
    address public constant BURN_ADDRESS = 0x000000000000000000000000000000000000dEaD;

    mapping(string => uint256) public allocations;
    mapping(string => uint256) public allocationsMinted;
    /// @dev Once true, updateAllocations and new MINTER_ROLE grants are disabled forever.
    bool public allocationsFrozen;
    /// @dev Set once to the Staking proxy. The only address that may move locked JROK.
    address public mover;

    event AdminMinted(address indexed to, uint256 amount, string allocationType);
    event AllocationsFrozen();
    event MoverSet(address indexed mover);
    event JrokMoved(address indexed from, address indexed to, uint256 amount);

    error MaxSupplyExceeded();
    error AllocationExceeded(string allocationType);
    error InvalidAllocation();
    error AllocationsAreFrozen();
    error MoverAlreadySet();
    error NotMover();
    error MoveNotAllowed();
    error ZeroAmount();
    error ZeroAddress();

    /// @custom:oz-upgrades-unsafe-allow constructor
    constructor() {
        _disableInitializers();
    }

    function initialize(address defaultAdmin) public initializer {
        __ERC20_init("Junkie Rock", "JROK");
        __EIP712_init("Junkie Rock", "1");
        __ERC20Votes_init();
        __AccessControl_init();
        __Pausable_init();
        __UUPSUpgradeable_init();

        _grantRole(DEFAULT_ADMIN_ROLE, defaultAdmin);
        _grantRole(ADMIN_ROLE, defaultAdmin);
        _grantRole(UPGRADER_ROLE, defaultAdmin);
    }

    function mint(address to, uint256 amount) external onlyRole(MINTER_ROLE) {
        if (totalSupply() + amount > MAX_SUPPLY) revert MaxSupplyExceeded();
        _mint(to, amount);
    }

    function adminMint(address to, uint256 amount, string calldata allocationType) external onlyRole(ADMIN_ROLE) {
        if (bytes(allocationType).length == 0) revert InvalidAllocation();
        if (allocations[allocationType] == 0) revert InvalidAllocation();
        if (allocationsMinted[allocationType] + amount > allocations[allocationType]) {
            revert AllocationExceeded(allocationType);
        }
        if (totalSupply() + amount > MAX_SUPPLY) revert MaxSupplyExceeded();

        allocationsMinted[allocationType] += amount;
        _mint(to, amount);
        emit AdminMinted(to, amount, allocationType);
    }

    function updateAllocations(string calldata allocationType, uint256 amount) external onlyRole(ADMIN_ROLE) {
        if (allocationsFrozen) revert AllocationsAreFrozen();
        allocations[allocationType] = amount;
    }

    /// @notice One-way switch. Call right after the 10M LP premint lands in the Furnace.
    function freezeAllocations() external onlyRole(ADMIN_ROLE) {
        allocationsFrozen = true;
        emit AllocationsFrozen();
    }

    function addMinter(address minter) external onlyRole(ADMIN_ROLE) {
        _grantRole(MINTER_ROLE, minter);
    }

    function removeMinter(address minter) external onlyRole(ADMIN_ROLE) {
        _revokeRole(MINTER_ROLE, minter);
    }

    /// @dev Every grant path ends here, so `grantRole(MINTER_ROLE, x)` is frozen along with `addMinter`.
    function _grantRole(bytes32 role, address account) internal override returns (bool) {
        if (role == MINTER_ROLE && allocationsFrozen) revert AllocationsAreFrozen();
        return super._grantRole(role, account);
    }

    function pause() external onlyRole(ADMIN_ROLE) {
        _pause();
    }

    function unpause() external onlyRole(ADMIN_ROLE) {
        _unpause();
    }

    /// @notice One-time pointer at Staking. A second call reverts.
    function setMover(address next) external onlyRole(ADMIN_ROLE) {
        if (mover != address(0)) revert MoverAlreadySet();
        if (next == address(0)) revert ZeroAddress();
        mover = next;
        emit MoverSet(next);
    }

    /// @notice Staking moves JROK between Junkie Wallets, or from a Junkie Wallet to the Furnace or the burn address.
    ///         Cannot send to a holder, a pool, or any other address. Cannot pull from the Furnace.
    function moveBetween(address from, address to, uint256 amount) external {
        if (msg.sender != mover) revert NotMover();
        if (amount == 0) revert ZeroAmount();
        if (!IJunkieMover(mover).isTBAAccount(from)) revert MoveNotAllowed();
        bool toWallet = IJunkieMover(mover).isTBAAccount(to);
        if (!toWallet && to != IJunkieMover(mover).furnace() && to != BURN_ADDRESS) revert MoveNotAllowed();
        _transfer(from, to, amount);
        emit JrokMoved(from, to, amount);
    }

    function _update(address from, address to, uint256 value)
        internal
        override(ERC20Upgradeable, ERC20VotesUpgradeable)
        whenNotPaused
    {
        super._update(from, to, value);
    }

    function _authorizeUpgrade(address newImplementation) internal override onlyRole(UPGRADER_ROLE) {}
}
