// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "@openzeppelin/contracts/token/ERC721/IERC721.sol";
import "@openzeppelin/contracts/token/ERC721/IERC721Receiver.sol";
import "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import "@openzeppelin/contracts/token/ERC1155/IERC1155.sol";
import "@openzeppelin/contracts/token/ERC1155/IERC1155Receiver.sol";
import "@openzeppelin/contracts/interfaces/IERC165.sol";
import "./interfaces/IFurnace.sol";

interface IStakingManagerTBA {
    function jrokToken() external view returns (address);
    function furnace() external view returns (address);
    function isJrokUnlocked(uint256 tokenId) external view returns (bool);
    function isBoosterAsset(address asset) external view returns (bool);
    function stakes(address user, uint256 tokenId) external view returns (
        uint256 tokenId_,
        uint256 stakedAt,
        uint256 unstakeRequestedAt,
        uint256 lastClaimTime,
        bool isStaked
    );
}

/**
 * @title JunkieWallet
 * @notice Token Bound Account / Junkie Wallet for Hood Junkies NFTs — holds assets bound to an NFT.
 * @dev While the NFT is trapped (held by Staking):
 *        - JROK may only leave through Staking (claim → withdraw → snapshot refresh) and pays 2% to the Furnace
 *        - booster assets (OG Pipes, partner ERC-721 / ERC-20) cannot leave
 *      Untrapped: everything is free except JROK, which still pays the 2% Furnace fee and respects the lock.
 *      No ETH fee. Prefer paying gas from the EOA — do not park ETH in the Junkie Wallet.
 */
contract JunkieWallet is IERC165, IERC1155Receiver {
    using SafeERC20 for IERC20;

    address public stakingManager;
    uint256 public chainId;
    address public tokenContract;
    uint256 public tokenId;
    bool private initialized;
    bool private _locked;

    uint256 public constant JROK_WITHDRAWAL_FEE = 200; // 2% on $JROK

    error NotAuthorized();
    error StillLocked();
    error CallFailed();
    error AlreadyInitialized();
    error JROKTransferBlocked();
    error ReentrancyBlocked();
    error FurnaceNotSet();
    error UseStaking();
    error BoosterLocked();
    error ApprovalBlocked();

    event WithdrawalFeeCollected(address indexed token, uint256 feeAmount);

    /// @dev Locks the implementation. Clones have their own storage and are initialized by the registry.
    constructor() {
        initialized = true;
    }

    modifier nonReentrant() {
        if (_locked) revert ReentrancyBlocked();
        _locked = true;
        _;
        _locked = false;
    }

    function initialize(
        address _stakingManager,
        uint256 _chainId,
        address _tokenContract,
        uint256 _tokenId
    ) external {
        if (initialized) revert AlreadyInitialized();
        initialized = true;

        stakingManager = _stakingManager;
        chainId = _chainId;
        tokenContract = _tokenContract;
        tokenId = _tokenId;
    }

    function owner() public view returns (address) {
        if (chainId != block.chainid) return address(0);
        return IERC721(tokenContract).ownerOf(tokenId);
    }

    /// @notice Authorized = direct NFT owner OR the staker while the NFT is escrowed in Staking.
    function isAuthorized(address caller) public view returns (bool) {
        address nftOwner = owner();
        if (caller == nftOwner) return true;
        if (nftOwner == stakingManager) {
            try IStakingManagerTBA(stakingManager).stakes(caller, tokenId) returns (
                uint256, uint256, uint256, uint256, bool isStaked
            ) {
                return isStaked;
            } catch {
                return false;
            }
        }
        return false;
    }

    modifier onlyAuthorized() {
        if (!isAuthorized(msg.sender)) revert NotAuthorized();
        _;
    }

    /// @notice True while the NFT sits in the staking contract.
    function isTrapped() public view returns (bool) {
        return owner() == stakingManager;
    }

    /**
     * @notice Execute a call from this account.
     * @dev Blocks JROK calls always (fee bypass) and booster-asset calls while trapped.
     *      Blocks approvals always: an allowance granted before a stake would outlive the lock.
     */
    function execute(
        address to,
        uint256 value,
        bytes calldata data
    ) external onlyAuthorized nonReentrant returns (bytes memory) {
        address jrok = _getJROKToken();
        if (to == jrok && jrok != address(0)) revert JROKTransferBlocked();
        if (isTrapped() && _isBoosterAsset(to)) revert BoosterLocked();
        if (data.length >= 4 && _isApproval(bytes4(data[:4]))) revert ApprovalBlocked();

        (bool success, bytes memory result) = to.call{value: value}(data);
        if (!success) revert CallFailed();
        return result;
    }

    /**
     * @notice Withdraw ERC20. JROK pays 2% to the Furnace and respects the lock.
     * @dev Trapped JROK must route through Staking so the stash snapshot is refreshed.
     */
    function withdrawERC20(
        address token,
        address to,
        uint256 amount
    ) external onlyAuthorized nonReentrant {
        address jrok = _getJROKToken();
        bool trapped = isTrapped();

        if (token == jrok) {
            if (trapped && msg.sender != stakingManager) revert UseStaking();
            if (!isUnlocked()) revert StillLocked();

            address furnace = _getFurnace();
            if (furnace == address(0)) revert FurnaceNotSet();

            uint256 fee = (amount * JROK_WITHDRAWAL_FEE) / 10000;
            if (fee > 0) {
                IERC20(token).forceApprove(furnace, fee);
                IFurnace(furnace).collectJROKFee(fee);
                emit WithdrawalFeeCollected(token, fee);
            }
            IERC20(token).safeTransfer(to, amount - fee);
            return;
        }

        if (trapped && _isBoosterAsset(token)) revert BoosterLocked();
        IERC20(token).safeTransfer(to, amount);
    }

    /// @notice Withdraw ETH — no fee, no lock.
    function withdrawETH(address to, uint256 amount) external onlyAuthorized nonReentrant {
        (bool success, ) = to.call{value: amount}("");
        if (!success) revert CallFailed();
    }

    /// @notice Withdraw a non-JROK ERC20 without fee. Booster tokens are locked while trapped.
    function withdrawERC20NoFee(
        address token,
        address to,
        uint256 amount
    ) external onlyAuthorized nonReentrant {
        require(token != _getJROKToken(), "Use withdrawERC20 for JROK");
        if (isTrapped() && _isBoosterAsset(token)) revert BoosterLocked();
        IERC20(token).safeTransfer(to, amount);
    }

    /// @notice Accepts partner NFTs sent with safeTransferFrom.
    function onERC721Received(address, address, uint256, bytes calldata) external pure returns (bytes4) {
        return IERC721Receiver.onERC721Received.selector;
    }

    function onERC1155Received(address, address, uint256, uint256, bytes calldata)
        external
        pure
        override
        returns (bytes4)
    {
        return this.onERC1155Received.selector;
    }

    function onERC1155BatchReceived(address, address, uint256[] calldata, uint256[] calldata, bytes calldata)
        external
        pure
        override
        returns (bytes4)
    {
        return this.onERC1155BatchReceived.selector;
    }

    /// @notice Withdraw an ERC-1155. OG Pipes are locked while trapped.
    function withdrawERC1155(
        address token,
        address to,
        uint256 id,
        uint256 amount,
        bytes calldata data
    ) external onlyAuthorized nonReentrant {
        if (isTrapped() && _isBoosterAsset(token)) revert BoosterLocked();
        IERC1155(token).safeTransferFrom(address(this), to, id, amount, data);
    }

    function withdrawERC1155Batch(
        address token,
        address to,
        uint256[] calldata ids,
        uint256[] calldata amounts,
        bytes calldata data
    ) external onlyAuthorized nonReentrant {
        if (isTrapped() && _isBoosterAsset(token)) revert BoosterLocked();
        IERC1155(token).safeBatchTransferFrom(address(this), to, ids, amounts, data);
    }

    /// @notice JROK unlock = global 30-day launch lock AND per-stake 30-day lock (from Staking).
    function isUnlocked() public view returns (bool) {
        try IStakingManagerTBA(stakingManager).isJrokUnlocked(tokenId) returns (bool unlocked) {
            return unlocked;
        } catch {
            return false;
        }
    }

    function calculateWithdrawalFee(address token, uint256 amount)
        external
        view
        returns (uint256 fee, uint256 netAmount)
    {
        fee = token == _getJROKToken() ? (amount * JROK_WITHDRAWAL_FEE) / 10000 : 0;
        netAmount = amount - fee;
    }

    function _getJROKToken() internal view returns (address) {
        try IStakingManagerTBA(stakingManager).jrokToken() returns (address token) {
            return token;
        } catch {
            return address(0);
        }
    }

    function _getFurnace() internal view returns (address) {
        try IStakingManagerTBA(stakingManager).furnace() returns (address f) {
            return f;
        } catch {
            return address(0);
        }
    }

    function _isBoosterAsset(address asset) internal view returns (bool) {
        try IStakingManagerTBA(stakingManager).isBoosterAsset(asset) returns (bool b) {
            return b;
        } catch {
            return false;
        }
    }

    /// @dev Every standard way a token lets a third party move the wallet's assets.
    function _isApproval(bytes4 sel) internal pure returns (bool) {
        return sel == IERC20.approve.selector // also ERC-721 approve(address,uint256)
            || sel == IERC721.setApprovalForAll.selector // also ERC-1155
            || sel == bytes4(keccak256("increaseAllowance(address,uint256)"))
            || sel == bytes4(keccak256("increaseApproval(address,uint256)"))
            || sel == bytes4(keccak256("authorizeOperator(address)"));
    }

    function supportsInterface(bytes4 interfaceId) public pure override returns (bool) {
        return interfaceId == type(IERC165).interfaceId
            || interfaceId == type(IERC1155Receiver).interfaceId
            || interfaceId == type(IERC721Receiver).interfaceId;
    }

    receive() external payable {}
}
